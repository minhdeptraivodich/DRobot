import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { privateIPv4, gasState, readRobotSensors, robotHttpConfigSchema, robotSensorsSchema } from './robot-http.js';

export const sensorFixture = () => ({
  dht_ok: true, temperature_c: 22.8, humidity_pct: 43.7,
  mq2_sampled: true, mq2_raw: 271, mq2_adc_voltage: 0.371, mq2_ao_voltage: 0.371,
  battery_enabled: false, battery_valid: false, battery_voltage: null, battery_percent: null,
  enc_left: -221, enc_right: 224, direction: 'S', speed: 0, wifi_rssi_dbm: -59, uptime_ms: 1000,
});
test('HTTP source allows only literal private IPv4 and bounded read-only configuration', () => {
  for (const host of ['10.128.52.179', '192.168.1.74', '172.16.0.2', '172.31.255.254']) assert.equal(privateIPv4(host), true);
  for (const host of ['127.0.0.1', '169.254.169.254', '8.8.8.8', '172.32.0.2', '0.0.0.0', 'localhost', '2130706433', '10.1.1.2/cmd?d=F', 'http://10.1.1.2', '::1']) {
    assert.equal(privateIPv4(host), false, host);
    assert.equal(robotHttpConfigSchema.safeParse({ deviceId: 'ROBOT_01', host }).success, false);
  }
  assert.equal(robotHttpConfigSchema.parse({ deviceId: 'ROBOT_01', host: '10.1.1.2' }).intervalMs, 500);
  assert.equal(robotHttpConfigSchema.safeParse({ deviceId: 'ROBOT_01', host: '10.1.1.2', path: '/cmd' }).success, false);
  assert.equal(robotHttpConfigSchema.safeParse({ deviceId: 'ROBOT_01', host: '10.1.1.2', intervalMs: 1 }).success, false);
});
test('parses the existing firmware sensor fields without interpreting PWM as velocity or ADC as ppm', () => {
  const value = robotSensorsSchema.parse(sensorFixture());
  assert.equal(value.enc_left, -221); assert.equal(value.enc_right, 224);
  assert.equal(value.battery_voltage, null); assert.equal(value.speed, 0);
  assert.equal(value.pwm_left, null); assert.equal(value.pwm_right, null); assert.equal(value.balance_trim, null); assert.equal(value.balance_enabled, null);
  for (const extra of [{ enc_left: '221' }, { mq2_raw: 5000 }, { speed: 256 }, { uptime_ms: -1 }, { dht_ok: true, temperature_c: null }, { battery_enabled: true, battery_valid: true }]) {
    assert.equal(robotSensorsSchema.safeParse({ ...sensorFixture(), ...extra }).success, false);
  }
  assert.equal(robotSensorsSchema.safeParse({ ...sensorFixture(), dht_ok: false, temperature_c: null, humidity_pct: null, mq2_sampled: false }).success, true);
});
test('PI telemetry keeps signed per-wheel PWM and supports old sketches without inventing values', () => {
  const sample = { ...sensorFixture(), pwm_left: -74, pwm_right: -86, balance_trim: 5.72, balance_enabled: true };
  const value = robotSensorsSchema.parse(sample);
  assert.equal(value.pwm_left, -74); assert.equal(value.pwm_right, -86);
  assert.equal(value.balance_trim, 5.72); assert.equal(value.balance_enabled, true);
  for (const extra of [{ pwm_left: -256 }, { pwm_right: 256 }, { pwm_left: 12.5 }, { balance_trim: 31 }, { balance_trim: Number.NaN }, { balance_enabled: 'true' }]) {
    assert.equal(robotSensorsSchema.safeParse({ ...sample, ...extra }).success, false);
  }
  const originalHuySketch = robotSensorsSchema.parse({ ...sample, balance_enabled: undefined });
  assert.equal(originalHuySketch.pwm_left, -74); assert.equal(originalHuySketch.balance_enabled, null);
});
test('MQ-2 alarm confirms two high samples, has hysteresis and never clears on missing samples', () => {
  let state = gasState(false, 0, 1700, 1600); assert.equal(state.active, false); assert.equal(state.high, 1);
  state = gasState(state.active, state.high, 1700, 1600); assert.equal(state.active, true);
  state = gasState(state.active, state.high, null, 1600); assert.equal(state.active, true); assert.equal(state.high, 0);
  state = gasState(state.active, state.high, 1500, 1600); assert.equal(state.active, true);
  state = gasState(state.active, state.high, 1400, 1600); assert.equal(state.active, false);
});
test('HTTP reader sends only GET /sensors and rejects redirects, oversized and invalid JSON', async t => {
  const calls: string[] = [];
  let mode = 'valid';
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (mode === 'redirect') { res.writeHead(302, { location: '/cmd?d=F' }); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(mode === 'large' ? 'x'.repeat(70_000) : mode === 'invalid' ? '{bad' : JSON.stringify(sensorFixture()));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  assert.equal(robotSensorsSchema.parse(await readRobotSensors('127.0.0.1', port, new AbortController().signal)).wifi_rssi_dbm, -59);
  mode = 'redirect'; await assert.rejects(() => readRobotSensors('127.0.0.1', port, new AbortController().signal), /302/);
  mode = 'large'; await assert.rejects(() => readRobotSensors('127.0.0.1', port, new AbortController().signal), /64 KB/);
  mode = 'invalid'; await assert.rejects(() => readRobotSensors('127.0.0.1', port, new AbortController().signal), /JSON/);
  assert.deepEqual(calls, Array(4).fill('GET /sensors'));
});
