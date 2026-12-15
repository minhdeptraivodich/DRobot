import { Prisma, type PrismaClient, type RobotHttpSource, type RobotSensorSnapshot } from '@prisma/client';
import { encoderSchema, integrate, robotConfigSchema, type RobotConfig } from './odometry.js';
import { assertProtocolEncoderMode } from './robot-reference.js';

export class OdometryError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const sampleInclude = { pose: true, stream: { select: { externalId: true, source: true } } } as const;
export type StoredSample = Prisma.EncoderSampleGetPayload<{ include: typeof sampleInclude }>;
export function samplePayload(row: StoredSample) {
  return { ...row, stream: undefined, streamSessionId: row.stream.externalId, source: row.stream.source,
    timestamp: row.timestamp.toISOString(), receivedAt: row.receivedAt.toISOString() };
}

export class OdometryService {
  // Single authoritative writer. Also serializes config/reset with incoming packets.
  // Deploy one backend instance with SQLite; do not run several independent integrators.
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  constructor(private prisma: PrismaClient) {}

  private write<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if (this.pending >= 1000) return Promise.reject(new OdometryError(503, 'Hàng đợi encoder đầy; thử lại cùng sequence.'));
    this.pending++;
    const result = this.tail.then(() => this.prisma.$transaction(fn, { timeout: 15_000 }));
    this.tail = result.catch(() => {}).finally(() => { this.pending--; });
    return result;
  }

  configure(deviceId: string, config: RobotConfig) {
    const parsed = robotConfigSchema.parse(config);
    return this.write(async tx => {
      const device = await tx.robotDevice.findUnique({ where: { deviceId } });
      if (device?.activeSessionId) await tx.robotSession.update({ where: { id: device.activeSessionId }, data: { endedAt: new Date() } });
      return tx.robotDevice.upsert({ where: { deviceId },
        create: { deviceId, config: JSON.stringify(parsed) },
        update: { config: JSON.stringify(parsed), activeSessionId: null } });
    });
  }

  newSession(deviceId: string, reason: 'new-session' | 'reset-origin') {
    return this.write(async tx => {
      const device = await tx.robotDevice.findUnique({ where: { deviceId } });
      if (!device) throw new OdometryError(409, 'Cần cấu hình thông số robot trước.');
      if (device.activeSessionId) await tx.robotSession.update({ where: { id: device.activeSessionId }, data: { endedAt: new Date() } });
      const stream = device.activeStreamId ? await tx.encoderStream.findUnique({ where: { id: device.activeStreamId } }) : null;
      const session = await tx.robotSession.create({ data: { deviceId, config: device.config, reason, source: stream?.source ?? 'device' } });
      await tx.robotDevice.update({ where: { deviceId }, data: { activeSessionId: session.id } });
      return session;
    });
  }

  async ingestHttpSnapshot(row: RobotSensorSnapshot, source: RobotHttpSource) {
    return this.ingest({ device_id: row.deviceId, session_id: source.odometryStreamId,
      timestamp: row.receivedAt.toISOString(), sequence: row.id, encoder_left: row.encoderLeft, encoder_right: row.encoderRight,
      source: 'device', counter_reset: row.sampleState !== 'ok' }, row.receivedAt, 'robot-http');
  }

  async ingest(body: unknown, receivedAt = new Date(), transport: 'external' | 'robot-http' = 'external') {
    const input = encoderSchema.parse(body);
    const timestamp = new Date(input.timestamp);
    if (timestamp.getTime() > receivedAt.getTime() + 5 * 60_000) throw new OdometryError(400, 'Timestamp quá xa trong tương lai.');
    return this.write(async tx => {
      const binding = await tx.robotHttpSource.findUnique({ where: { deviceId: input.device_id } });
      if (transport === 'robot-http') {
        if (!binding?.enabled || !binding.odometryEnabled || binding.odometryStreamId !== input.session_id || input.source !== 'device') {
          throw new OdometryError(409, 'Nguồn encoder HTTP đã ngừng hoặc đổi cấu hình.');
        }
      } else if (binding?.odometryEnabled) {
        throw new OdometryError(409, 'Robot đang lấy encoder thật từ HTTP; không trộn MQTT/API/mô phỏng vào cùng robot. Tắt theo dõi HTTP trước khi đổi nguồn.');
      }
      const device = await tx.robotDevice.findUnique({ where: { deviceId: input.device_id } });
      if (!device) throw new OdometryError(409, 'Robot chưa có cấu hình; không tự giả định kích thước hoặc ticks/vòng.');
      let stream = await tx.encoderStream.findUnique({ where: { deviceId_externalId: { deviceId: input.device_id, externalId: input.session_id } } });
      if (stream) {
        if (stream.source !== input.source) throw new OdometryError(409, 'Không được đổi nhãn dữ liệu trong cùng stream.');
        const duplicate = await tx.encoderSample.findUnique({ where: { streamId_sequence: { streamId: stream.id, sequence: input.sequence } }, include: sampleInclude });
        if (duplicate) {
          if (duplicate.encoderLeft !== input.encoder_left || duplicate.encoderRight !== input.encoder_right || duplicate.timestamp.getTime() !== timestamp.getTime()) {
            throw new OdometryError(409, 'Sequence đã tồn tại với nội dung khác.');
          }
          return { duplicate: true, data: samplePayload(duplicate) };
        }
        if (stream.retiredAt || input.sequence <= stream.lastSequence || (stream.lastTimestamp && timestamp <= stream.lastTimestamp)) {
          throw new OdometryError(409, 'Gói sai thứ tự hoặc stream cũ đã kết thúc.');
        }
      }
      let sessionId = device.activeSessionId;
      if (!stream) {
        // A previously unseen boot/session cannot displace a newer sample with an old timestamp.
        const active = device.activeStreamId ? await tx.encoderStream.findUnique({ where: { id: device.activeStreamId } }) : null;
        if (active?.lastTimestamp && timestamp <= active.lastTimestamp) throw new OdometryError(409, 'Stream đến muộn; timestamp phải mới hơn stream hiện tại.');
        if (active) {
          await tx.encoderStream.update({ where: { id: active.id }, data: { retiredAt: receivedAt } });
          if (sessionId) await tx.robotSession.update({ where: { id: sessionId }, data: { endedAt: receivedAt } });
          sessionId = null;
        } else if (sessionId) {
          // A user may start tracking before the first packet: retain that requested
          // empty session rather than closing it and silently making another one.
          await tx.robotSession.update({ where: { id: sessionId }, data: { source: input.source } });
        }
        stream = await tx.encoderStream.create({ data: { deviceId: input.device_id, externalId: input.session_id, source: input.source } });
      }
      if (!sessionId) {
        const session = await tx.robotSession.create({ data: { deviceId: input.device_id, source: input.source, config: device.config, reason: 'stream-start' } });
        sessionId = session.id;
      }
      const session = await tx.robotSession.findUniqueOrThrow({ where: { id: sessionId } });
      const sessionConfig = robotConfigSchema.parse(JSON.parse(session.config));
      const previous = await tx.encoderSample.findFirst({ where: { sessionId }, orderBy: { id: 'desc' }, include: { pose: true } });
      let counterReset = input.counter_reset;
      if (transport === 'robot-http') {
        const rawRows = await tx.robotSensorSnapshot.findMany({ where: { id: { in: [input.sequence, ...(previous ? [previous.sequence] : [])] } } });
        const currentRaw = rawRows.find(row => row.id === input.sequence);
        const priorRaw = previous && rawRows.find(row => row.id === previous.sequence);
        if (!currentRaw || currentRaw.deviceId !== input.device_id || currentRaw.encoderLeft !== input.encoder_left ||
            currentRaw.encoderRight !== input.encoder_right || currentRaw.receivedAt.getTime() !== timestamp.getTime()) {
          throw new OdometryError(409, 'Mẫu encoder HTTP không khớp snapshot đã lưu.');
        }
        try { assertProtocolEncoderMode(currentRaw.controlProtocol, sessionConfig.encoderMode); }
        catch (error) { throw new OdometryError(409, error instanceof Error ? error.message : 'Sai chế độ encoder.'); }
        // Compare against the last INTEGRATED/SAVED packet, not just the preceding
        // HTTP snapshot: a reset-frame may have persisted just before a crash or a
        // temporary odometry failure. Missing that frame must never create a jump.
        if (priorRaw) counterReset ||= currentRaw.uptimeMs < priorRaw.uptimeMs ||
          (currentRaw.bootId !== null && priorRaw.bootId !== null && currentRaw.bootId !== priorRaw.bootId) ||
          (currentRaw.encoderEpoch !== null && priorRaw.encoderEpoch !== null && currentRaw.encoderEpoch !== priorRaw.encoderEpoch);
      }
      const pose = integrate(sessionConfig, { ...input, counter_reset: counterReset }, receivedAt, previous);
      const sample = await tx.encoderSample.create({ data: {
        deviceId: input.device_id, streamId: stream.id, sessionId, sequence: input.sequence,
        encoderLeft: input.encoder_left, encoderRight: input.encoder_right, timestamp, receivedAt,
        pose: { create: pose },
      }, include: sampleInclude });
      await tx.encoderStream.update({ where: { id: stream.id }, data: { lastSequence: input.sequence, lastTimestamp: timestamp } });
      await tx.robotDevice.update({ where: { deviceId: device.deviceId }, data: { activeStreamId: stream.id, activeSessionId: sessionId } });
      return { duplicate: false, data: samplePayload(sample) };
    });
  }

  async latest(deviceId: string) {
    const device = await this.prisma.robotDevice.findUnique({ where: { deviceId } });
    if (!device?.activeSessionId) return null;
    const row = await this.prisma.encoderSample.findFirst({ where: { sessionId: device.activeSessionId }, orderBy: { id: 'desc' }, include: sampleInclude });
    return row ? samplePayload(row) : null;
  }

  async history(sessionId: string, after: number, limit: number, through?: number) {
    // A fixed upper cursor lets a Dashboard finish restoring even while new packets arrive.
    const snapshotEnd = through ?? (await this.prisma.encoderSample.findFirst({ where: { sessionId }, orderBy: { id: 'desc' }, select: { id: true } }))?.id ?? 0;
    const rows = await this.prisma.encoderSample.findMany({ where: { sessionId, id: { gt: after, lte: snapshotEnd } }, orderBy: { id: 'asc' }, take: limit + 1, include: sampleInclude });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return { data: page.map(samplePayload), nextCursor: hasMore ? page.at(-1)!.id : null, snapshotEnd };
  }
}
