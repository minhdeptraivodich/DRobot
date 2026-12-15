import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import type { Server } from 'socket.io';
import { testDatabase } from './test-database.js';
import { OdometryService } from './odometry-service.js';
import { RobotHttpService } from './robot-http-service.js';
import type { RobotConfig } from './odometry.js';

const config: RobotConfig = { wheelRadiusLeft: 0.0325, wheelRadiusRight: 0.0325, wheelBase: 0.12,
  ticksPerWheelRevolution: 1000, encoderSignLeft: -1, encoderSignRight: 1, maxWheelSpeed: 2, maxGapMs: 1000, disconnectMs: 3000 };
const packet = () => ({ dht_ok: true, temperature_c: 25, humidity_pct: 50, mq2_sampled: true, mq2_raw: 200,
  battery_enabled: false, battery_valid: false, enc_left: -100, enc_right: 100, direction: 'S', speed: 0,
  uptime_ms: 1000, boot_id: 'http_boot', encoder_epoch: 0, control_protocol: 1, web_control_seq: 0 });
async function waitFor<T>(check: () => Promise<T | null | false | undefined>, timeout = 5000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('Timed out waiting for mock HTTP odometry');
}

test('real HTTP encoder tracking is opt-in, calibrated, persisted, reset-safe and exclusive of external streams', { timeout: 20000 }, async t => {
  const { prisma, directory } = await testDatabase();
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const io = { to(room: string) { assert.equal(room, 'authenticated'); return { emit(event: string, data: Record<string, unknown>) { events.push({ event, data }); } }; } } as unknown as Server;
  const odometry = new OdometryService(prisma);
  await odometry.configure('SIM_OLD', config);
  const oldSim = await odometry.ingest({ device_id: 'SIM_OLD', session_id: 'old_sim_boot', sequence: 0, source: 'simulator',
    timestamp: new Date().toISOString(), encoder_left: 0, encoder_right: 0 });
  let raw = packet();
  const reader = async () => { raw.uptime_ms += 200; raw.enc_left -= 5; raw.enc_right += 5; return { ...raw }; };
  const collector = new RobotHttpService(prisma, io, reader, odometry);
  let restarted: RobotHttpService | undefined;
  t.after(async () => { await collector.close(); await restarted?.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const source = { deviceId: 'ROBOT_REAL', host: '10.0.0.50', port: 80, intervalMs: 200, gasThreshold: 1600, enabled: true };
  await collector.configure(source);
  await waitFor(() => collector.latest(source.deviceId));
  assert.equal(await prisma.encoderSample.count(), 1, 'Reading sensors alone does not silently create odometry');
  await assert.rejects(() => collector.setOdometryEnabled(source.deviceId, true), /ticks\/vòng/);
  await odometry.configure(source.deviceId, config);
  const enabled = await collector.setOdometryEnabled(source.deviceId, true);
  assert.ok(enabled.odometryStreamId?.startsWith('http_'));
  const moving = await waitFor(async () => { const row = await odometry.latest(source.deviceId); return row?.pose?.integrated && row.pose.x > 0 ? row : null; });
  assert.equal(moving.source, 'device'); assert.equal(moving.streamSessionId, enabled.odometryStreamId);
  assert.equal(moving.pose!.y, 0); assert.equal(moving.pose!.theta, 0);
  assert.equal(moving.pose!.deltaLeft, 5); assert.equal(moving.pose!.deltaRight, 5);
  const snapshot = await prisma.robotSensorSnapshot.findUniqueOrThrow({ where: { id: moving.sequence } });
  assert.equal(moving.encoderLeft, snapshot.encoderLeft); assert.equal(moving.timestamp, snapshot.receivedAt.toISOString());
  for (const event of events.filter(e => e.event === 'odometry:new')) assert.ok(await prisma.encoderSample.findUnique({ where: { id: Number(event.data.id) } }), 'Only committed poses are published');
  await assert.rejects(() => odometry.ingest({ device_id: source.deviceId, session_id: 'external_must_not_mix', sequence: 0,
    timestamp: new Date().toISOString(), encoder_left: 0, encoder_right: 0, source: 'simulator' }), /không trộn/);
  assert.equal(await prisma.encoderStream.count({ where: { externalId: 'external_must_not_mix' } }), 0);

  raw = { ...raw, enc_left: 0, enc_right: 0, encoder_epoch: 1 };
  const resetSnapshot = await waitFor(() => prisma.robotSensorSnapshot.findFirst({ where: { deviceId: source.deviceId, sampleState: 'encoder-reset' } }));
  const reset = await waitFor(() => prisma.encoderSample.findFirst({ where: { deviceId: source.deviceId, sequence: resetSnapshot.id }, include: { pose: true } }));
  const beforeReset = await prisma.encoderSample.findFirstOrThrow({ where: { sessionId: reset.sessionId, id: { lt: reset.id } }, orderBy: { id: 'desc' }, include: { pose: true } });
  assert.equal(reset.sessionId, moving.sessionId); assert.equal(reset.pose!.x, beforeReset.pose!.x);
  assert.equal(reset.pose!.distance, beforeReset.pose!.distance); assert.equal(reset.pose!.integrated, false); assert.equal(reset.pose!.breakBefore, true);

  raw = { ...raw, enc_left: 0, enc_right: 0, uptime_ms: 0, boot_id: 'http_reboot' };
  const rebootSnapshot = await waitFor(() => prisma.robotSensorSnapshot.findFirst({ where: { deviceId: source.deviceId, sampleState: 'reboot' } }));
  const reboot = await waitFor(() => prisma.encoderSample.findFirst({ where: { deviceId: source.deviceId, sequence: rebootSnapshot.id }, include: { pose: true } }));
  assert.equal(reboot.sessionId, moving.sessionId); assert.equal(reboot.pose!.integrated, false);

  await collector.close();
  restarted = new RobotHttpService(prisma, io, reader, new OdometryService(prisma)); await restarted.start();
  const resumed = await waitFor(async () => { const row = await odometry.latest(source.deviceId); return row && row.id > reboot.id && row.pose?.integrated ? row : null; });
  assert.equal(resumed.streamSessionId, enabled.odometryStreamId); assert.equal(resumed.sessionId, moving.sessionId);
  await restarted.setOdometryEnabled(source.deviceId, false);
  const savedCount = await prisma.encoderSample.count(), sensorCount = await prisma.robotSensorSnapshot.count();
  await waitFor(async () => (await prisma.robotSensorSnapshot.count()) > sensorCount);
  assert.equal(await prisma.encoderSample.count(), savedCount, 'Turning off tracking leaves sensor collection on');
  assert.ok(await prisma.encoderSample.findUnique({ where: { id: oldSim.data.id } }), 'All simulator history remains separate and unchanged');
  assert.equal((await odometry.latest('SIM_OLD'))!.source, 'simulator');
  const secondBinding = await restarted.setOdometryEnabled(source.deviceId, true);
  assert.notEqual(secondBinding.odometryStreamId, enabled.odometryStreamId);
  const secondTrack = await waitFor(async () => { const row = await odometry.latest(source.deviceId); return row?.streamSessionId === secondBinding.odometryStreamId ? row : null; });
  assert.notEqual(secondTrack.sessionId, moving.sessionId);
  const changed = await restarted.configure({ ...source, host: '10.0.0.51' });
  assert.notEqual(changed.odometryStreamId, secondBinding.odometryStreamId, 'Changing physical source starts a new stream, not a connecting line');
  assert.ok(await prisma.robotSession.findUnique({ where: { id: moving.sessionId } }));
});

test('HTTP tracking errors are distinct from sensor connection errors and do not fake a pose', async t => {
  const { prisma, directory } = await testDatabase();
  const io = { to() { return { emit() {} }; } } as unknown as Server;
  const odometry = new OdometryService(prisma);
  await odometry.configure('ROBOT_FAIL', config);
  odometry.ingestHttpSnapshot = async () => { throw new Error('Mock odometry write failed'); };
  const collector = new RobotHttpService(prisma, io, async () => packet(), odometry);
  t.after(async () => { await collector.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await collector.configure({ deviceId: 'ROBOT_FAIL', host: '10.0.0.50', port: 80, intervalMs: 200, gasThreshold: 1600, enabled: true });
  await collector.setOdometryEnabled('ROBOT_FAIL', true);
  const source = await waitFor(async () => (await collector.list()).find(s => s.odometryLastError));
  assert.equal(source.lastError, null); assert.equal(source.online, true); assert.match(source.odometryLastError!, /Mock odometry/);
  assert.ok(await collector.latest('ROBOT_FAIL')); assert.equal(await odometry.latest('ROBOT_FAIL'), null);
});

test('a missed reset/reboot snapshot is detected against the last saved odometry packet after recovery', async t => {
  const { prisma, directory } = await testDatabase();
  t.after(async () => { await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const odometry = new OdometryService(prisma), deviceId = 'ROBOT_RECOVER';
  await odometry.configure(deviceId, config);
  const source = await prisma.robotHttpSource.create({ data: { deviceId, host: '10.0.0.50', enabled: true,
    odometryEnabled: true, odometryStreamId: 'http_recovery' } });
  const start = Date.now(); let sequence = 0;
  const snapshot = (count: number, epoch = 0, boot = 'boot_1', state = 'ok') => prisma.robotSensorSnapshot.create({ data: {
    deviceId, receivedAt: new Date(start + sequence++ * 100), dhtOk: false, mq2Sampled: true, mq2Raw: 200,
    gasThreshold: 1600, gasActive: false, gasHighSamples: 0, batteryEnabled: false, batteryValid: false,
    encoderLeft: -count, encoderRight: count, deltaLeft: 0, deltaRight: 0, sampleState: state, direction: 'S', pwm: 0,
    uptimeMs: sequence * 100, bootId: boot, encoderEpoch: epoch, controlProtocol: 1, controlSeq: 0,
  } });
  await odometry.ingestHttpSnapshot(await snapshot(1000), source);
  const moving = await odometry.ingestHttpSnapshot(await snapshot(1005), source);
  await snapshot(0, 1, 'boot_1', 'encoder-reset'); // Raw frame persisted; pretend process died before odometry commit.
  const recovered = await new OdometryService(prisma).ingestHttpSnapshot(await snapshot(5, 1), source);
  assert.equal(recovered.data.pose!.x, moving.data.pose!.x); assert.equal(recovered.data.pose!.integrated, false);
  const next = await odometry.ingestHttpSnapshot(await snapshot(10, 1), source);
  assert.equal(next.data.pose!.deltaLeft, 5); assert.equal(next.data.pose!.deltaRight, 5);
  await snapshot(0, 1, 'boot_2', 'reboot'); // Same epoch after restart, but a new boot identity.
  const rebooted = await odometry.ingestHttpSnapshot(await snapshot(5, 1, 'boot_2'), source);
  assert.equal(rebooted.data.pose!.x, next.data.pose!.x); assert.equal(rebooted.data.pose!.integrated, false);
  assert.equal(rebooted.data.sessionId, moving.data.sessionId);
});
