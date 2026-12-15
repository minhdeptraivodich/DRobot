import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { OdometryError, OdometryService } from './odometry-service.js';
import type { RobotConfig } from './odometry.js';
import { testDatabase } from './test-database.js';

const config: RobotConfig = { wheelRadiusLeft: 0.05, wheelRadiusRight: 0.05, wheelBase: 0.3, ticksPerWheelRevolution: 1000,
  encoderSignLeft: 1, encoderSignRight: 1, maxWheelSpeed: 2, maxGapMs: 2000, disconnectMs: 3000 };
test('transactional stream/session processing, persistence, concurrency and reload', async t => {
  const { prisma, directory } = await testDatabase();
  t.after(async () => { await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const service = new OdometryService(prisma);
  const time = Date.parse('2026-01-01T00:00:00Z');
  const body = (sequence: number, overrides = {}) => ({ device_id: 'SIM_TEST', session_id: 'boot1', sequence,
    timestamp: new Date(time + sequence * 100).toISOString(), encoder_left: sequence * 10, encoder_right: sequence * 10, source: 'simulator', ...overrides });
  const send = (sequence: number, overrides = {}) => service.ingest(body(sequence, overrides), new Date(time + sequence * 100));
  await assert.rejects(() => send(0), (e: unknown) => e instanceof OdometryError && e.status === 409);
  await service.configure('SIM_TEST', config);
  const first = await send(0); assert.equal(first.data.pose?.integrated, false);
  const batch = await Promise.all([send(1), send(2), send(3)]);
  assert.ok(batch[2]!.data.pose!.x > batch[1]!.data.pose!.x);
  const duplicate = await send(2); assert.equal(duplicate.duplicate, true);
  assert.equal(await prisma.encoderSample.count(), 4);
  await assert.rejects(() => send(2, { encoder_left: 500 }), /nội dung khác/);
  await assert.rejects(() => send(2, { sequence: 1.5 }));
  await assert.rejects(() => send(2, { sequence: 2, timestamp: new Date(time + 400).toISOString() }), /nội dung khác/);
  await assert.rejects(() => send(2, { sequence: 0, session_id: 'oldBoot', timestamp: new Date(time).toISOString() }), /đến muộn/);
  const late = body(4, { sequence: 2, timestamp: new Date(time + 250).toISOString() });
  // A missing sequence arriving after a later sequence must be rejected, not integrated.
  await send(5);
  await assert.rejects(() => service.ingest({ ...late, sequence: 4 }, new Date(time + 600)), /sai thứ tự/);
  await assert.rejects(() => send(6, { timestamp: new Date(time + 500).toISOString() }), /sai thứ tự/);
  const stored = await service.latest('SIM_TEST');
  const reopened = new OdometryService(prisma);
  assert.deepEqual(await reopened.latest('SIM_TEST'), stored);
  const page1 = await reopened.history(first.data.sessionId, 0, 2);
  assert.equal(page1.data.length, 2); assert.ok(page1.nextCursor);
  await send(6);
  const page2 = await reopened.history(first.data.sessionId, page1.nextCursor!, 100, page1.snapshotEnd);
  assert.equal(page1.data.length + page2.data.length, 5);
  assert.equal((await reopened.history(first.data.sessionId, 0, 100)).data.length, 6);
  const reboot = await send(10, { session_id: 'boot2', sequence: 0, encoder_left: 0, encoder_right: 0 });
  assert.notEqual(reboot.data.sessionId, first.data.sessionId); assert.equal(reboot.data.pose?.x, 0);
  await assert.rejects(() => send(11), /stream cũ/);
  const reset = await reopened.newSession('SIM_TEST', 'reset-origin');
  assert.equal(await reopened.latest('SIM_TEST'), null);
  const resetFirst = await send(12, { session_id: 'boot2', sequence: 1, encoder_left: 200, encoder_right: 200 });
  assert.equal(resetFirst.data.sessionId, reset.id); assert.equal(resetFirst.data.pose?.integrated, false);
  assert.equal(resetFirst.data.pose?.x, 0);
  const oldCount = await prisma.encoderSample.count();
  await reopened.configure('SIM_TEST', { ...config, wheelBase: 0.5 });
  assert.equal((await prisma.robotSession.findUniqueOrThrow({ where: { id: first.data.sessionId } })).config, JSON.stringify(config));
  assert.equal(await prisma.encoderSample.count(), oldCount);
  await assert.rejects(() => send(15, { timestamp: '2027-01-01T00:00:00Z' }), /tương lai/);
});

test('tracking started before first packet retains its requested session and simulation label', async t => {
  const { prisma, directory } = await testDatabase();
  t.after(async () => { await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const service = new OdometryService(prisma);
  await service.configure('SIM_WAITING', config);
  const session = await service.newSession('SIM_WAITING', 'new-session');
  const result = await service.ingest({ device_id: 'SIM_WAITING', session_id: 'first_boot', sequence: 0,
    timestamp: new Date().toISOString(), encoder_left: 500, encoder_right: 500, source: 'simulator' });
  assert.equal(result.data.sessionId, session.id);
  assert.equal(result.data.pose?.integrated, false);
  assert.equal(result.data.pose?.x, 0);
  const saved = await prisma.robotSession.findUniqueOrThrow({ where: { id: session.id } });
  assert.equal(saved.source, 'simulator'); assert.equal(saved.reason, 'new-session'); assert.equal(saved.endedAt, null);
  assert.equal(await prisma.robotSession.count(), 1);
});
