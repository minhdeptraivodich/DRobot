import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFilters, parsePositiveInt, telemetrySchema } from './validation.js';

test('valid telemetry includes device and numeric measurements', () => {
  assert.equal(telemetrySchema.parse({ device_id: 'ESP32_01', temperature: 28.5, humidity: 65.2 }).humidity, 65.2);
});

test('invalid key fields and out-of-range measurements are rejected', () => {
  for (const value of [
    { device_id: '../bad', temperature: 20, humidity: 40 },
    { device_id: 'ESP32_01', temperature: '20', humidity: 40 },
    { device_id: 'ESP32_01', temperature: 20, humidity: 101 },
    { device_id: 'ESP32_01', temperature: 20, humidity: 40, extra: true },
  ]) assert.equal(telemetrySchema.safeParse(value).success, false);
});

test('date range and pagination are bounded', () => {
  assert.throws(() => parseFilters({ from: '2026-10-16', to: '2026-10-15' }));
  assert.throws(() => parsePositiveInt('0', 20, 100));
  assert.equal(parsePositiveInt('50', 20, 100), 50);
});
