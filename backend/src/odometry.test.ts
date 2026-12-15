import assert from 'node:assert/strict';
import test from 'node:test';
import { encoderSchema, integrate, robotConfigSchema, type EncoderInput, type RobotConfig, type SampleState } from './odometry.js';

// Mathematical fixture only: one tick corresponds to one metre, not hardware defaults.
const config: RobotConfig = { wheelRadiusLeft: 1 / (2 * Math.PI), wheelRadiusRight: 1 / (2 * Math.PI), wheelBase: 2,
  ticksPerWheelRevolution: 1, encoderSignLeft: 1, encoderSignRight: 1, maxWheelSpeed: 20, maxGapMs: 2000, disconnectMs: 3000 };
const t = new Date('2026-01-01T00:00:00Z');
const input = (l: number, r: number, ms = 1000): EncoderInput => ({ device_id: 'TEST', session_id: 'boot', sequence: 1,
  timestamp: new Date(t.getTime() + ms).toISOString(), encoder_left: l, encoder_right: r, source: 'simulator' });
const baseline = integrate(config, input(0, 0, 0), t);
const previous: SampleState = { encoderLeft: 0, encoderRight: 0, timestamp: t, receivedAt: t, pose: baseline };
const next = (l: number, r: number) => integrate(config, input(l, r), new Date(t.getTime() + 1000), previous);
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);

test('first sample is only a baseline; straight motion follows +X', () => {
  assert.equal(baseline.integrated, false); close(baseline.x, 0);
  const p = next(1, 1); close(p.x, 1); close(p.y, 0); close(p.theta, 0); close(p.distance, 1); close(p.linearVelocity, 1);
});
test('left/right turns use midpoint heading and CCW-positive rotation', () => {
  const left = next(1, 3); close(left.theta, 1); close(left.x, 2 * Math.cos(0.5)); close(left.y, 2 * Math.sin(0.5));
  const right = next(3, 1); close(right.theta, -1); close(right.x, left.x); close(right.y, -left.y);
});
test('spin changes heading without translating; reverse adds absolute centre distance; stopped is zero', () => {
  const spin = next(-1, 1); close(spin.x, 0); close(spin.y, 0); close(spin.theta, 1); close(spin.angularVelocity, 1); close(spin.distance, 0);
  const reverse = next(-1, -1); close(reverse.x, -1); close(reverse.distance, 1); close(reverse.speedLeft, -1);
  const stop = next(0, 0); close(stop.linearVelocity, 0); assert.equal(stop.integrated, true);
});
test('encoder signs and unequal calibrated radii are applied', () => {
  const p = integrate({ ...config, encoderSignLeft: -1, wheelRadiusRight: config.wheelRadiusRight * 2 }, input(-2, 1), new Date(t.getTime() + 1000), previous);
  close(p.x, 2); close(p.theta, 0); close(p.speedLeft, 2); close(p.speedRight, 2);
});
test('network gap and reset/jump create new baselines, preserving last pose', () => {
  const moved = next(10, 10);
  const old = { ...previous, encoderLeft: 10, encoderRight: 10, pose: moved };
  const gap = integrate(config, input(999, 999, 5000), new Date(t.getTime() + 5000), old);
  assert.equal(gap.reason, 'gap'); close(gap.x, 10); close(gap.distance, 10);
  const reset = integrate(config, input(0, 0), new Date(t.getTime() + 1000), old);
  assert.equal(reset.reason, 'counter-reset'); close(reset.x, 10);
  const explicit = integrate(config, { ...input(7, 9), counter_reset: true }, new Date(t.getTime() + 1000), old);
  assert.equal(explicit.reason, 'counter-reset');
  const jump = next(10000, 10000); assert.equal(jump.reason, 'implausible-jump'); close(jump.x, 0);
  const arrivalGap = integrate(config, input(1, 1), new Date(t.getTime() + 5000), previous);
  assert.equal(arrivalGap.reason, 'gap');
  assert.throws(() => integrate(config, input(1, 1, 0), t, previous));
});
test('validation rejects unsafe counts, invalid timestamps and incomplete/invalid calibration', () => {
  for (const body of [{ ...input(0, 0), sequence: -1 }, { ...input(0, 0), encoder_left: Number.MAX_SAFE_INTEGER + 1 }, { ...input(0, 0), timestamp: 'yesterday' }, { ...input(0, 0), extra: true }]) assert.equal(encoderSchema.safeParse(body).success, false);
  for (const c of [{}, { ...config, wheelBase: 0 }, { ...config, encoderSignLeft: 0 }, { ...config, wheelBase: 1e-300 }]) assert.equal(robotConfigSchema.safeParse(c).success, false);
  assert.equal(encoderSchema.parse(input(-100, -50)).encoder_left, -100);
});
