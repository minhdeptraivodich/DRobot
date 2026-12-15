import { createConnection, type Socket } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { deviceIdSchema } from './validation.js';
import { privateIPv4 } from './robot-http.js';
import { appendMetric, cte, distance, emptyMetrics, metricSummary } from './trajectory-math.js';
import { buildGuiReference, guiMidpoint, guiSegments, guiSpacing, type GuiPoint } from './gui-trajectory-math.js';
import { boundedNumber as n, guiDrawingSchema, guiMapSchema, guiPidSchema, guiRobotSchema } from './gui-trajectory-settings.js';

const definition = z.object({
  deviceId: deviceIdSchema,
  raw: z.array(z.object({ x: n(0, 500), y: n(0, 500) }).strict()).min(2).max(4000),
  map: guiMapSchema, drawing: guiDrawingSchema, robot: guiRobotSchema, pid: guiPidSchema,
}).strict();
type Robot = z.infer<typeof definition>['robot'];
type Packet = Record<string, unknown>;
type Channel = Pick<Socket, 'writableLength' | 'connecting' | 'destroyed'> & {
  independentHeartbeat?: boolean;
  write(line: string): unknown; destroy(): unknown;
  on(event: 'data' | 'error' | 'close', handler: (data: string) => void): unknown;
};
type Send = (host: string, deviceId: string, bootId: string) => Channel;
type Waiter = { type: string; resolve: (p: Packet) => void; reject: (e: Error) => void; timeout: NodeJS.Timeout };
type Run = {
  owner: string; deviceId: string; id: string; host: string; start: number; heartbeat: number; lastRx: number; ending?: Promise<void>;
  busy: boolean; cancelled: boolean; socket?: Channel; waiter?: Waiter; buffer: string; fault?: Error;
  path: GuiPoint[]; segments: GuiPoint[][]; segment: number; activeSegment: number; complete: boolean; lastSequence?: number;
  pose: GuiPoint; robot: Robot; stats: ReturnType<typeof emptyMetrics>; lastDistance: number | null; samples: Packet[]; writing?: Promise<unknown>;
  firmwareBoot?: string; lastSafetyPoll: number; lastFirmwareHeartbeat?: number;
  sampleTime?: number; segmentHasSamples?: boolean;
};

export class GuiTrajectoryService {
  private running = new Map<string, Run>();
  private timer: NodeJS.Timeout;
  private ready: Promise<unknown>;
  constructor(private db: PrismaClient, private key: string | undefined = process.env.ROBOT_CONTROL_KEY,
    private connect: Send = host => createConnection({ host, port: 8888, family: 4 }).setNoDelay(true).setEncoding('utf8'),
    private mqtt = false) {
    this.ready = db.trajectoryRun.updateMany({ where: { status: { in: ['running', 'starting'] } }, data: { status: 'interrupted', endedAt: new Date() } });
    this.timer = setInterval(() => {
      for (const run of this.running.values()) {
        if (run.ending) continue;
        const now = Date.now();
        const reason = run.fault?.message ?? (now - run.heartbeat > 1000 ? 'Mất heartbeat của trang tự hành.' :
          run.activeSegment && now - run.lastRx > 600 ? 'Quá 600 ms không nhận mẫu vận tốc bánh từ ESP32.' :
            now - run.start > 20 * 60_000 ? 'Lượt chạy đã hết thời gian cho phép.' : '');
        if (reason) { void this.finish(run, 'failed', reason).catch(console.error); continue; }
        if (run.socket?.independentHeartbeat && now - (run.lastFirmwareHeartbeat ?? 0) >= 150) {
          try { this.write(run, { type: 'heartbeat' }); run.lastFirmwareHeartbeat = now; }
          catch (error) { void this.finish(run, 'failed', error instanceof Error ? error.message : 'Không gửi được heartbeat.').catch(console.error); continue; }
        }
        if (!run.busy && run.id) void this.tick(run).catch(console.error);
      }
    }, 80);
    this.timer.unref();
  }
  private async safety(run: Run) {
    const [source, sample] = await Promise.all([
      this.db.robotHttpSource.findUnique({ where: { deviceId: run.deviceId } }),
      this.db.robotSensorSnapshot.findFirst({ where: { deviceId: run.deviceId }, orderBy: { id: 'desc' } }),
    ]);
    if (!source?.enabled || (!this.mqtt && !privateIPv4(source.host)) || source.intervalMs > 500) {
      throw new Error(this.mqtt ? 'Cần dữ liệu mới từ nguồn MQTT protocol 5 (chu kỳ ≤500 ms).' : 'Cần nguồn robot LAN đang đọc /sensors (≤500 ms), firmware thucte-web chế độ TCP (protocol 4).');
    }
    if (!sample || !sample.bootId || sample.controlProtocol !== (this.mqtt ? 5 : 4)) throw new Error('Chưa có mẫu từ đúng chế độ firmware robot.');
    if (Date.now() - (source.lastReadingAt?.getTime() ?? 0) > 1300 || Date.now() - sample.receivedAt.getTime() > 1300) {
      throw new Error(`Quá 1,3 giây không nhận mẫu trạng thái robot qua ${this.mqtt ? 'MQTT' : 'HTTP'}; đã yêu cầu dừng.`);
    }
    if (sample.gasActive || !sample.mq2Sampled || sample.mq2Raw === null) throw new Error('MQ-2 chưa sẵn sàng hoặc có cảnh báo gas; không chạy.');
    if (run.firmwareBoot && (sample.bootId !== run.firmwareBoot || run.host !== source.host)) throw new Error('Nguồn robot hoặc phiên ESP32 đã thay đổi.');
    if (!run.firmwareBoot && (sample.direction !== 'S' || sample.pwm !== 0)) throw new Error('Robot chưa báo dừng.');
    run.firmwareBoot = sample.bootId; run.host = source.host;
    run.lastSafetyPoll = Date.now();
  }
  async start(owner: string, body: unknown) {
    await this.ready;
    if (!this.key || this.key.length < 24 || this.key.length > 128) throw new Error('Backend chưa có khóa điều khiển robot.');
    const d = definition.parse(body);
    if (this.running.has(d.deviceId)) throw new Error('Robot đang có lượt tự hành.');
    const { path, midIndex } = buildGuiReference(d.raw, d.map, d.drawing);
    const segments = guiSegments(path, midIndex);
    if (segments.some(s => s.length > 2000)) throw new Error('Mỗi chặng tối đa 2000 điểm.');
    const now = Date.now();
    const run: Run = { owner, deviceId: d.deviceId, id: '', host: '', start: now, heartbeat: now, lastRx: now, busy: true,
      buffer: '', cancelled: false, path, segments, segment: 0, activeSegment: 0, complete: false,
      pose: { ...path[0]! }, robot: d.robot, stats: emptyMetrics(), lastDistance: null, samples: [], lastSafetyPoll: 0 };
    this.running.set(d.deviceId, run);
    try {
      await this.safety(run); this.check(run);
      if (!this.mqtt && [...this.running.values()].some(other => other !== run && other.host === run.host)) throw new Error('Địa chỉ ESP32 đang được một lượt khác sử dụng.');
      const record = await this.db.trajectoryRun.create({ data: { deviceId: d.deviceId, status: 'starting',
        definition: JSON.stringify({ ...d, path, midIndex, controller: this.mqtt ? 'gui-mqtt' : 'gui-tcp', spacing: guiSpacing }) } });
      run.id = record.id; this.check(run);
      const socket = run.socket = this.connect(run.host, run.deviceId, run.firmwareBoot!);
      socket.on('data', (chunk: string) => this.receive(run, chunk));
      const fault = () => { if (!run.cancelled) run.fault = new Error(this.mqtt ? 'Mất phiên MQTT tới ESP32.' : 'Mất kết nối TCP ESP32; kiểm tra cổng 8888 hoặc đóng GUI Python.'); };
      socket.on('error', fault); socket.on('close', fault);
      const params = await this.command(run, 'params', { robot_pure_pursuit: d.robot, pid_feedforward: d.pid });
      if (params.boot_id !== run.firmwareBoot || params.trajectory_api !== 1) throw new Error('ESP32 chưa hỗ trợ API bản đồ hoặc không khớp phiên kết nối.');
      await this.command(run, 'init_pose', run.pose);
      await this.sendSegment(run);
      this.check(run);
      await this.db.trajectoryRun.updateMany({ where: { id: run.id, status: 'starting' }, data: { status: 'running' } });
      this.check(run);
      run.busy = false;
      return { id: run.id };
    } catch (error) {
      if (run.id && run.cancelled) await this.db.trajectoryRun.updateMany({ where: { id: run.id, status: 'starting' },
        data: { status: 'cancelled', endedAt: new Date() } });
      await this.finish(run, 'failed', error instanceof Error ? error.message : 'Không khởi động được.');
      throw error;
    }
  }
  heartbeat(owner: string, deviceId: string) { const run = this.running.get(deviceId); if (run?.owner === owner && !run.cancelled) run.heartbeat = Date.now(); }
  async stop(owner: string, deviceId: string) {
    const run = this.running.get(deviceId); if (!run) return;
    if (run.owner !== owner) throw new Error('Lượt chạy thuộc cửa sổ khác.');
    await this.finish(run, 'cancelled');
  }
  disconnect(owner: string) { for (const run of this.running.values()) if (run.owner === owner) void this.stop(owner, run.deviceId).catch(console.error); }
  async close() { clearInterval(this.timer); await Promise.allSettled([...this.running.values()].map(run => this.stop(run.owner, run.deviceId))); }
  private check(run: Run) {
    if (run.fault) throw run.fault;
    if (run.cancelled || Date.now() - run.heartbeat > 1000) throw new Error('Lượt chạy đã bị hủy hoặc mất heartbeat.');
  }
  private write(run: Run, packet: Packet) {
    const socket = run.socket;
    if (!socket || socket.destroyed || socket.writableLength > 8192) throw new Error('Kênh điều khiển đã đóng hoặc không theo kịp.');
    socket.write(JSON.stringify({ ...packet, key: this.key }) + '\n');
  }
  private command(run: Run, type: string, fields: Packet = {}, ack = type) {
    if (type !== 'stop') this.check(run);
    return new Promise<Packet>((resolve, reject) => {
      if (run.waiter) { reject(new Error('ESP32 chưa phản hồi lệnh trước.')); return; }
      const timeout = setTimeout(() => { run.waiter = undefined; reject(new Error('ESP32 không xác nhận lệnh quỹ đạo.')); }, 850);
      run.waiter = { type: ack, resolve, reject, timeout };
      try { this.write(run, { type, ...fields }); }
      catch (error) { this.clearWaiter(run); reject(error); }
    });
  }
  private clearWaiter(run: Run) {
    const waiter = run.waiter; run.waiter = undefined;
    if (waiter) clearTimeout(waiter.timeout);
    return waiter;
  }
  private async sendSegment(run: Run) {
    const points = run.segments[run.segment]!;
    for (let i = 0; i < points.length; i += 25) {
      await this.command(run, 'traj_batch', { points: points.slice(i, i + 25), ack: true });
    }
    const id = run.segment + 1;
    run.complete = false; run.lastSequence = undefined;
    const response = await this.command(run, 'start', { command_id: id }, 'started');
    if (response.segment_id !== id) throw new Error('ESP32 xác nhận sai chặng.');
  }
  private receive(run: Run, chunk: string) {
    if (run.fault && !run.cancelled) return;
    run.buffer += chunk;
    if (run.buffer.length > 32768) { run.fault = new Error('Luồng TCP vượt giới hạn.'); return; }
    let end: number;
    while ((end = run.buffer.indexOf('\n')) >= 0) {
      const line = run.buffer.slice(0, end); run.buffer = run.buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        if (line.length > 1024) throw new Error('Phản hồi TCP quá dài.');
        const p: Packet = JSON.parse(line);
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Phản hồi TCP sai định dạng.');
        if (p.ok === false) throw new Error('ESP32 từ chối lệnh; kiểm tra chế độ, khóa, MQ-2 hoặc trạng thái robot.');
        if (p.ok === true && p.type === run.waiter?.type) {
          if (p.type === 'started' && p.segment_id === run.segment + 1 && !run.cancelled) {
            run.lastSequence = n(0, 4294967295).int().parse(p.sample_seq);
            run.activeSegment = run.segment + 1; run.lastRx = Date.now(); run.segmentHasSamples = false;
          }
          this.clearWaiter(run)?.resolve(p);
        } else if (!run.cancelled && run.activeSegment && p.segment_id === run.activeSegment) this.sample(run, p);
      } catch (error) {
        run.fault = error instanceof Error ? error : new Error('Phản hồi TCP lỗi.');
        this.clearWaiter(run)?.reject(run.fault);
        return;
      }
    }
  }
  private sample(run: Run, p: Packet) {
    const parsed = z.object({ omega_L: n(-1000, 1000), omega_R: n(-1000, 1000), sample_seq: n(0, 4294967295).int(),
      dt_ms: n(1, 200).int(), segment_finished: z.boolean() }).parse(p);
    if (parsed.sample_seq === run.lastSequence) return;
    if (run.lastSequence !== undefined && parsed.sample_seq !== ((run.lastSequence + 1) >>> 0)) throw new Error('Mất mẫu vận tốc ESP32; dừng thay vì nội suy.');
    run.lastSequence = parsed.sample_seq; run.lastRx = Date.now();
    const pose = guiMidpoint(run.pose, parsed.omega_L, parsed.omega_R, run.robot, parsed.dt_ms / 1000);
    run.pose = pose;
    const error = cte(pose, run.path);
    run.stats = appendMetric(run.stats, error); const stats = metricSummary(run.stats);
    run.lastDistance = distance(pose, run.path.at(-1)!);
    if (run.samples.length >= 256) throw new Error('Không ghi kịp mẫu ESP32.');
    const elapsed = (run.lastRx - run.start) / 1000, dt = parsed.dt_ms / 1000;
    run.sampleTime = run.sampleTime === undefined ? elapsed : run.segmentHasSamples ? run.sampleTime + dt : Math.max(elapsed, run.sampleTime + dt);
    run.segmentHasSamples = true;
    run.samples.push({ ...pose, time: run.sampleTime, distance: run.lastDistance, eta: null,
      omegaLeft: parsed.omega_L, omegaRight: parsed.omega_R, cte: error, meanCte: stats.mean, rmseCte: stats.rmse,
      segment: run.activeSegment, firmwareSequence: parsed.sample_seq, receivedAtMs: run.lastRx });
    if (parsed.segment_finished) { run.complete = true; run.activeSegment = 0; }
  }
  private async flush(run: Run) {
    if (run.writing) await run.writing;
    const rows = run.samples.splice(0);
    if (!rows.length) return;
    const writing = Promise.resolve(this.db.trajectorySample.createMany({ data: rows.map(data => ({ runId: run.id, data: JSON.stringify(data) })) }));
    run.writing = writing;
    try { await writing; }
    catch {
      run.samples.unshift(...rows);
      throw new Error('Không lưu được mẫu vận tốc ESP32.');
    } finally { if (run.writing === writing) run.writing = undefined; }
  }
  private async tick(run: Run) {
    run.busy = true;
    try {
      this.check(run);
      if (!run.socket?.independentHeartbeat) this.write(run, { type: 'heartbeat' });
      await this.flush(run);
      if (Date.now() - run.lastSafetyPoll >= 250) await this.safety(run);
      if (run.complete) {
        // Poll again before re-energizing the motors for leg 2.
        if (run.segment + 1 < run.segments.length) await this.safety(run);
        this.check(run);
        if (++run.segment >= run.segments.length) { await this.finish(run, 'succeeded'); return; }
        await this.sendSegment(run);
      }
    } catch (error) { await this.finish(run, 'failed', error instanceof Error ? error.message : 'Lỗi lượt chạy.'); }
    finally { run.busy = false; }
  }
  private finish(run: Run, status: string, reason = ''): Promise<void> {
    if (run.ending) return run.ending;
    run.cancelled = true;
    const waiter = this.clearWaiter(run); waiter?.reject(new Error('Lượt chạy đã kết thúc.'));
    run.ending = (async () => {
      if (run.socket && !run.socket.destroyed && !run.socket.connecting) {
        try { await this.command(run, 'stop', {}, 'stopped'); }
        catch { status = 'stop-unconfirmed'; reason += `${reason ? ' ' : ''}Chưa nhận xác nhận STOP; watchdog ESP32 vẫn hoạt động.`; }
      } else if (run.activeSegment) {
        status = 'stop-unconfirmed'; reason += `${reason ? ' ' : ''}Mất kênh điều khiển; chưa nhận xác nhận STOP.`;
      }
      run.socket?.destroy();
      try {
        if (run.id) {
          try { await this.flush(run); } catch { if (status === 'succeeded') status = 'failed'; reason ||= 'Không ghi được đầy đủ dữ liệu.'; }
          await this.db.trajectoryRun.update({ where: { id: run.id }, data: { status, endedAt: new Date(),
            summary: JSON.stringify({ reason, duration: (Date.now() - run.start) / 1000, finalDistance: run.lastDistance,
              cte: metricSummary(run.stats), count: run.stats.count, source: this.mqtt ? 'ESP32 MQTT' : 'ESP32 TCP' }) } });
        }
      } finally { if (this.running.get(run.deviceId) === run) this.running.delete(run.deviceId); }
    })();
    return run.ending;
  }
}
