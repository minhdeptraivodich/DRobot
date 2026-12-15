import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import type { Server } from 'socket.io';
import { robotSensorsSchema } from './robot-http.js';
import { assertProtocolEncoderMode, referenceCalibration } from './robot-reference.js';
import { OdometryService } from './odometry-service.js';
import { RobotHttpService } from './robot-http-service.js';
import { RobotControlService, type WireCommand } from './robot-control.js';
import { testDatabase } from './test-database.js';

const io = { to() { return { emit() {} }; } } as unknown as Server;
const calibration = { ...referenceCalibration('thucte-http-x2'), encoderMode: 'thucte-http-x2' as const,
  maxWheelSpeed: 1, maxGapMs: 2000, disconnectMs: 3000 };
const packet = () => ({
  dht_ok: true, temperature_c: 26.2, humidity_pct: 60.1,
  mq2_sampled: true, mq2_raw: 1700, mq2_adc_voltage: 1.2, mq2_ao_voltage: null, mq2_alarm: false,
  battery_enabled: false, battery_valid: false, battery_voltage: null, battery_percent: null,
  enc_left: -100, enc_right: -100, pwm_left: 0, pwm_right: 0,
  balance_trim: null, balance_enabled: false, direction: 'S', speed: 0, wifi_rssi_dbm: -60,
  uptime_ms: 1000, boot_id: 'thucte_fixture', encoder_epoch: 0, control_protocol: 3, web_control_seq: 0,
  firmware_id: 'thucte-web-v1', encoder_mode: 'change-a-x2', ticks_per_revolution: 468.6,
});
async function until<T>(check: () => Promise<T | null | undefined | false>) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 15)); }
  throw new Error('Timed out waiting for fixture');
}
test('thucte HTTP sensor contract supports protocol 3/4, null AO, disabled ADC and DHT failure', () => {
  assert.equal(robotSensorsSchema.parse(packet()).control_protocol, 3);
  assert.equal(robotSensorsSchema.parse({ ...packet(), control_protocol: 4 }).control_protocol, 4);
  const unavailable = robotSensorsSchema.parse({ ...packet(), mq2_sampled: false, mq2_raw: 0,
    mq2_adc_voltage: null, dht_ok: false, temperature_c: null, humidity_pct: null });
  assert.equal(unavailable.mq2_sampled, false); assert.equal(unavailable.temperature_c, null);
  assert.equal(robotSensorsSchema.parse({ ...packet(), control_protocol: 5 }).control_protocol, 5);
  assert.equal(robotSensorsSchema.safeParse({ ...packet(), control_protocol: 6 }).success, false);
});
test('protocol and encoder mode must be explicitly compatible; old x1 calibration is never converted silently', () => {
  assert.throws(() => assertProtocolEncoderMode(3), /x2/);
  assert.throws(() => assertProtocolEncoderMode(4, 'web-http-x1'), /x2/);
  assert.throws(() => assertProtocolEncoderMode(2, 'thucte-http-x2'), /x1/);
  assert.doesNotThrow(() => assertProtocolEncoderMode(3, 'thucte-http-x2'));
  assert.doesNotThrow(() => assertProtocolEncoderMode(4, 'thucte-http-x2'));
  assert.throws(() => assertProtocolEncoderMode(5, 'web-http-x1'), /x2/);
  assert.doesNotThrow(() => assertProtocolEncoderMode(5, 'thucte-http-x2'));
  assert.doesNotThrow(() => assertProtocolEncoderMode(2));
});
test('HTTP x2 odometry refuses the old configuration, resumes only after explicit calibration and keeps history', async t => {
  const { prisma, directory } = await testDatabase();
  t.after(async () => { await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const odometry = new OdometryService(prisma), deviceId = 'THUCTE_ODOMETRY';
  const old = { ...referenceCalibration('web-http-x1'), maxWheelSpeed: 1, maxGapMs: 2000, disconnectMs: 3000 };
  await odometry.configure(deviceId, old);
  const source = await prisma.robotHttpSource.create({ data: { deviceId, host: '10.0.0.55', enabled: true,
    odometryEnabled: true, odometryStreamId: 'http_thucte_test' } });
  let index = 0;
  const start = Date.now();
  const snapshot = (count: number, protocol = 3) => prisma.robotSensorSnapshot.create({ data: {
    deviceId, receivedAt: new Date(start + index++ * 200), dhtOk: true, temperature: 26.2, humidity: 60.1,
    mq2Sampled: true, mq2Raw: 200, gasThreshold: 1600, gasActive: false, gasHighSamples: 0,
    batteryEnabled: false, batteryValid: false, encoderLeft: -count, encoderRight: -count,
    deltaLeft: 0, deltaRight: 0, sampleState: 'ok', bootId: 'thucte_fixture', encoderEpoch: 0,
    uptimeMs: index * 200, controlProtocol: protocol, controlSeq: 0,
  } });
  const first = await snapshot(100);
  await assert.rejects(() => odometry.ingestHttpSnapshot(first, source), /x2/);
  assert.equal(await prisma.encoderSample.count(), 0);
  assert.equal(JSON.parse((await prisma.robotDevice.findUniqueOrThrow({ where: { deviceId } })).config).ticksPerWheelRevolution, old.ticksPerWheelRevolution);
  await odometry.configure(deviceId, calibration);
  await odometry.ingestHttpSnapshot(first, source);
  const moving = await odometry.ingestHttpSnapshot(await snapshot(105), source);
  assert.ok(Math.abs(moving.data.pose!.x - 2 * Math.PI * 0.0325 * 5 / 468.6) < 1e-10);
  assert.equal(moving.data.pose!.deltaRight, 5);
  const count = await prisma.encoderSample.count();
  await assert.rejects(async () => odometry.ingestHttpSnapshot(await snapshot(110, 2), source), /x1/);
  assert.equal(await prisma.encoderSample.count(), count);
  assert.ok(await prisma.encoderSample.findUnique({ where: { id: moving.data.id } }));
});
test('TCP-owner protocol 4 cannot arm web motion; protocol 3 velocity uses calibrated x2 counts', async t => {
  const { prisma, directory } = await testDatabase();
  const deviceId = 'THUCTE_CONTROL', writes: WireCommand[] = [];
  const control = new RobotControlService(prisma, io, { async resetBaseline() {} },
    async (_target, cmd) => { writes.push(cmd); return {}; }, 'test-control-key-not-for-a-real-robot');
  t.after(async () => { await control.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await prisma.robotHttpSource.create({ data: { deviceId, host: '10.0.0.55', intervalMs: 200, enabled: true, lastReadingAt: new Date() } });
  await prisma.robotDevice.create({ data: { deviceId, config: JSON.stringify(calibration) } });
  await prisma.robotSensorSnapshot.create({ data: {
    deviceId, dhtOk: false, mq2Sampled: true, gasThreshold: 1600, gasActive: false, gasHighSamples: 0,
    batteryEnabled: false, batteryValid: false, encoderLeft: 0, encoderRight: 0, deltaLeft: 0, deltaRight: 0,
    sampleState: 'ok', uptimeMs: 1000, bootId: 'thucte_fixture', encoderEpoch: 0,
    controlProtocol: 4, controlSeq: 0, direction: 'S', pwm: 0,
  } });
  await assert.rejects(() => control.arm('owner', deviceId), /GUI TCP/);
  assert.equal(writes.length, 0);
  await prisma.robotSensorSnapshot.updateMany({ data: { controlProtocol: 3 } });
  const lease = await control.arm('owner', deviceId);
  await control.velocity('owner', deviceId, lease.leaseId, 1, 0.1, 0, calibration);
  await until(async () => writes.find(w => w.velocity));
  const velocity = writes.find(w => w.velocity)!.velocity!;
  assert.ok(Math.abs(velocity.ticks - 468.6) < 1e-10); assert.equal(velocity.signLeft, -1); assert.equal(velocity.signRight, -1);
  assert.ok(Math.abs(velocity.left - 0.1 / 0.0325) < 1e-10);
});
test('firmware-local gas latch remains visible even if server threshold is higher or a sample becomes missing', async t => {
  const { prisma, directory } = await testDatabase();
  let current = { ...packet(), mq2_alarm: true };
  const service = new RobotHttpService(prisma, io, async () => ({ ...current }));
  t.after(async () => { await service.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await service.configure({ deviceId: 'THUCTE_GAS', host: '10.0.0.55', port: 80, intervalMs: 200, gasThreshold: 2000, enabled: true });
  const high = await until(async () => { const row = await service.latest('THUCTE_GAS'); return row?.gasActive ? row : null; });
  assert.equal(high.controlProtocol, 3); assert.equal(high.mq2AoVoltage, null);
  current = { ...current, mq2_sampled: false, mq2_alarm: false };
  const missing = await until(async () => { const row = await service.latest('THUCTE_GAS'); return row && row.id > high.id ? row : null; });
  assert.equal(missing.gasActive, true); assert.equal(missing.mq2Raw, null);
});
