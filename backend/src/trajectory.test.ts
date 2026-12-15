import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import type { Server } from 'socket.io';
import { cte, metrics, pursue, resample, smooth } from './trajectory-math.js';
import { TrajectoryService } from './trajectory-service.js';
import { RobotControlService, type WireCommand } from './robot-control.js';
import { testDatabase } from './test-database.js';

test('CTE projects onto entire segments including endpoints and degenerate segments; statistics use N', () => {
  const path = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
  assert.equal(cte({ x: 5, y: 3 }, path), 3); // nearest waypoint would incorrectly give sqrt(34)
  assert.equal(cte({ x: 12, y: 5 }, path), 2);
  assert.equal(cte({ x: -3, y: -4 }, path), 5);
  assert.equal(cte({ x: 1, y: 0 }, [{ x: 0, y: 0 }, { x: 0, y: 0 }]), 1);
  assert.deepEqual(metrics([0, 3, 4]), { max: 4, mean: 7 / 3, rmse: Math.sqrt(25 / 3) });
  assert.deepEqual(metrics([]), { max: null, mean: null, rmse: null });
});
test('SG reproduces cubic polynomials including edges and preserves endpoints; arc resampling removes mouse-rate bias', () => {
  const points = Array.from({ length: 30 }, (_, i) => ({ x: i / 10, y: 0.002 * i ** 3 - 0.05 * i ** 2 + i }));
  const output = smooth(points);
  output.forEach((p, i) => { assert.ok(Math.abs(p.y - points[i]!.y) < 1e-8); assert.ok(Math.abs(p.x - points[i]!.x) < 1e-8); });
  assert.deepEqual(output[0], points[0]); assert.deepEqual(output.at(-1), points.at(-1));
  assert.throws(() => smooth(points.slice(0, 10)), /ít nhất/);
  const evenly = resample([{ x: 0, y: 0 }, { x: 0.02, y: 0 }, { x: 0.99, y: 0 }, { x: 1, y: 0 }], 0.1);
  assert.equal(evenly.length, 11); evenly.forEach((p, i) => assert.ok(Math.abs(p.x - i / 10) < 1e-8));
  const noisy = points.map((p, i) => ({ x: p.x, y: Math.sin(i / 5) + (i % 2 ? 0.15 : -0.15) }));
  const filtered = smooth(noisy);
  assert.ok(filtered.slice(7, -7).reduce((sum, p, i) => sum + (p.y - Math.sin((i + 7) / 5)) ** 2, 0) < 0.05);
});
test('Pure Pursuit curvature, straight drive, circle lookahead, and closed-loop finish gating', () => {
  const config = { speed: 0.7, lookahead: 0.1, maxCurvature: 1, tolerance: 0.1 };
  const path = [{ x: 0, y: 0 }, { x: 1, y: 0 }];
  const straight = pursue({ x: 0, y: 0, theta: 0 }, path, 0, config);
  assert.equal(straight.omega, 0); assert.equal(straight.v, 0.7); assert.ok(Math.abs(straight.target.x - 0.1) < 1e-9);
  assert.equal(pursue({ x: 0.95, y: 0, theta: 0 }, path, 0, config).reached, true);
  const loop = [...path, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 0, y: 0 }];
  assert.equal(pursue({ x: 0, y: 0, theta: 0 }, loop, 0, config).reached, false);
  assert.equal(pursue({ x: 0, y: 0, theta: 0 }, loop, 0, config).v, 0.7);
  const turn = pursue({ x: 0, y: -0.02, theta: 0 }, path, 0, config);
  assert.ok(turn.omega > 0); assert.ok(turn.omega / turn.v <= 1);
});
async function until(check: () => Promise<boolean> | boolean) {
  const end = Date.now() + 3500;
  while (Date.now() < end) { if (await check()) return; await new Promise(r => setTimeout(r, 15)); }
  throw new Error('Mock condition timeout');
}
async function fixture(t: { after: (f: () => Promise<void>) => void }) {
  const { prisma, directory } = await testDatabase();
  const deviceId = 'ROBOT_TRAJECTORY', config = { wheelRadiusLeft: 0.0325, wheelRadiusRight: 0.0325, wheelBase: 0.12,
    ticksPerWheelRevolution: 234.3, encoderSignLeft: -1, encoderSignRight: 1, maxWheelSpeed: 1, maxGapMs: 1000, disconnectMs: 1500 };
  await prisma.robotHttpSource.create({ data: { deviceId, host: '10.0.0.50', intervalMs: 200, lastReadingAt: new Date(), odometryEnabled: true, odometryStreamId: 'http_test' } });
  await prisma.robotSensorSnapshot.create({ data: { deviceId, dhtOk: true, mq2Sampled: true, gasThreshold: 1600, gasActive: false, gasHighSamples: 0,
    batteryEnabled: false, batteryValid: false, encoderLeft: 0, encoderRight: 0, deltaLeft: 0, deltaRight: 0, sampleState: 'ok', uptimeMs: 1000,
    direction: 'S', pwm: 0, bootId: 'test_boot', encoderEpoch: 0, controlProtocol: 2, controlSeq: 0 } });
  const session = await prisma.robotSession.create({ data: { deviceId, source: 'device', config: JSON.stringify(config), reason: 'test' } });
  const stream = await prisma.encoderStream.create({ data: { deviceId, source: 'device', externalId: 'http_test' } });
  await prisma.robotDevice.create({ data: { deviceId, config: JSON.stringify(config), activeSessionId: session.id, activeStreamId: stream.id } });
  let seq = 0;
  const sample = (x: number, y = 0) => prisma.encoderSample.create({ data: { deviceId, streamId: stream.id, sessionId: session.id, sequence: ++seq,
    encoderLeft: -seq, encoderRight: seq, timestamp: new Date(), pose: { create: { x, y, theta: 0, distance: x, deltaLeft: 1, deltaRight: 1,
      speedLeft: 0.1, speedRight: 0.1, linearVelocity: 0.1, angularVelocity: 0, integrated: true, breakBefore: false, reason: 'ok' } } } });
  await sample(0);
  const writes: WireCommand[] = [];
  const io = { to: () => ({ emit() {} }) } as unknown as Server;
  const control = new RobotControlService(prisma, io, { async resetBaseline() {} }, async (_target, cmd) => { writes.push(cmd); return {}; }, 'test-trajectory-key-123456789');
  const service = new TrajectoryService(prisma, control);
  t.after(async () => { await service.close(); await control.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const body = { deviceId, path: [{ x: 0, y: 0 }, { x: 1, y: 0 }], config: { speed: 0.1, lookahead: 0.1, maxCurvature: 1, tolerance: 0.1 },
    map: { cols: 25, rows: 25, cell: 0.5, originX: -0.5, originY: -0.5, blocked: [] }, filter: { degree: 3, window: 15, spacing: 0.15, preprocessingSpacing: 0.05 } };
  return { prisma, service, control, writes, body, sample, deviceId };
}
test('real trajectory run uses calibrated wheel velocity, persists unique actual samples, stops and reports success', async t => {
  const f = await fixture(t); const run = await f.service.start('owner', f.body);
  await until(() => f.writes.some(w => !!w.velocity));
  assert.equal(f.writes[0]!.direction, 'S');
  const velocity = f.writes.find(w => w.velocity)!.velocity!;
  assert.equal(velocity.ticks, 234.3); assert.equal(velocity.signLeft, -1); assert.ok(Math.abs(velocity.left - 0.1 / 0.0325) < 1e-8);
  await f.sample(0.95);
  await until(async () => (await f.prisma.trajectoryRun.findUniqueOrThrow({ where: { id: run.id } })).status === 'succeeded');
  const report = await f.prisma.trajectoryRun.findUniqueOrThrow({ where: { id: run.id }, include: { samples: true } });
  assert.equal(report.samples.length, 2); assert.ok(Math.abs(JSON.parse(report.summary).finalDistance - 0.05) < 1e-8);
  assert.deepEqual(JSON.parse(report.summary).cte, { max: 0, mean: 0, rmse: 0 }); assert.equal(f.writes.at(-1)!.direction, 'S');
  assert.equal(JSON.parse(report.summary).count, 2);
  assert.equal(JSON.parse(report.definition).filter.spacing, 0.15);
  const samples = report.samples.map(s => JSON.parse(s.data));
  assert.equal(new Set(samples.map(s => s.sampleId)).size, 2);
  for (const row of samples) {
    assert.equal(row.meanCte, 0); assert.equal(row.rmseCte, 0);
    assert.ok(Math.abs(row.omegaLeft - 0.1 / 0.0325) < 1e-10);
    assert.ok(Math.abs(row.omegaRight - 0.1 / 0.0325) < 1e-10);
    assert.ok(Number.isFinite(row.timestampMs)); assert.ok(Number.isFinite(row.receivedAtMs));
  }
});
test('trajectory rejects old firmware/blocked paths and competing stop; stale odometry ends without fake success', async t => {
  const f = await fixture(t);
  await assert.rejects(() => f.service.start('owner', { ...f.body, filter: { ...f.body.filter, spacing: 0 } }));
  await assert.rejects(() => f.service.start('owner', { ...f.body, map: { ...f.body.map, blocked: ['1,1'] } }), /bị chặn/);
  assert.equal(f.writes.length, 0);
  await f.prisma.robotSensorSnapshot.updateMany({ data: { controlProtocol: 1 } });
  await assert.rejects(() => f.service.start('owner', f.body), /protocol 2/);
  await f.prisma.robotSensorSnapshot.updateMany({ data: { controlProtocol: 2 } });
  const run = await f.service.start('owner', f.body);
  await assert.rejects(() => f.service.stop('other', f.deviceId), /khác/);
  await f.prisma.encoderSample.updateMany({ data: { receivedAt: new Date(Date.now() - 2000) } });
  await until(async () => (await f.prisma.trajectoryRun.findUniqueOrThrow({ where: { id: run.id } })).status === 'failed');
  assert.equal(f.writes.at(-1)!.direction, 'S');
});
test('repeated polling of one encoder ID does not duplicate CTE; cumulative fields match the saved rows', async t => {
  const f = await fixture(t);
  const run = await f.service.start('owner', f.body);
  await until(async () => await f.prisma.trajectorySample.count({ where: { runId: run.id } }) === 1);
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(await f.prisma.trajectorySample.count({ where: { runId: run.id } }), 1);
  await f.sample(0.8, 0.03);
  await until(async () => await f.prisma.trajectorySample.count({ where: { runId: run.id } }) === 2);
  await f.service.stop('owner', f.deviceId);
  const report = await f.prisma.trajectoryRun.findUniqueOrThrow({ where: { id: run.id }, include: { samples: { orderBy: { id: 'asc' } } } });
  const last = JSON.parse(report.samples.at(-1)!.data), summary = JSON.parse(report.summary);
  assert.equal(report.status, 'cancelled'); assert.equal(summary.count, 2);
  assert.ok(Math.abs(last.cte - 0.03) < 1e-10);
  assert.ok(Math.abs(last.meanCte - 0.015) < 1e-10);
  assert.ok(Math.abs(last.rmseCte - Math.sqrt(0.03 ** 2 / 2)) < 1e-10);
  assert.equal(summary.cte.mean, last.meanCte); assert.equal(summary.cte.rmse, last.rmseCte);
  assert.equal(JSON.parse(report.definition).calibration.wheelBase, 0.12, 'A reference import must not overwrite an existing calibration');
});
