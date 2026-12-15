import { Prisma, type PrismaClient, type RobotHttpSource, type RobotSensorSnapshot } from '@prisma/client';
import type { Server } from 'socket.io';
import { gasState, gasThresholdSchema, readRobotSensors, robotHttpConfigSchema, robotMqttSourceSchema, robotSensorsSchema, RobotHttpError, type RobotHttpConfig } from './robot-http.js';
import { randomUUID } from 'node:crypto';
import { OdometryService } from './odometry-service.js';
import { robotConfigSchema } from './odometry.js';
import { withMq2Ppm, type Mq2Calibration } from '../../mqtt-data-server/src/mq2-ppm.mjs';

type Reader = (host: string, port: number, signal: AbortSignal, deviceId: string) => Promise<unknown>;
type Worker = { config: RobotHttpSource; controller: AbortController; timer?: NodeJS.Timeout; pending?: Promise<void> };
export const serializeSnapshot = (row: RobotSensorSnapshot) => ({ ...row, receivedAt: row.receivedAt.toISOString() });
export function serializeSource(row: RobotHttpSource, now = Date.now()) {
  const age = row.lastReadingAt ? Math.max(0, now - row.lastReadingAt.getTime()) : null;
  return { ...row, sensorUrl: `http://${row.host}:${row.port}/sensors`,
    online: row.enabled && !row.lastError && age !== null && age <= Math.max(3000, row.intervalMs * 4),
    staleAfterMs: Math.max(3000, row.intervalMs * 4) };
}

export class RobotHttpService {
  private workers = new Map<string, Worker>();
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  constructor(private prisma: PrismaClient, private io: Server, private reader: Reader = readRobotSensors,
     private odometry = new OdometryService(prisma), readonly transport: 'http' | 'mqtt' = 'http',
     private mq2?: { deviceId: string; profile: Mq2Calibration }) {}

  private presentSnapshot(row: RobotSensorSnapshot): ReturnType<typeof serializeSnapshot> & { mq2Ppm?: number | null; mq2Gas?: string } {
    const profile = this.mq2?.deviceId === row.deviceId ? this.mq2.profile : undefined;
    if (!profile) return serializeSnapshot(row);
    const sample = withMq2Ppm({ mq2_sampled: row.mq2Sampled, mq2_adc_voltage: row.mq2AdcVoltage,
      mq2_raw: row.mq2Raw }, profile);
    return { ...serializeSnapshot(row), mq2Ppm: sample.mq2_ppm ?? null, mq2Gas: profile.gas };
  }

  private source(row: RobotHttpSource) {
    const data = serializeSource(row);
    return { ...data, transport: this.transport,
      sensorUrl: this.transport === 'mqtt' ? `drobot/robot/v1/${row.deviceId}/event` : data.sensorUrl };
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => {});
    return next;
  }

  async start() {
    await this.queue(async () => {
      const sources = await this.prisma.robotHttpSource.findMany({ where: { enabled: true } });
      for (const source of sources) this.launch(source);
    });
  }

  async configure(input: (Omit<RobotHttpConfig, 'gasThreshold'> | Omit<RobotHttpConfig, 'host' | 'port' | 'gasThreshold'>)
    & { gasThreshold?: number }) {
    return this.queue(async () => {
      if (this.closed) throw new RobotHttpError(503, 'Bộ thu robot đang dừng.');
      const old = await this.prisma.robotHttpSource.findUnique({ where: { deviceId: input.deviceId } });
      const next = { ...input, gasThreshold: input.gasThreshold ?? old?.gasThreshold ?? 1600 };
      // Reuse the source table/IDs. MQTT-only rows use a non-IP marker so they
      // cannot be dialed after a rollback to HTTP without explicitly saving an IP.
      const config: RobotHttpConfig = this.transport === 'mqtt'
        ? { ...robotMqttSourceSchema.parse(next), host: old?.host ?? `mqtt:${input.deviceId}`, port: old?.port ?? 80 }
        : robotHttpConfigSchema.parse(next);
      if (!old && await this.prisma.robotHttpSource.count() >= 10) throw new RobotHttpError(409, 'Tối đa 10 nguồn robot.');
      let source: RobotHttpSource;
      try {
        source = await this.prisma.robotHttpSource.upsert({ where: { deviceId: config.deviceId },
          create: config, update: { ...config, gasHighSamples: 0, lastError: null,
            ...(old && (old.host !== config.host || old.port !== config.port) ? { lastReadingAt: null, lastTelemetryAt: null,
              odometryStreamId: old.odometryEnabled ? `http_${randomUUID().replaceAll('-', '')}` : null, odometryLastError: null } : {}),
          } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new RobotHttpError(409, 'IP/cổng này đã được gắn cho một mã robot khác.');
        throw error;
      }
      this.halt(config.deviceId);
      if (source.enabled) this.launch(source);
      this.emitStatus(source);
      return this.source(source);
    });
  }

  async setEnabled(deviceId: string, enabled: boolean) {
    return this.queue(async () => {
      if (this.closed) throw new RobotHttpError(503, 'Bộ thu robot đang dừng.');
      const old = await this.prisma.robotHttpSource.findUnique({ where: { deviceId } });
      if (!old) throw new RobotHttpError(404, 'Chưa có cấu hình kết nối robot này.');
      const source = await this.prisma.robotHttpSource.update({ where: { deviceId }, data: { enabled, gasHighSamples: 0 } });
      this.halt(deviceId);
      if (enabled) this.launch(source);
      this.emitStatus(source);
      return this.source(source);
    });
  }

  async setOdometryEnabled(deviceId: string, enabled: boolean) {
    return this.queue(async () => {
      if (this.closed) throw new RobotHttpError(503, 'Bộ thu robot đang dừng.');
      const old = await this.prisma.robotHttpSource.findUnique({ where: { deviceId } });
      if (!old) throw new RobotHttpError(404, 'Cần cấu hình IP robot thật trước.');
      if (enabled) {
        if (deviceId.startsWith('SIM_')) throw new RobotHttpError(409, 'Chọn mã robot thật, không dùng mã SIM_ cho encoder HTTP thật.');
        const device = await this.prisma.robotDevice.findUnique({ where: { deviceId } });
        if (!device || !robotConfigSchema.safeParse(JSON.parse(device.config)).success) {
          throw new RobotHttpError(409, 'Cần lưu kích thước, ticks/vòng và dấu encoder đã kiểm tra cho robot thật trước. Không dùng thông số mô phỏng.');
        }
      }
      const source = await this.prisma.robotHttpSource.update({ where: { deviceId }, data: {
        odometryEnabled: enabled, odometryLastError: null,
        odometryStreamId: enabled ? old.odometryStreamId ?? `http_${randomUUID().replaceAll('-', '')}` : null,
      } });
      this.emitStatus(source);
      this.io.to('authenticated').emit('odometry:session', { deviceId });
      return this.source(source);
    });
  }

  async setGasThreshold(deviceId: string, threshold: number) {
    const gasThreshold = gasThresholdSchema.parse(threshold);
    return this.queue(async () => {
      if (this.closed) throw new RobotHttpError(503, 'Bộ thu robot đang dừng.');
      const current = await this.prisma.robotHttpSource.findUnique({ where: { deviceId } });
      if (!current) throw new RobotHttpError(404, 'Chưa lưu nguồn dữ liệu cho robot này.');
      if (gasThreshold === current.gasThreshold) return this.source(current);
      if (current.gasActive) throw new RobotHttpError(409, 'Không đổi ngưỡng khi MQ-2 đang cảnh báo.');
      // Only update the server threshold. The collector reads it on its next
      // sample; do not restart polling, clear an alarm, or write to the ESP32.
      const updated = await this.prisma.robotHttpSource.update({ where: { deviceId }, data: { gasThreshold, gasHighSamples: 0 } });
      this.emitStatus(updated);
      return this.source(updated);
    });
  }

  private halt(deviceId: string) {
    const worker = this.workers.get(deviceId);
    if (!worker) return;
    this.workers.delete(deviceId);
    clearTimeout(worker.timer);
    worker.controller.abort();
  }

  private launch(config: RobotHttpSource) {
    if (this.closed) return;
    this.halt(config.deviceId);
    const worker: Worker = { config, controller: new AbortController() };
    this.workers.set(config.deviceId, worker);
    const run = () => {
      if (!this.current(worker)) return;
      const started = Date.now();
      worker.pending = this.collect(worker).finally(() => {
        if (this.current(worker)) worker.timer = setTimeout(run, Math.max(0, config.intervalMs - (Date.now() - started)));
      });
    };
    worker.timer = setTimeout(run, 0);
  }
  private current(worker: Worker) { return !this.closed && this.workers.get(worker.config.deviceId) === worker; }
  private emitStatus(source: RobotHttpSource) { this.io.to('authenticated').emit('robot:http-status', this.source(source)); }

  private async collect(worker: Worker) {
    try {
      if (this.transport === 'http' && worker.config.host.startsWith('mqtt:')) throw new Error('Nguồn này dành cho MQTT; cấu hình IP robot nếu quay về HTTP.');
      const raw = await this.reader(worker.config.host, worker.config.port, worker.controller.signal, worker.config.deviceId);
      const input = robotSensorsSchema.parse(raw);
      if (!this.current(worker)) return;
      await this.queue(async () => {
        if (!this.current(worker)) return;
        const now = new Date();
        const result = await this.prisma.$transaction(async tx => {
          const source = await tx.robotHttpSource.findUniqueOrThrow({ where: { deviceId: worker.config.deviceId } });
          const previous = await tx.robotSensorSnapshot.findFirst({ where: { deviceId: source.deviceId }, orderBy: { id: 'desc' } });
          const gap = previous && now.getTime() - previous.receivedAt.getTime() > Math.max(3000, source.intervalMs * 4);
          // Treat uptime wrap conservatively as reboot too. Raw counts remain unchanged.
          const reboot = previous && (input.uptime_ms < previous.uptimeMs ||
            (previous.bootId !== null && input.boot_id !== null && previous.bootId !== input.boot_id));
          const reset = previous && previous.encoderEpoch !== null && input.encoder_epoch !== null && previous.encoderEpoch !== input.encoder_epoch;
          const changedSource = previous && source.lastReadingAt === null;
          const state = reboot ? 'reboot' : reset ? 'encoder-reset' : !previous || changedSource ? 'baseline' : gap ? 'gap' : 'ok';
          const mq2Raw = input.mq2_sampled ? input.mq2_raw : null;
          const gas = gasState(source.gasActive, state === 'ok' ? source.gasHighSamples : 0, mq2Raw, source.gasThreshold);
          // A firmware-local gas latch must not be hidden by a higher browser
          // threshold. Clearing still requires a valid low reading/hysteresis.
          if (input.mq2_alarm === true) gas.active = true;
          const batteryValid = input.battery_enabled && input.battery_valid;
          const reading = await tx.robotSensorSnapshot.create({ data: {
            deviceId: source.deviceId, receivedAt: now,
            dhtOk: input.dht_ok, temperature: input.dht_ok ? input.temperature_c : null, humidity: input.dht_ok ? input.humidity_pct : null,
            mq2Sampled: input.mq2_sampled, mq2Raw,
            mq2AdcVoltage: input.mq2_sampled ? input.mq2_adc_voltage : null, mq2AoVoltage: input.mq2_sampled ? input.mq2_ao_voltage : null,
            gasActive: gas.active, gasHighSamples: gas.high, gasThreshold: source.gasThreshold,
            batteryEnabled: input.battery_enabled, batteryValid,
            batteryVoltage: batteryValid ? input.battery_voltage : null, batteryPercent: batteryValid ? input.battery_percent : null,
            encoderLeft: input.enc_left, encoderRight: input.enc_right,
            deltaLeft: state === 'ok' ? input.enc_left - previous!.encoderLeft : 0,
            deltaRight: state === 'ok' ? input.enc_right - previous!.encoderRight : 0,
            sampleState: state, direction: input.direction, pwm: input.speed, wifiRssi: input.wifi_rssi_dbm, uptimeMs: input.uptime_ms,
            bootId: input.boot_id, encoderEpoch: input.encoder_epoch, controlProtocol: input.control_protocol, controlSeq: input.web_control_seq,
            pwmLeft: input.pwm_left, pwmRight: input.pwm_right, balanceTrim: input.balance_trim, balanceEnabled: input.balance_enabled,
          } });
          // Feed valid DHT readings into the existing environmental Dashboard at <=0.5 Hz.
          // Never invent zero values on DHT failure; detailed robot status carries null instead.
          const publishDht = input.dht_ok && (!source.lastTelemetryAt || now.getTime() - source.lastTelemetryAt.getTime() >= 2000);
          const telemetry = publishDht ? await tx.sensorReading.create({ data: {
            deviceId: source.deviceId, temperature: input.temperature_c!, humidity: input.humidity_pct!, timestamp: now, receivedAt: now, source: 'device',
          } }) : null;
          const updated = await tx.robotHttpSource.update({ where: { deviceId: source.deviceId }, data: {
            lastReadingAt: now, lastError: null, gasActive: gas.active, gasHighSamples: gas.high,
            ...(telemetry ? { lastTelemetryAt: now } : {}),
          } });
          return { reading, updated, telemetry };
        }, { timeout: 10_000 });
        this.io.to('authenticated').emit('robot:sensors', this.presentSnapshot(result.reading));
        let statusSource = result.updated;
        if (statusSource.odometryEnabled && statusSource.odometryStreamId) {
          try {
            const tracked = await this.odometry.ingestHttpSnapshot(result.reading, statusSource);
            if (!tracked.duplicate) this.io.to('authenticated').emit('odometry:new', tracked.data);
            if (statusSource.odometryLastError) statusSource = await this.prisma.robotHttpSource.update({ where: { deviceId: statusSource.deviceId }, data: { odometryLastError: null } });
          } catch (error) {
            // Tracking failures must not pretend that sensors went offline or disable motor safety checks.
            const message = error instanceof Error ? error.message.slice(0, 300) : 'Không tính được odometry HTTP.';
            statusSource = await this.prisma.robotHttpSource.update({ where: { deviceId: statusSource.deviceId }, data: { odometryLastError: message } });
          }
        }
        this.emitStatus(statusSource);
        if (result.telemetry) this.io.to('authenticated').emit('telemetry:new', {
          ...result.telemetry, timestamp: result.telemetry.timestamp.toISOString(), receivedAt: result.telemetry.receivedAt.toISOString(),
        });
      });
    } catch (error) {
      if (!this.current(worker)) return;
      const message = error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientUnknownRequestError ? 'Không lưu được dữ liệu robot vào SQLite; kiểm tra Backend.'
        : error instanceof Error && error.name === 'ZodError' ? 'JSON /sensors sai kiểu hoặc thiếu trường cảm biến; kiểm tra firmware.'
        : error instanceof Error ? error.message.slice(0, 400) : 'Không đọc được robot.';
      try {
        await this.queue(async () => {
          if (!this.current(worker)) return;
          const source = await this.prisma.robotHttpSource.update({ where: { deviceId: worker.config.deviceId }, data: { lastError: message, gasHighSamples: 0 } });
          this.emitStatus(source);
        });
      } catch (dbError) { console.error('Không lưu được trạng thái kết nối robot:', dbError); }
    }
  }

  async list() {
    return (await this.prisma.robotHttpSource.findMany({ orderBy: { deviceId: 'asc' } })).map(row => this.source(row));
  }
  async resetBaseline(deviceId: string) {
    await this.queue(async () => {
      const source = await this.prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId } });
      this.halt(deviceId);
      const updated = await this.prisma.robotHttpSource.update({ where: { deviceId }, data: { lastReadingAt: null } });
      if (updated.enabled) this.launch(updated);
      this.emitStatus(updated);
    });
  }
  async latest(deviceId: string) {
    const row = await this.prisma.robotSensorSnapshot.findFirst({ where: { deviceId }, orderBy: { id: 'desc' } });
    return row ? this.presentSnapshot(row) : null;
  }
  async history(deviceId: string, before: number | undefined, limit: number) {
    const rows = await this.prisma.robotSensorSnapshot.findMany({ where: { deviceId, ...(before ? { id: { lt: before } } : {}) }, orderBy: { id: 'desc' }, take: limit + 1 });
    const page = rows.slice(0, limit);
    return { data: [...page].reverse().map(row => this.presentSnapshot(row)), nextBefore: rows.length > limit ? page.at(-1)!.id : null };
  }
  async close() {
    this.closed = true;
    const pending = [...this.workers.values()].map(worker => worker.pending);
    for (const id of this.workers.keys()) this.halt(id);
    await Promise.allSettled(pending);
    await this.tail;
  }
}
