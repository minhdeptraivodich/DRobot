import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import test from 'node:test';
import { buildGuiReference, guiClosedOutline, guiDrawing, guiMap, guiMidpoint, guiPid, guiRobot, guiSegments } from './gui-trajectory-math.js';
import { GuiTrajectoryService } from './gui-trajectory-service.js';
import { distance } from './trajectory-math.js';
import { testDatabase } from './test-database.js';

const circle = [{ x: .55, y: 1.25 }, { x: 1.95, y: 1.25 }];
const straight = [{ x: .25, y: .5 }, { x: .75, y: .5 }, { x: 1.25, y: .5 }];

test('GUI drawing: freehand SG, 0.15 m samples and headings, circle/square and blocked cells', () => {
  const free = buildGuiReference(straight, guiMap, guiDrawing);
  assert.equal(free.midIndex, null);
  assert.deepEqual(free.path[1], { x: .4, y: .5, theta: 0 });
  for (const shape of ['circle', 'square'] as const) {
    const d = buildGuiReference(circle, guiMap, { ...guiDrawing, shape });
    assert.deepEqual(d.path[0]!.x, d.path.at(-1)!.x);
    assert.deepEqual(d.path[0]!.y, d.path.at(-1)!.y);
    assert.ok(d.midIndex && distance(d.path[d.midIndex]!, circle[1]!) < .25);
    const [first, second] = guiSegments(d.path, d.midIndex);
    assert.deepEqual(first!.at(-1), second![0]);
  }
  assert.throws(() => buildGuiReference(straight, { ...guiMap, blocked: ['1,0'] }, guiDrawing), /ô bị chặn/);
  assert.throws(() => buildGuiReference(straight, guiMap, { ...guiDrawing, window: 4 }), /cửa sổ/i);
});

test('two-point closed shape previews match the reference geometry, with map validation retained', () => {
  const head = { x: 1, y: 1 }, tail = { x: 3, y: 3 };
  for (const shape of ['circle', 'square'] as const) {
    const outline = guiClosedOutline(head, tail, shape, guiDrawing.radius);
    assert.deepEqual(outline.points[0], outline.points.at(-1));
    assert.deepEqual(outline.center, { x: 2, y: 2 });
    const { path, midIndex } = buildGuiReference([head, tail], guiMap, { ...guiDrawing, shape });
    assert.notEqual(midIndex, null);
    assert.ok(distance(path[0]!, outline.points[0]!) < 1e-4);
    assert.ok(distance(path[0]!, path.at(-1)!) < 1e-8);
    assert.throws(() => buildGuiReference([{ x: 1, y: .25 }, { x: 3, y: .25 }], guiMap, { ...guiDrawing, shape }), /ngoài bản đồ/);
  }
  const blocked = { ...guiMap, blocked: ['2,4'] };
  assert.throws(() => buildGuiReference([{ x: 1, y: 1.25 }, { x: 3, y: 1.25 }], blocked, { ...guiDrawing, shape: 'circle' }), /ô bị chặn/);
});

test('GUI midpoint uses received angular speeds and b = 2L, not PWM or an HTTP pose', () => {
  const p = guiMidpoint({ x: 0, y: 0, theta: 0 }, 1, 2, guiRobot, .06);
  const v = .0325 * 1.5, w = .0325 / .15;
  assert.equal(p.velocity, v);
  assert.equal(p.yawRate, w);
  assert.ok(Math.abs(p.x - v * .06 * Math.cos(w * .03)) < 1e-12);
  assert.ok(Math.abs(p.y - v * .06 * Math.sin(w * .03)) < 1e-12);
});

const key = 'fixture-key-only-not-used-on-hardware';
const deviceId = 'GUI_TEST';
type Json = Record<string, unknown>;
class FakeEsp extends EventEmitter {
  writableLength = 0; connecting = false; destroyed = false;
  sent: Json[] = []; sequence = 110;
  constructor(private mode: 'two-legs' | 'missing-sample' | 'reject-batch') { super(); }
  setNoDelay() {}
  setEncoding() {}
  destroy() { this.destroyed = true; this.emit('close'); }
  write(line: string) {
    const packet: Json = JSON.parse(line);
    this.sent.push(packet);
    const reply = (value: Json) => JSON.stringify(value) + '\n';
    const ok = (type: string, fields: Json = {}) => reply({ ok: true, type, ...fields });
    let output = '';
    switch (packet.type) {
      case 'params': output = ok('params', { boot_id: 'fixture-esp', trajectory_api: 1 }); break;
      case 'init_pose': output = ok('init_pose'); break;
      case 'traj_batch': output = this.mode === 'reject-batch' ? reply({ ok: false }) : ok('traj_batch'); break;
      case 'start':
        output = ok('started', { segment_id: packet.command_id, sample_seq: this.sequence });
        const s = { segment_id: packet.command_id, dt_ms: 51, omega_L: 2, omega_R: 3, sample_seq: ++this.sequence };
        output += reply({ ...s, segment_finished: false });
        output += reply({ ...s, segment_finished: false }); // Duplicate is not integrated.
        this.sequence += this.mode === 'missing-sample' ? 2 : 1;
        output += reply({ ...s, sample_seq: this.sequence, segment_finished: true });
        break;
      case 'stop': output = ok('stopped'); break;
    }
    if (output) queueMicrotask(() => { if (!this.destroyed) { this.emit('data', output.slice(0, 13)); this.emit('data', output.slice(13)); } });
    return true;
  }
}

for (const mode of ['two-legs', 'missing-sample', 'reject-batch'] as const) {
  test(`GUI TCP end-to-end with fake ESP32: ${mode}`, async t => {
    const { prisma, directory } = await testDatabase();
    const fixture = new FakeEsp(mode);
    const service = new GuiTrajectoryService(prisma, key, host => {
      assert.equal(host, '192.168.1.7'); return fixture as unknown as Socket;
    });
    t.after(async () => { await service.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
    await prisma.robotHttpSource.create({ data: { deviceId, host: '192.168.1.7', enabled: true, intervalMs: 200, lastReadingAt: new Date() } });
    await prisma.robotSensorSnapshot.create({ data: {
      deviceId, bootId: 'fixture-esp', controlProtocol: 4, direction: 'S', pwm: 0, sampleState: 'ok', uptimeMs: 1,
      dhtOk: false, mq2Sampled: true, mq2Raw: 200, gasThreshold: 1600, gasActive: false, gasHighSamples: 0,
      batteryEnabled: false, batteryValid: false, encoderLeft: 0, encoderRight: 0, deltaLeft: 0, deltaRight: 0,
    } });
    const body = { deviceId, raw: circle, map: guiMap, drawing: { ...guiDrawing, shape: 'circle' }, robot: guiRobot, pid: guiPid };
    if (mode === 'two-legs') await service.start('tab', body);
    else await assert.rejects(service.start('tab', body));
    const deadline = Date.now() + 2000;
    let record;
    do {
      await new Promise(resolve => setTimeout(resolve, 20));
      service.heartbeat('tab', deviceId);
      record = await prisma.trajectoryRun.findFirstOrThrow();
    } while (['starting', 'running'].includes(record.status) && Date.now() < deadline);
    assert.deepEqual(fixture.sent[0], { type: 'params', key, robot_pure_pursuit: guiRobot, pid_feedforward: guiPid });
    assert.equal(fixture.sent[1]!.type, 'init_pose');
    assert.equal(fixture.sent.at(-1)!.type, 'stop');
    assert.equal(fixture.destroyed, true);
    const starts = fixture.sent.filter(p => p.type === 'start').map(p => p.command_id);
    assert.deepEqual(starts, mode === 'two-legs' ? [1, 2] : mode === 'reject-batch' ? [] : [1]);
    assert.equal(record.status, mode === 'two-legs' ? 'succeeded' : 'failed');
    assert.ok(!record.definition.includes(key));
    const rows = await prisma.trajectorySample.findMany({ orderBy: { id: 'asc' } });
    assert.equal(rows.length, mode === 'two-legs' ? 4 : mode === 'missing-sample' ? 1 : 0);
    if (rows.length) {
      const sample = JSON.parse(rows[0]!.data);
      assert.equal(sample.omegaLeft, 2);
      assert.equal(sample.omegaRight, 3);
      assert.equal(sample.firmwareSequence, 111);
      assert.equal(sample.velocity, guiRobot.r * 2.5);
    }
  });
}
