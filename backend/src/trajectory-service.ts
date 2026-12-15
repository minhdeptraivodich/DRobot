import type { PrismaClient } from '@prisma/client';
import type { Express, RequestHandler } from 'express';
import type { Server } from 'socket.io';
import { z } from 'zod';
import { deviceIdSchema } from './validation.js';
import { robotConfigSchema, type RobotConfig } from './odometry.js';
import { RobotControlService } from './robot-control.js';
import { appendMetric, assertPathClear, cte, distance, emptyMetrics, metricSummary, pursue, type MetricState, type Point, type PursuitConfig } from './trajectory-math.js';
import { assertProtocolEncoderMode, linearToAngularVelocity } from './robot-reference.js';

const point = z.object({ x: z.number().finite().min(-1000).max(1000), y: z.number().finite().min(-1000).max(1000) }).strict();
const definitionSchema = z.object({ deviceId: deviceIdSchema, path: z.array(point).min(2).max(4000),
  config: z.object({ speed: z.number().finite().min(0.01).max(0.7), lookahead: z.number().finite().min(0.05).max(2),
    maxCurvature: z.number().finite().min(0.1).max(20), tolerance: z.number().finite().min(0.01).max(0.2) }).strict(),
  map: z.object({ cols: z.number().int().min(2).max(100), rows: z.number().int().min(2).max(100), cell: z.number().finite().min(0.01).max(5),
    originX: z.number().finite().min(-500).max(500), originY: z.number().finite().min(-500).max(500), blocked: z.array(z.string().regex(/^\d+,\d+$/)).max(10000) }).strict(),
  filter: z.object({ degree: z.literal(3), window: z.literal(15),
    spacing: z.number().finite().min(0.01).max(0.5).optional(),
    preprocessingSpacing: z.number().finite().positive().max(0.05).optional() }).strict(),
}).strict();
type Active = { owner: string; deviceId: string; id: string; lease: string; cancelled: boolean; busy: boolean; ending: boolean;
  sequence: number; progress: number; lastSample: number; session: string; stream: string; start: number;
  path: Point[]; config: PursuitConfig; calibration: RobotConfig; stats: MetricState; last?: Record<string, number | null>; heartbeat: number };

export class TrajectoryService {
  private active = new Map<string, Active>();
  private timer: NodeJS.Timeout;
  private ready: Promise<unknown>;
  constructor(private prisma: PrismaClient, private control: RobotControlService) {
    // A server restart never resumes motion or labels an interrupted run successful.
    this.ready = prisma.trajectoryRun.updateMany({ where: { status: { in: ['running', 'starting'] } }, data: { status: 'interrupted', endedAt: new Date() } });
    this.timer = setInterval(() => { for (const run of this.active.values()) if (run.id && !run.busy && !run.ending) void this.tick(run).catch(error => console.error('Trajectory persistence failed:', error instanceof Error ? error.message : 'unknown')); }, 100);
    this.timer.unref();
  }
  async start(owner: string, body: unknown) {
    await this.ready;
    const d = definitionSchema.parse(body);
    if (this.active.has(d.deviceId)) throw new Error('Robot đang chạy quỹ đạo.');
    const run: Active = { owner, deviceId: d.deviceId, id: '', lease: '', cancelled: false, busy: true, ending: false,
      sequence: 0, progress: 0, lastSample: 0, session: '', stream: '', start: Date.now(), path: d.path, config: d.config,
      calibration: {} as RobotConfig, stats: emptyMetrics(), heartbeat: Date.now() };
    this.active.set(d.deviceId, run);
    try {
      const [source, device, sample, firmware] = await Promise.all([
        this.prisma.robotHttpSource.findUnique({ where: { deviceId: d.deviceId } }),
        this.prisma.robotDevice.findUnique({ where: { deviceId: d.deviceId } }),
        this.latest(d.deviceId), this.prisma.robotSensorSnapshot.findFirst({ where: { deviceId: d.deviceId }, orderBy: { id: 'desc' } })]);
      if (!source?.odometryEnabled || source.odometryLastError || source.intervalMs > 200 || !device || !sample?.pose?.integrated || sample.stream.source !== 'device' ||
        sample.sessionId !== device.activeSessionId || sample.stream.externalId !== source.odometryStreamId || Date.now() - sample.receivedAt.getTime() > 800)
        throw new Error('Cần hiệu chuẩn odometry robot thật, bật theo dõi HTTP, chu kỳ 200 ms và có pose mới.');
      if (![2, 3].includes(firmware?.controlProtocol ?? 0)) throw new Error('Cần firmware PID protocol 2 hoặc 3 ở chế độ Web trước khi tự hành.');
      run.calibration = robotConfigSchema.parse(JSON.parse(device.config));
      assertProtocolEncoderMode(firmware?.controlProtocol, run.calibration.encoderMode);
      if (run.calibration.ticksPerWheelRevolution < 1 || run.calibration.ticksPerWheelRevolution > 100000) throw new Error('Ticks/vòng không phù hợp firmware PID.');
      if (distance(sample.pose, d.path[0]!) > d.config.tolerance) throw new Error('Điểm đầu phải khớp vị trí odometry hiện tại trong ngưỡng đến đích.');
      const heading = Math.atan2(d.path[1]!.y - d.path[0]!.y, d.path[1]!.x - d.path[0]!.x);
      if (Math.abs(Math.atan2(Math.sin(heading - sample.pose.theta), Math.cos(heading - sample.pose.theta))) > Math.PI / 3) throw new Error('Hướng xe cần khớp hướng đầu quỹ đạo (sai lệch dưới 60°).');
      assertPathClear(d.path, d.map);
      for (let i = 0; i < d.path.length; i++) {
        if (i && distance(d.path[i]!, d.path[i - 1]!) < 1e-8) throw new Error('Quỹ đạo có điểm trùng liên tiếp.');
      }
      if (run.cancelled) throw new Error('Đã hủy khởi động.');
      const lease = await this.control.arm(owner, d.deviceId); run.lease = lease.leaseId;
      if (run.cancelled) throw new Error('Đã hủy khởi động.');
      run.session = sample.sessionId; run.stream = sample.streamId;
      const record = await this.prisma.trajectoryRun.create({ data: { deviceId: d.deviceId, status: 'running', definition: JSON.stringify({ ...d, calibration: run.calibration }) } });
      run.id = record.id; run.start = record.startedAt.getTime(); run.busy = false; run.heartbeat = Date.now();
      if (run.cancelled) { await this.finish(run, 'cancelled'); throw new Error('Đã hủy khởi động.'); }
      return { id: run.id };
    } catch (error) {
      if (run.lease) await this.control.stop(owner, d.deviceId, true).catch(() => {});
      if (this.active.get(d.deviceId) === run) this.active.delete(d.deviceId);
      throw error;
    }
  }
  private latest(deviceId: string) { return this.prisma.encoderSample.findFirst({ where: { deviceId }, orderBy: { id: 'desc' }, include: { pose: true, stream: true } }); }
  heartbeat(owner: string, deviceId: string) { const run = this.active.get(deviceId); if (run?.owner === owner) run.heartbeat = Date.now(); }
  async stop(owner: string, deviceId: string) {
    const run = this.active.get(deviceId);
    if (!run) return;
    if (run.owner !== owner) throw new Error('Lượt chạy thuộc cửa sổ điều khiển khác.');
    run.cancelled = true;
    if (!run.id) { if (run.lease) await this.control.stop(owner, deviceId, true); return; }
    await this.finish(run, 'cancelled');
  }
  disconnect(owner: string) { for (const run of this.active.values()) if (run.owner === owner) void this.stop(owner, run.deviceId).catch(() => {}); }
  async close() { clearInterval(this.timer); await Promise.allSettled([...this.active.values()].map(run => this.stop(run.owner, run.deviceId))); }
  private async tick(run: Active) {
    run.busy = true;
    try {
      if (Date.now() - run.heartbeat > 1000) throw new Error('Mất heartbeat trang tự hành.');
      if (!this.control.owns(run.owner, run.deviceId, run.lease)) throw new Error('Phiên điều khiển đã dừng.');
      if (Date.now() - run.start > 20 * 60_000) throw new Error('Hết giới hạn 20 phút.');
      const sample = await this.latest(run.deviceId);
      if (run.cancelled || run.ending) return;
      if (!sample?.pose || sample.sessionId !== run.session || sample.streamId !== run.stream || Date.now() - sample.receivedAt.getTime() > 800) throw new Error('Mất pose mới hoặc đổi phiên odometry.');
      if (sample.id !== run.lastSample && sample.pose.breakBefore) throw new Error('Odometry bị gián đoạn/reset.');
      const result = pursue(sample.pose, run.path, run.progress, run.config); run.progress = result.index;
      if (sample.id !== run.lastSample) {
        const error = cte(sample.pose, run.path);
        const nextStats = appendMetric(run.stats, error), summary = metricSummary(nextStats);
        const nextSample = { time: Math.max(0, (sample.receivedAt.getTime() - run.start) / 1000), x: sample.pose.x, y: sample.pose.y,
          distance: result.goalDistance, remaining: result.remaining, velocity: sample.pose.linearVelocity,
          eta: result.reached ? 0 : Math.abs(sample.pose.linearVelocity) > 0.001 ? result.remaining / Math.abs(sample.pose.linearVelocity) : null,
          cte: error, meanCte: summary.mean, rmseCte: summary.rmse,
          omegaLeft: linearToAngularVelocity(sample.pose.speedLeft, run.calibration.wheelRadiusLeft),
          omegaRight: linearToAngularVelocity(sample.pose.speedRight, run.calibration.wheelRadiusRight),
          sampleId: sample.id, timestampMs: sample.timestamp.getTime(), receivedAtMs: sample.receivedAt.getTime() };
        await this.prisma.trajectorySample.create({ data: { runId: run.id, data: JSON.stringify(nextSample) } });
        run.lastSample = sample.id; run.last = nextSample; run.stats = nextStats;
      }
      if (run.cancelled || run.ending) return;
      if (result.reached) { await this.finish(run, 'succeeded'); return; }
      await this.control.velocity(run.owner, run.deviceId, run.lease, ++run.sequence, result.v, result.omega, run.calibration);
    } catch (error) { await this.finish(run, 'failed', error instanceof Error ? error.message : 'Lỗi tự hành.'); }
    finally { run.busy = false; }
  }
  private async finish(run: Active, status: string, reason = '') {
    if (run.ending) return; run.ending = true; run.cancelled = true;
    try {
      if (this.control.owns(run.owner, run.deviceId, run.lease)) await this.control.stop(run.owner, run.deviceId, true);
      else { status = 'failed'; reason ||= 'Phiên điều khiển đã bị hủy; không xác nhận đến đích.'; }
    }
    catch { status = 'stop-unconfirmed'; reason = 'Chưa nhận được xác nhận dừng từ ESP32.'; }
    try {
      await this.prisma.trajectoryRun.update({ where: { id: run.id }, data: { status, endedAt: new Date(), summary: JSON.stringify({
        reason, duration: (Date.now() - run.start) / 1000, finalDistance: run.last?.distance ?? null,
        cte: metricSummary(run.stats), count: run.stats.count }) } });
    } finally { if (this.active.get(run.deviceId) === run) this.active.delete(run.deviceId); }
  }
}

export function configureTrajectory(app: Express, prisma: PrismaClient, io: Server, auth: RequestHandler,
  service: Pick<TrajectoryService, 'start' | 'stop' | 'heartbeat' | 'disconnect' | 'close'> | undefined, disabledReason?: string) {
  app.get('/api/trajectory/runs', auth, (req, res, next) => {
    void (async () => { const deviceId = deviceIdSchema.parse(req.query.deviceId); res.json({ data: await prisma.trajectoryRun.findMany({ where: { deviceId }, orderBy: { startedAt: 'desc' }, take: 50, select: { id: true, startedAt: true, status: true } }) }); })().catch(next);
  });
  app.get('/api/trajectory/run/:id', auth, (req, res, next) => {
    void (async () => {
      const id = z.string().min(1).max(96).parse(req.params.id), after = z.coerce.number().int().min(0).default(0).parse(req.query.after);
      const run = await prisma.trajectoryRun.findUnique({ where: { id } });
      if (!run) { res.status(404).json({ error: 'Không có lượt chạy.' }); return; }
      const samples = await prisma.trajectorySample.findMany({ where: { runId: id, id: { gt: after } }, orderBy: { id: 'asc' }, take: 2000 });
      res.json({ ...run, definition: JSON.parse(run.definition), summary: JSON.parse(run.summary), samples: samples.map(s => ({ id: s.id, ...JSON.parse(s.data) })) });
    })().catch(next);
  });
  io.on('connection', socket => {
    for (const event of ['start', 'stop', 'heartbeat'] as const) socket.on(`trajectory:${event}`, (body: unknown, ack?: (v: unknown) => void) => {
      void (async () => {
        if (!service || disabledReason) throw new Error(disabledReason ?? 'Chế độ điều khiển không khả dụng.');
        const allowed = (process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173').split(',').map(s => s.trim());
        if (!allowed.includes(socket.handshake.headers.origin ?? '') || !(Number(socket.data.sessionExpires) > Date.now())) throw new Error('Phiên đăng nhập/Origin không hợp lệ.');
        if (event === 'start') return service.start(socket.id, body);
        const { deviceId } = z.object({ deviceId: deviceIdSchema }).strict().parse(body);
        return event === 'stop' ? service.stop(socket.id, deviceId) : service.heartbeat(socket.id, deviceId);
      })().then(data => { if (typeof ack === 'function') ack({ ok: true, data }); })
        .catch(error => { if (typeof ack === 'function') ack({ ok: false, error: error instanceof Error ? error.message : 'Lỗi tự hành.' }); });
    });
    socket.on('disconnect', () => service?.disconnect(socket.id));
  });
  return service;
}
