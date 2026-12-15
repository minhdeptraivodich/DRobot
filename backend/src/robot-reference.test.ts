import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { referenceCalibration, robotReference, wheelMotion, linearToAngularVelocity } from './robot-reference.js';
import { integrate, type EncoderInput, type RobotConfig } from './odometry.js';

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);
test('reference preserves source geometry and converts half-base and x1/x2 counts explicitly', () => {
  const web = referenceCalibration('web-http-x1'), tcp = referenceCalibration('legacy-tcp-x2');
  close(web.wheelBase, 0.15);
  close(web.ticksPerWheelRevolution, 234.3);
  close(tcp.ticksPerWheelRevolution, 468.6);
  assert.equal(web.encoderSignLeft, -1); assert.equal(web.encoderSignRight, 1);
  assert.equal(tcp.encoderSignLeft, -1); assert.equal(tcp.encoderSignRight, -1);
  const a = wheelMotion(117, web.ticksPerWheelRevolution, web.wheelRadiusLeft, 0.5);
  const b = wheelMotion(234, tcp.ticksPerWheelRevolution, tcp.wheelRadiusLeft, 0.5);
  close(a.distanceM, b.distanceM); close(a.angularVelocityRadS, b.angularVelocityRadS);
  close(a.linearVelocityMS, a.angularVelocityRadS * web.wheelRadiusLeft);
  close(linearToAngularVelocity(a.linearVelocityMS, web.wheelRadiusLeft), a.angularVelocityRadS);
});
test('reference values and encoder modes are traceable to the two new files and current HTTP firmware', async () => {
  const [ino, gui, web] = await Promise.all([
    readFile(new URL('../../thucte/thucte.ino', import.meta.url), 'utf8'),
    readFile(new URL('../../GUI.py', import.meta.url), 'utf8'),
    readFile(new URL('../../esp32-web-control/esp32-web-control.ino', import.meta.url), 'utf8'),
  ]);
  assert.match(ino, /PULSES_PER_REV\s*=\s*21\.3f\s*\*\s*2\.0f\s*\*\s*11\.0f/);
  assert.match(ino, /robotCfg\s*=\s*\{0\.0325f,\s*0\.075f,\s*0\.050f/);
  assert.match(ino, /encoderLeftISR,\s*CHANGE/); assert.match(ino, /encoderRightISR,\s*CHANGE/);
  assert.match(web, /isrEncLeft,\s*RISING/); assert.match(web, /isrEncRight,\s*RISING/);
  assert.match(ino, /long deltaL = -\(countL - previousEncoderCountL\)/);
  assert.match(ino, /long deltaR = -\(countR - previousEncoderCountR\)/);
  assert.match(gui, /REF_SAMPLE_SPACING_M\s*=\s*0\.15/);
  assert.match(gui, /\("L \(m\):", "0\.075"/);
  for (const [key, left] of Object.entries(robotReference.pidFeedforward.left)) {
    const right = robotReference.pidFeedforward.right[key as keyof typeof robotReference.pidFeedforward.right];
    assert.match(gui, new RegExp(`\\("${key}", "${left.toFixed( key === 'kd' || key === 'k_acc' ? 3 : 2)}", "${right.toFixed(key === 'kd' || key === 'k_acc' ? 3 : 2)}"\\)`));
  }
});
test('normalized x1 and x2 streams produce the same SI pose without changing any persisted calibration', () => {
  function calculate(mode: 'web-http-x1' | 'legacy-tcp-x2', left: number, right: number) {
    const config: RobotConfig = { ...referenceCalibration(mode), maxWheelSpeed: 2, maxGapMs: 2000, disconnectMs: 3000 };
    const start = new Date('2026-11-26T00:00:00Z');
    const packet: EncoderInput = { device_id: 'TEST', session_id: 'test', source: 'simulator', sequence: 0,
      timestamp: start.toISOString(), encoder_left: 0, encoder_right: 0 };
    const pose = integrate(config, packet, start);
    return integrate(config, { ...packet, sequence: 1, encoder_left: left, encoder_right: right,
      timestamp: new Date(+start + 1000).toISOString() }, new Date(+start + 1000),
    { encoderLeft: 0, encoderRight: 0, timestamp: start, receivedAt: start, pose });
  }
  const web = calculate('web-http-x1', -100, 150), tcp = calculate('legacy-tcp-x2', -200, -300);
  for (const key of ['x', 'y', 'theta', 'linearVelocity', 'angularVelocity', 'distance'] as const) close(web[key], tcp[key]);
});
test('encoder conversions reject NaN, invalid scales and invalid time rather than inventing values', () => {
  for (const args of [[1, 0, 1, 1], [1, 1, 0, 1], [1, 1, 1, 0], [NaN, 1, 1, 1], [1, Infinity, 1, 1]]) {
    assert.throws(() => wheelMotion(args[0]!, args[1]!, args[2]!, args[3]!));
  }
  assert.throws(() => linearToAngularVelocity(1, 0));
});
