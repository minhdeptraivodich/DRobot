import assert from 'node:assert/strict';
import test from 'node:test';
import { appendMetric, assertPathClear, emptyMetrics, metricSummary, metrics, prepareReference, resample, type PathMap } from './trajectory-math.js';

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
test('online CTE statistics match full-dataset formulas and reject invalid distances', () => {
  const values = [0, 0.1, 0.2, 0.5, 0.01];
  let accumulator = emptyMetrics();
  for (const value of values) accumulator = appendMetric(accumulator, value);
  assert.equal(accumulator.count, values.length);
  assert.deepEqual(metricSummary(accumulator), metrics(values));
  close(metricSummary(accumulator).mean!, values.reduce((a, b) => a + b, 0) / values.length);
  close(metricSummary(accumulator).rmse!, Math.sqrt(values.reduce((a, b) => a + b * b, 0) / values.length));
  for (const bad of [NaN, Infinity, -0.1]) assert.throws(() => appendMetric(accumulator, bad));
});
test('reference filtering supports short sketches, pins endpoints and resamples after SG at selected spacing', () => {
  const raw = [{ x: 0, y: 0 }, { x: 0.04, y: 0 }, { x: 0.1, y: 0 }];
  const short = prepareReference(raw, 0.15);
  assert.deepEqual(short.path[0], raw[0]); assert.deepEqual(short.path.at(-1), raw.at(-1));
  assert.ok(short.filter.preprocessingSpacing! <= 0.05);
  assert.deepEqual(short.filter, { degree: 3, window: 15, spacing: 0.15, preprocessingSpacing: 0.1 / 16 });
  const straight = prepareReference([{ x: 0, y: 0 }, { x: 0.02, y: 0 }, { x: 0.91, y: 0 }, { x: 1, y: 0 }], 0.15);
  assert.equal(straight.path.length, 8);
  straight.path.slice(0, -1).forEach((p, i) => { close(p.x, i * 0.15); close(p.y, 0); });
  assert.deepEqual(straight.path.at(-1), { x: 1, y: 0 });
});
test('preprocessing depends on arc length rather than mouse sample density', () => {
  const a = prepareReference([{ x: 0, y: 0 }, { x: 1, y: 0 }], 0.15);
  const b = prepareReference(Array.from({ length: 50 }, (_, i) => ({ x: (i / 49) ** 3, y: 0 })), 0.15);
  assert.equal(a.path.length, b.path.length);
  a.path.forEach((p, i) => close(p.x, b.path[i]!.x));
});
test('map validation checks full segments and rejects blocked/out-of-bounds paths before start', () => {
  const map: PathMap = { cols: 10, rows: 10, cell: 0.1, originX: 0, originY: 0, blocked: ['4,1'] };
  assert.throws(() => assertPathClear([{ x: 0.05, y: 0.15 }, { x: 0.95, y: 0.15 }], map), /bị chặn/);
  assert.throws(() => prepareReference([{ x: 0.05, y: 0.15 }, { x: 0.95, y: 0.15 }], 0.15, map), /bị chặn/);
  assert.throws(() => assertPathClear([{ x: -0.01, y: 0 }, { x: 0.1, y: 0 }], map), /ngoài bản đồ/);
  assert.throws(() => assertPathClear([{ x: 0, y: 0 }, { x: 0.1, y: 0 }], { ...map, blocked: ['20,0'] }), /ngoài bản đồ/);
});
test('a raw clear path cannot silently become a blocked smoothed reference', () => {
  const map: PathMap = { cols: 40, rows: 40, cell: 0.025, originX: 0, originY: 0, blocked: ['30,6'] };
  const raw = [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.8 }];
  assert.doesNotThrow(() => assertPathClear(raw, map));
  assert.throws(() => prepareReference(raw, 0.15, map), /bị chặn/);
});
test('grid supercover detects corner and boundary contacts that sparse point sampling misses', () => {
  const map: PathMap = { cols: 3, rows: 3, cell: 1, originX: 0, originY: 0, blocked: ['1,0'] };
  assert.throws(() => assertPathClear([{ x: 0.9, y: 0.9 }, { x: 1.1, y: 1.1 }], map), /bị chặn/);
  assert.throws(() => assertPathClear([{ x: 0.2, y: 1 }, { x: 2.5, y: 1 }], map), /bị chặn/);
  assert.doesNotThrow(() => assertPathClear([{ x: 0.2, y: 1.2 }, { x: 2.5, y: 1.2 }], map));
  assert.doesNotThrow(() => assertPathClear([{ x: 2.5, y: 1.2 }, { x: 0.2, y: 1.2 }], map));
});
test('grid traversal terminates for SG endpoints a few floating-point ulps beside boundaries', () => {
  const map: PathMap = { cols: 40, rows: 40, cell: 0.025, originX: 0, originY: 0, blocked: [] };
  assert.doesNotThrow(() => assertPathClear([
    { x: 0.8035294117647064, y: 0.3964705882352942 },
    { x: 0.8000000000000004, y: 0.45000000000000007 },
    { x: 0.8000000000000035, y: 0.7500000000000011 },
    { x: 0.8, y: 0.8 },
  ], map));
});
test('grid traversal is bounded and symmetric when a segment is reversed', () => {
  let seed = 20261126;
  const random = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed / 2 ** 32; };
  const base: PathMap = { cols: 10, rows: 10, cell: 0.1, originX: -0.5, originY: -0.5, blocked: [] };
  const clear = (path: { x: number; y: number }[], map: PathMap) => {
    try { assertPathClear(path, map); return true; } catch { return false; }
  };
  for (let i = 0; i < 300; i++) {
    const path = Array.from({ length: 2 }, () => ({ x: -0.49 + 0.98 * random(), y: -0.49 + 0.98 * random() }));
    assert.doesNotThrow(() => assertPathClear(path, base));
    const blocked = { ...base, blocked: [`${Math.floor(random() * 10)},${Math.floor(random() * 10)}`] };
    assert.equal(clear(path, blocked), clear([...path].reverse(), blocked));
  }
});
test('invalid or oversized reference data is rejected without unbounded allocation', () => {
  const line = [{ x: 0, y: 0 }, { x: 1, y: 0 }];
  for (const spacing of [0, -1, NaN, Infinity]) assert.throws(() => resample(line, spacing));
  assert.throws(() => resample([{ x: 0, y: 0 }, { x: Infinity, y: 0 }]), /hữu hạn/);
  assert.throws(() => resample([{ x: 0, y: 0 }, { x: 100, y: 0 }], 0.001), /4000/);
  assert.throws(() => prepareReference([{ x: 0, y: 0 }, { x: 0, y: 0 }]), /quá ngắn/);
  assert.throws(() => prepareReference(line, 0.001), /0,01/);
});
