import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { Server, Socket } from 'socket.io';
import { z } from 'zod';
import { deviceIdSchema } from './validation.js';
import { privateIPv4, RobotHttpError } from './robot-http.js';
import type { RobotHttpService } from './robot-http-service.js';
import { robotConfigSchema } from './odometry.js';
import { assertProtocolEncoderMode } from './robot-reference.js';

export type ControlTarget = { host: string; port: number; bootId: string; epoch: number; seq: number; deviceId?: string };
const velocitySchema = z.object({ left: z.number().finite().min(-22).max(22), right: z.number().finite().min(-22).max(22),
  ticks: z.number().finite().min(1).max(100000), signLeft: z.union([z.literal(-1), z.literal(1)]), signRight: z.union([z.literal(-1), z.literal(1)]) }).strict();
export type WireCommand = { seq: number; lease: string; direction: 'F' | 'B' | 'L' | 'R' | 'S'; pwm: number; resetId?: string; velocity?: z.infer<typeof velocitySchema> };
export type ControlWriter = (target: ControlTarget, command: WireCommand, key: string, signal: AbortSignal) => Promise<{ encoderEpoch?: number }>;
export const writeRobotControl: ControlWriter = (target, command, key, signal) => new Promise((resolve, reject) => {
  const body = new URLSearchParams({ seq: String(command.seq), lease: command.lease, direction: command.direction,
    pwm: String(command.pwm), boot_id: target.bootId, encoder_epoch: String(target.epoch), ...(command.resetId ? { reset_id: command.resetId } : {}),
    ...(command.velocity ? { omega_left: String(command.velocity.left), omega_right: String(command.velocity.right), ticks: String(command.velocity.ticks), sign_left: String(command.velocity.signLeft), sign_right: String(command.velocity.signRight) } : {}) }).toString();
  const req = request({ hostname: target.host, port: target.port, method: 'POST',
    path: command.resetId ? '/web/encoder/reset' : command.velocity ? '/web/velocity' : '/web/control', signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'X-Robot-Key': key, Connection: 'close' } }, res => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (part: string) => { text += part; if (text.length > 4096) req.destroy(new Error('Phản hồi điều khiển quá lớn.')); });
    res.on('error', reject);
    res.on('end', () => {
      if (res.statusCode !== 200) { reject(new Error(`Robot từ chối HTTP ${res.statusCode}. Kiểm tra sketch mới, khóa và trạng thái xe đã dừng.`)); return; }
      try {
        const data = JSON.parse(text) as Record<string, unknown>;
        if (data.ok !== true || data.seq !== command.seq || (command.resetId && (typeof data.encoder_epoch !== 'number' || data.boot_id !== target.bootId))) throw new Error();
        resolve({ encoderEpoch: typeof data.encoder_epoch === 'number' ? data.encoder_epoch : undefined });
      } catch { reject(new Error('Phản hồi điều khiển không hợp lệ; chưa xác nhận robot thực hiện.')); }
    });
  });
  const timer = setTimeout(() => req.destroy(new Error('Lệnh robot timeout 350 ms; đã hủy điều khiển.')), 350);
  req.once('close', () => clearTimeout(timer)); req.once('error', reject); req.end(body);
});

const driveSchema = z.object({ deviceId: deviceIdSchema, leaseId: z.string().regex(/^[a-f0-9]{32}$/),
  gesture: z.number().int().positive().max(1e9), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  direction: z.enum(['F', 'B', 'L', 'R']), pwm: z.number().int().min(1).max(255), velocity: velocitySchema.optional() }).strict();
type Drive = z.infer<typeof driveSchema>;
type Lease = { id: string; owner: string; deviceId: string; target: ControlTarget; gesture: number | null;
  lastGesture: number; lastSequence: number; lastHeartbeat: number; stopping: boolean; flight?: AbortController;
  sending: boolean; pending?: Drive; direction: WireCommand['direction']; pwm: number };
type ArmIntent = { owner: string; abort: AbortController; target?: ControlTarget };

export class RobotControlService {
  private leases = new Map<string, Lease>();
  private arms = new Map<string, ArmIntent>();
  private resetting = new Set<string>();
  private serials = new Map<string, number>();
  private checking = new Set<string>();
  private timer: NodeJS.Timeout;
  private closed = false;
  constructor(private prisma: PrismaClient, private io: Server, private collector: Pick<RobotHttpService, 'resetBaseline'>,
    private writer: ControlWriter = writeRobotControl, private key = process.env.ROBOT_CONTROL_KEY ?? '', private mqtt = false) {
    this.timer = setInterval(() => { void this.watchdog(); }, 100); this.timer.unref();
  }
  private configured() { return this.key.length >= 24 && this.key !== 'replace-with-your-random-control-key'; }
  private async target(deviceId: string, motion = false, fresh = true) {
    if (!this.configured()) throw new RobotHttpError(409, 'Cần đặt ROBOT_CONTROL_KEY (ít nhất 24 ký tự), giống config.h ESP32.');
    const source = await this.prisma.robotHttpSource.findUnique({ where: { deviceId } });
    if (!source || (!this.mqtt && !privateIPv4(source.host))) throw new RobotHttpError(409, this.mqtt ? 'Chưa lưu mã robot MQTT.' : 'Chưa cấu hình IP LAN của robot.');
    const sample = await this.prisma.robotSensorSnapshot.findFirst({ where: { deviceId }, orderBy: { id: 'desc' } });
    if (fresh) {
      if (!source.enabled) throw new RobotHttpError(409, 'Bộ thu dữ liệu robot đang tắt.');
      if (source.intervalMs > 1000) throw new RobotHttpError(409, 'Chu kỳ đọc robot phải ≤1000 ms.');
      if (source.lastError) throw new RobotHttpError(409, `Bộ thu dữ liệu robot báo lỗi: ${source.lastError}`);
      if (!source.lastReadingAt || !sample || Date.now() - sample.receivedAt.getTime() > 2000) {
        throw new RobotHttpError(409, 'Cần dữ liệu robot mới dưới 2 giây; mẫu cuối đã cũ hoặc chưa có mẫu.');
      }
    }
    if (fresh && (!sample?.bootId || sample.encoderEpoch === null || !this.protocolReady(sample.controlProtocol) || sample.controlSeq === null)) {
      if (this.mqtt) throw new RobotHttpError(409, 'Cần firmware MQTT protocol 5 và mẫu mới từ EMQX.');
      throw new RobotHttpError(409, sample?.controlProtocol === 4 ? 'Firmware đang ở chế độ GUI TCP; Web chỉ giám sát.' : 'Cần nạp sketch firmware HTTP esp32-web-control hoặc thucte-web hỗ trợ điều khiển có xác thực.');
    }
    if (motion && (source.gasActive || !sample?.mq2Sampled)) throw new RobotHttpError(409, 'Khóa chạy xe: MQ-2 đang cảnh báo hoặc chưa có mẫu hợp lệ.');
    return { source, sample, wire: { host: source.host, port: source.port, bootId: sample?.bootId ?? 'unknown', epoch: sample?.encoderEpoch ?? 0, seq: sample?.controlSeq ?? 0,
      ...(this.mqtt ? { deviceId } : {}) } };
  }
  private protocolReady(protocol: number | null) { return this.mqtt ? protocol === 5 : [1, 2, 3].includes(protocol ?? 0); }
  private serial(deviceId: string, target: ControlTarget) {
    const seq = Math.max(Date.now() * 1000, (this.serials.get(deviceId) ?? 0) + 1, target.seq + 1);
    if (!Number.isSafeInteger(seq)) throw new RobotHttpError(409, 'Số thứ tự điều khiển vượt giới hạn.');
    this.serials.set(deviceId, seq); return seq;
  }
  private announce(deviceId: string, error?: string) {
    const l = this.leases.get(deviceId);
    this.io.to('authenticated').emit('robot:control:status', { deviceId, hasOwner: !!l,
      state: l?.gesture ? 'moving' : l ? 'armed' : 'idle', direction: l?.direction ?? 'S', pwm: l?.pwm ?? 0, error });
  }
  async status(deviceId: string) {
    let reason = '', canArm = false, canReset = false, firmwareReady = false;
    try {
      const saved = await this.target(deviceId, false, false);
      firmwareReady = !!saved.sample?.bootId && this.protocolReady(saved.sample.controlProtocol);
    } catch { /* No key/source: no control transport is available. */ }
    try {
      const { source, sample } = await this.target(deviceId);
      canArm = !source.gasActive && !!sample?.mq2Sampled;
      canReset = sample?.direction === 'S' && sample.pwm === 0 && sample.deltaLeft === 0 && sample.deltaRight === 0 && !this.leases.get(deviceId)?.gesture;
      if (!canArm) reason = 'Khóa chạy xe: MQ-2 đang cảnh báo hoặc chưa có mẫu hợp lệ.';
    } catch (error) { reason = error instanceof Error ? error.message : 'Chưa sẵn sàng.'; }
    const lease = this.leases.get(deviceId);
    return { deviceId, configured: this.configured(), firmwareReady, canArm, canReset, reason, hasOwner: !!lease,
      state: lease?.gesture ? 'moving' : lease ? 'armed' : 'idle', direction: lease?.direction ?? 'S', pwm: lease?.pwm ?? 0 };
  }
  async arm(owner: string, deviceId: string) {
    if (this.closed || this.leases.has(deviceId) || this.arms.has(deviceId) || this.resetting.has(deviceId)) throw new RobotHttpError(409, 'Robot đang có phiên điều khiển hoặc đang xử lý.');
    const intent: ArmIntent = { owner, abort: new AbortController() }; this.arms.set(deviceId, intent);
    try {
      const { wire } = await this.target(deviceId, true); intent.target = wire;
      if (intent.abort.signal.aborted) throw new RobotHttpError(409, 'Đã hủy bật điều khiển.');
      const id = randomBytes(16).toString('hex');
      await this.writer(wire, { seq: this.serial(deviceId, wire), lease: `${id}_0`, direction: 'S', pwm: 0 }, this.key, intent.abort.signal);
      if (this.closed || intent.abort.signal.aborted || this.arms.get(deviceId) !== intent) throw new RobotHttpError(409, 'Đã hủy bật điều khiển.');
      this.leases.set(deviceId, { id, owner, deviceId, target: wire, gesture: null, lastGesture: 0, lastSequence: 0,
        lastHeartbeat: Date.now(), stopping: false, sending: false, direction: 'S', pwm: 0 });
      this.announce(deviceId); return { leaseId: id };
    } finally { if (this.arms.get(deviceId) === intent) this.arms.delete(deviceId); }
  }
  async drive(owner: string, body: unknown) {
    const cmd = driveSchema.parse(body), l = this.leases.get(cmd.deviceId);
    if (!l || l.owner !== owner || l.id !== cmd.leaseId || l.stopping || this.closed) throw new RobotHttpError(409, 'Phiên điều khiển đã hủy; cần bật lại.');
    if (cmd.sequence <= l.lastSequence || (l.gesture === null && cmd.gesture <= l.lastGesture) || (l.gesture !== null && l.gesture !== cmd.gesture)) throw new RobotHttpError(409, 'Gói điều khiển cũ hoặc cử chỉ đã kết thúc.');
    l.lastSequence = cmd.sequence; l.gesture = cmd.gesture; l.lastGesture = cmd.gesture;
    const { wire, sample } = await this.target(cmd.deviceId, true);
    if (cmd.velocity && ![2, 3].includes(sample?.controlProtocol ?? 0)) throw new RobotHttpError(409, 'Tự hành cần firmware PID protocol 2 hoặc 3.');
    if (cmd.velocity && sample?.controlProtocol === 3) {
      const device = await this.prisma.robotDevice.findUnique({ where: { deviceId: cmd.deviceId } });
      const config = device && robotConfigSchema.parse(JSON.parse(device.config));
      try { assertProtocolEncoderMode(3, config?.encoderMode); }
      catch (error) { throw new RobotHttpError(409, error instanceof Error ? error.message : 'Sai chế độ encoder.'); }
      if (!config || cmd.velocity.ticks !== config.ticksPerWheelRevolution ||
          cmd.velocity.signLeft !== config.encoderSignLeft || cmd.velocity.signRight !== config.encoderSignRight) {
        throw new RobotHttpError(409, 'Lệnh vận tốc không khớp hiệu chuẩn x2 đã lưu.');
      }
    }
    if (this.leases.get(cmd.deviceId) !== l || l.stopping || l.gesture !== cmd.gesture || l.lastSequence !== cmd.sequence) return;
    if (wire.bootId !== l.target.bootId || wire.epoch !== l.target.epoch || wire.host !== l.target.host || wire.port !== l.target.port) {
      await this.stop(owner, cmd.deviceId, true); throw new RobotHttpError(409, 'Robot reboot/reset/đổi IP; cần bật điều khiển lại.');
    }
    l.lastHeartbeat = Date.now(); l.pending = cmd; void this.pump(l);
  }
  private async pump(l: Lease) {
    if (l.sending || !l.pending || this.leases.get(l.deviceId) !== l || l.stopping || Date.now() - l.lastHeartbeat > 450) return;
    const cmd = l.pending; l.pending = undefined; l.sending = true;
    const flight = new AbortController(); l.flight = flight;
    try {
      await this.writer(l.target, { seq: this.serial(l.deviceId, l.target), lease: `${l.id}_${cmd.gesture}`, direction: cmd.direction, pwm: cmd.pwm, velocity: cmd.velocity }, this.key, flight.signal);
      if (this.leases.get(l.deviceId) === l && !l.stopping && l.gesture === cmd.gesture) { l.direction = cmd.direction; l.pwm = cmd.pwm; this.announce(l.deviceId); }
    } catch (error) {
      if (!flight.signal.aborted && this.leases.get(l.deviceId) === l) await this.revoke(l, error instanceof Error ? error.message : 'Lỗi điều khiển.');
    } finally { l.sending = false; if (l.flight === flight) l.flight = undefined; if (l.pending) void this.pump(l); }
  }
  async stop(owner: string, deviceId: string, disarm = false) {
    const intent = this.arms.get(deviceId); intent?.abort.abort(); this.arms.delete(deviceId);
    const l = this.leases.get(deviceId);
    const keep = l && l.owner === owner && !disarm;
    if (l) {
      l.flight?.abort(); l.pending = undefined; l.gesture = null; l.stopping = true; l.direction = 'S'; l.pwm = 0;
      if (!keep) { this.leases.delete(deviceId); this.io.to(l.owner).emit('robot:control:revoked', { deviceId, reason: 'Đã hủy điều khiển / yêu cầu dừng.' }); }
    }
    const target = l?.target ?? intent?.target ?? (await this.target(deviceId, false, false)).wire;
    try {
      await this.writer(target, { seq: this.serial(deviceId, target), lease: l ? `${l.id}_${l.lastGesture}` : 'emergency_stop', direction: 'S', pwm: 0 }, this.key, new AbortController().signal);
      if (keep && this.leases.get(deviceId) === l) { l.stopping = false; l.lastHeartbeat = Date.now(); }
      this.announce(deviceId); return { stopped: true };
    } catch (error) {
      if (l) { this.leases.delete(deviceId); this.io.to(l.owner).emit('robot:control:revoked', { deviceId, reason: 'Chưa xác nhận dừng; chờ watchdog hoặc ngắt nguồn motor.' }); }
      this.announce(deviceId, 'Chưa xác nhận robot dừng.'); throw error;
    }
  }
  owns(owner: string, deviceId: string, leaseId: string) { const l = this.leases.get(deviceId); return l?.owner === owner && l.id === leaseId && !l.stopping; }
  async velocity(owner: string, deviceId: string, leaseId: string, sequence: number, v: number, omega: number, calibration: unknown) {
    const c = robotConfigSchema.parse(calibration);
    let left = (v - omega * c.wheelBase / 2) / c.wheelRadiusLeft, right = (v + omega * c.wheelBase / 2) / c.wheelRadiusRight;
    const scale = Math.max(1, Math.abs(left) / 22, Math.abs(right) / 22); left /= scale; right /= scale;
    await this.drive(owner, { deviceId, leaseId, sequence, gesture: 1, direction: 'F', pwm: 1,
      velocity: { left, right, ticks: c.ticksPerWheelRevolution, signLeft: c.encoderSignLeft, signRight: c.encoderSignRight } });
  }
  private async revoke(l: Lease, reason: string) {
    if (this.leases.get(l.deviceId) !== l) return;
    this.io.to(l.owner).emit('robot:control:revoked', { deviceId: l.deviceId, reason });
    try { await this.stop(l.owner, l.deviceId, true); } catch { /* Firmware watchdog is the final fallback. */ }
  }
  private async watchdog() {
    for (const l of this.leases.values()) {
      if (this.checking.has(l.deviceId)) continue;
      this.checking.add(l.deviceId);
      try {
        if (Date.now() - l.lastHeartbeat > (l.gesture === null ? 30000 : 450)) { await this.revoke(l, 'Hết heartbeat / quá thời gian chờ; đã yêu cầu dừng.'); continue; }
        const { wire } = await this.target(l.deviceId, true);
        if (wire.host !== l.target.host || wire.port !== l.target.port || wire.bootId !== l.target.bootId || wire.epoch !== l.target.epoch) await this.revoke(l, 'Robot đổi trạng thái; đã yêu cầu dừng.');
      } catch (error) { await this.revoke(l, error instanceof Error ? error.message : 'Mất dữ liệu robot.'); }
      finally { this.checking.delete(l.deviceId); }
    }
  }
  async reset(owner: string, deviceId: string) {
    if (this.closed || this.resetting.has(deviceId) || this.arms.has(deviceId)) throw new RobotHttpError(409, 'Robot đang xử lý yêu cầu khác.');
    const l = this.leases.get(deviceId);
    if (l && l.owner !== owner) throw new RobotHttpError(409, 'Robot có người điều khiển khác; yêu cầu dừng trước.');
    this.resetting.add(deviceId);
    try {
      const { wire, sample } = await this.target(deviceId);
      if (sample?.direction !== 'S' || sample.pwm !== 0 || sample.deltaLeft !== 0 || sample.deltaRight !== 0) throw new RobotHttpError(409, 'Chỉ reset khi motor dừng và encoder không thay đổi.');
      await this.stop(owner, deviceId, true);
      await new Promise(resolve => setTimeout(resolve, 250));
      const result = await this.writer(wire, { seq: this.serial(deviceId, wire), lease: 'encoder_reset', direction: 'S', pwm: 0, resetId: randomBytes(16).toString('hex') }, this.key, new AbortController().signal);
      await this.collector.resetBaseline(deviceId);
      return { reset: true, encoderEpoch: result.encoderEpoch };
    } finally { this.resetting.delete(deviceId); }
  }
  disconnect(owner: string) {
    for (const [id, intent] of this.arms) if (intent.owner === owner) void this.stop(owner, id, true).catch(() => {});
    for (const l of this.leases.values()) if (l.owner === owner) void this.revoke(l, 'Mất Socket.IO / đăng xuất; đã yêu cầu dừng.');
  }
  async close() {
    this.closed = true; clearInterval(this.timer);
    await Promise.allSettled([...this.leases.values()].map(l => this.stop(l.owner, l.deviceId, true)));
    for (const intent of this.arms.values()) intent.abort.abort(); this.arms.clear();
  }
}

export function bindRobotControl(io: Server, service: RobotControlService, disabledReason?: string) {
  io.on('connection', socket => {
    const guard = () => {
      if (disabledReason) throw new RobotHttpError(403, disabledReason);
      const origins = (process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173').split(',').map(s => s.trim());
      const expiry = Number(socket.data.sessionExpires);
      if (!origins.includes(socket.handshake.headers.origin ?? '')) throw new RobotHttpError(403, 'Origin điều khiển không hợp lệ. Mở đúng địa chỉ web được cho phép và tải lại trang.');
      if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new RobotHttpError(403, 'Phiên điều khiển không hợp lệ hoặc hết hạn. Hãy đăng xuất rồi đăng nhập lại.');
    };
    const handle = (event: string, fn: (body: unknown, socket: Socket) => Promise<unknown>) => {
      socket.on(event, (body: unknown, ack?: (value: unknown) => void) => {
        void (async () => { guard(); return fn(body, socket); })().then(data => { if (typeof ack === 'function') ack({ ok: true, data }); })
          .catch(error => { if (typeof ack === 'function') ack({ ok: false, error: error instanceof z.ZodError ? 'Lệnh không hợp lệ.' : error instanceof Error ? error.message : 'Lỗi điều khiển.' }); });
      });
    };
    const device = z.object({ deviceId: deviceIdSchema }).strict();
    handle('robot:control:arm', async (body, s) => service.arm(s.id, device.parse(body).deviceId));
    handle('robot:control:drive', async (body, s) => service.drive(s.id, body));
    handle('robot:control:stop', async (body, s) => { const b = device.extend({ disarm: z.boolean().default(false) }).parse(body); return service.stop(s.id, b.deviceId, b.disarm); });
    handle('robot:encoder:reset', async (body, s) => { const b = device.extend({ confirm: z.literal(true) }).parse(body); return service.reset(s.id, b.deviceId); });
    socket.on('disconnect', () => service.disconnect(socket.id));
  });
}
