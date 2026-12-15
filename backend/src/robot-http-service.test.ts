import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import type { Server } from 'socket.io';
import { testDatabase } from './test-database.js';
import { RobotHttpService } from './robot-http-service.js';

const fixture = () => ({ dht_ok: true, temperature_c: 22.8 as number | null, humidity_pct: 43.7 as number | null,
  mq2_sampled: true, mq2_raw: 1700, mq2_adc_voltage: 1.4, mq2_ao_voltage: 1.4,
  battery_enabled: false, battery_valid: false, battery_voltage: null, battery_percent: null,
  enc_left: 100, enc_right: 200, direction: 'S', speed: 0, wifi_rssi_dbm: -59, uptime_ms: 1000,
  boot_id: 'boot_fixture', encoder_epoch: 0, control_protocol: 1 as const, web_control_seq: 0,
  pwm_left: 0 as number | undefined, pwm_right: 0 as number | undefined,
  balance_trim: 0 as number | undefined, balance_enabled: true as boolean | undefined });
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeout = 6000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn(); if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for HTTP collector test.');
}
function eventSink() {
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const io = { to(room: string) { assert.equal(room, 'authenticated'); return { emit(event: string, data: Record<string, unknown>) { events.push({ event, data }); } }; } } as unknown as Server;
  return { io, events };
}
test('HTTP snapshots persist all fields, normalize unavailable sensors, recover/reboot and restore enabled collection', { timeout: 25_000 }, async t => {
  const { prisma, directory } = await testDatabase();
  const sink = eventSink();
  let packet = { ...fixture(), direction: 'B', speed: 80, pwm_left: -74, pwm_right: -86, balance_trim: 5.72 } as ReturnType<typeof fixture>, failure = false;
  const reader = async () => {
    if (failure) throw new Error('test network offline');
    packet.uptime_ms += 200; packet.enc_left += 5; packet.enc_right += 6;
    return { ...packet };
  };
  const service = new RobotHttpService(prisma, sink.io, reader);
  let restored: RobotHttpService | undefined;
  t.after(async () => { await service.close(); await restored?.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await service.configure({ deviceId: 'ROBOT_TEST', host: '10.0.0.50', port: 80, intervalMs: 200, gasThreshold: 1600, enabled: true });
  const high = await waitFor(async () => {
    const source = await prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId: 'ROBOT_TEST' } });
    return source.gasActive ? source : null;
  });
  assert.equal(high.gasHighSamples, 2);
  const first = await prisma.robotSensorSnapshot.findFirstOrThrow({ orderBy: { id: 'asc' } });
  assert.equal(first.encoderLeft, 105); assert.equal(first.sampleState, 'baseline'); assert.equal(first.deltaLeft, 0);
  assert.equal(first.batteryVoltage, null); assert.equal(first.batteryValid, false);
  assert.equal(first.mq2Raw, 1700); assert.equal(first.temperature, 22.8); assert.equal(first.pwm, 80); assert.equal(first.wifiRssi, -59);
  assert.equal(first.pwmLeft, -74); assert.equal(first.pwmRight, -86); assert.equal(first.balanceTrim, 5.72); assert.equal(first.balanceEnabled, true);
  const firstEvent = sink.events.find(e => e.event === 'robot:sensors')!.data;
  assert.equal(firstEvent.pwmLeft, -74); assert.equal(firstEvent.pwmRight, -86); assert.equal(firstEvent.balanceTrim, 5.72);
  const live = await service.latest('ROBOT_TEST'); assert.equal(live?.deltaLeft, 5); assert.equal(live?.deltaRight, 6);
  assert.equal(await prisma.sensorReading.count(), 1, 'DHT writes are throttled independently of encoder snapshots');
  for (const event of sink.events.filter(e => e.event === 'robot:sensors')) assert.ok(await prisma.robotSensorSnapshot.findUnique({ where: { id: Number(event.data.id) } }));
  failure = true;
  await waitFor(async () => (await prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId: 'ROBOT_TEST' } })).lastError);
  assert.equal((await prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId: 'ROBOT_TEST' } })).gasActive, true);
  const oldCount = await prisma.sensorReading.count();
  packet = { ...packet, dht_ok: false, temperature_c: null, humidity_pct: null, mq2_sampled: false,
    pwm_left: undefined, pwm_right: undefined, balance_trim: undefined, balance_enabled: undefined };
  failure = false;
  const unavailable = await waitFor(async () => { const row = await service.latest('ROBOT_TEST'); return row && !row.dhtOk ? row : null; });
  assert.equal(unavailable.temperature, null); assert.equal(unavailable.humidity, null); assert.equal(unavailable.mq2Raw, null); assert.equal(unavailable.gasActive, true);
  assert.equal(unavailable.pwmLeft, null); assert.equal(unavailable.pwmRight, null); assert.equal(unavailable.balanceTrim, null); assert.equal(unavailable.balanceEnabled, null);
  assert.equal((await prisma.robotSensorSnapshot.findUniqueOrThrow({ where: { id: first.id } })).balanceTrim, 5.72, 'Old balance telemetry remains unchanged');
  assert.equal(await prisma.sensorReading.count(), oldCount);
  packet = { ...fixture(), uptime_ms: 0, enc_left: 0, enc_right: 0, mq2_raw: 1000 };
  const reboot = await waitFor(async () => (await prisma.robotSensorSnapshot.findFirst({ where: { sampleState: 'reboot' } })) ?? null);
  assert.equal(reboot.deltaLeft, 0); assert.equal(reboot.deltaRight, 0); assert.equal(reboot.gasActive, false);
  packet.encoder_epoch = 1; packet.enc_left = 0; packet.enc_right = 0;
  await service.resetBaseline('ROBOT_TEST');
  const reset = await waitFor(async () => (await prisma.robotSensorSnapshot.findFirst({ where: { sampleState: 'encoder-reset' } })) ?? null);
  assert.equal(reset.deltaLeft, 0); assert.equal(reset.deltaRight, 0); assert.equal(reset.encoderEpoch, 1);
  const page = await service.history('ROBOT_TEST', undefined, 2); assert.equal(page.data.length, 2); assert.ok(page.nextBefore);
  const older = await service.history('ROBOT_TEST', page.nextBefore!, 2); assert.ok(older.data.every(row => row.id < page.data[0]!.id));
  await assert.rejects(() => service.configure({ deviceId: 'OTHER', host: '10.0.0.50', port: 80, intervalMs: 200, gasThreshold: 1600, enabled: true }), /mã robot khác/);
  await service.setEnabled('ROBOT_TEST', false);
  const stoppedCount = await prisma.robotSensorSnapshot.count();
  await new Promise(resolve => setTimeout(resolve, 250)); assert.equal(await prisma.robotSensorSnapshot.count(), stoppedCount);
  await service.setEnabled('ROBOT_TEST', true);
  await service.close();
  restored = new RobotHttpService(prisma, sink.io, reader); await restored.start();
  await waitFor(async () => (await prisma.robotSensorSnapshot.count()) > stoppedCount);
  assert.equal((await restored.list())[0]!.enabled, true);
  await restored.configure({ deviceId: 'ROBOT_TEST', host: '10.0.0.51', port: 80, intervalMs: 200, gasThreshold: 1600, enabled: true });
  await waitFor(async () => { const row = await restored!.latest('ROBOT_TEST'); return row?.sampleState === 'baseline' && row.id > reboot.id ? row : null; });
});
test('failed persistence rolls back snapshot and emits no robot/sensor data', { timeout: 10_000 }, async t => {
  const { prisma, directory } = await testDatabase();
  const sink = eventSink();
  await prisma.$executeRawUnsafe(`CREATE TRIGGER "test_fail_sensor" BEFORE INSERT ON "SensorReading" BEGIN SELECT RAISE(ABORT, 'test storage failure'); END`);
  const service = new RobotHttpService(prisma, sink.io, async () => fixture());
  t.after(async () => { await service.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await service.configure({ deviceId: 'ROBOT_TEST', host: '10.0.0.50', port: 80, intervalMs: 200, gasThreshold: 1600, enabled: true });
  await waitFor(async () => (await prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId: 'ROBOT_TEST' } })).lastError);
  assert.equal(await prisma.robotSensorSnapshot.count(), 0); assert.equal(await prisma.sensorReading.count(), 0);
  assert.equal(sink.events.filter(e => ['robot:sensors', 'telemetry:new'].includes(e.event)).length, 0);
});
