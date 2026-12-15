import assert from 'node:assert/strict';
import test from 'node:test';
import { loadMq2Calibration, presentSensorPreview, withMq2Ppm } from './mq2-ppm.mjs';

const example = {
  MQ2_GAS: 'LPG', MQ2_VCC_VOLTS: '5', MQ2_DIVIDER_RATIO: '2', MQ2_RL_OHM: '10000',
  MQ2_R0_OHM: '10000', MQ2_CURVE_M: '-2', MQ2_CURVE_B: '3', MQ2_MIN_PPM: '100', MQ2_MAX_PPM: '3000',
};

test('MQ-2 follows the reported log formula using a calibration profile, not raw ADC', () => {
  const calibration = loadMq2Calibration(example);
  const base = { mq2_raw: 1420, mq2_sampled: true, mq2_adc_voltage: 1.25, mq2_alarm: false };
  assert.deepEqual(withMq2Ppm(base, calibration), { ...base, mq2_ppm: 1000 });
  assert.equal(base.mq2_ppm, undefined);
  assert.equal(loadMq2Calibration({}), undefined);
  assert.throws(() => loadMq2Calibration({ MQ2_GAS: 'LPG' }));
  assert.throws(() => loadMq2Calibration({ ...example, MQ2_DIVIDER_RATIO: '.5' }));
  assert.throws(() => loadMq2Calibration({ ...example, MQ2_GAS: 'UNKNOWN' }));
  for (const change of [{ mq2_sampled: false }, { mq2_adc_voltage: undefined }, { mq2_adc_voltage: 0 },
    { mq2_adc_voltage: 2.5 }, { mq2_raw: 4095 }, { mq2_adc_voltage: 0.5 }]) {
    const sample = { ...base, ...change };
    assert.equal(withMq2Ppm(sample, calibration), sample);
  }
  assert.equal(withMq2Ppm(base), base);
});

test('sensor preview replaces raw columns with calibrated ppm or a relative signal for display', () => {
  const item = { columns: ['mq2_raw', 'mq2_adc_voltage', 'mq2_sampled', 'mq2_alarm'],
    rows: [['1420', '1.25', 'true', 'false'], ['4095', '1.25', 'true', 'false']] };
  const original = structuredClone(item);
  const view = presentSensorPreview(item, loadMq2Calibration(example));
  assert.equal(view.mq2Gas, 'LPG');
  assert.deepEqual(view.columns, ['mq2_sampled', 'mq2_alarm', 'mq2_ppm']);
  assert.deepEqual(view.rows, [['true', 'false', '1000'], ['true', 'false', '']]);
  const relative = presentSensorPreview(item);
  assert.equal(relative.columns.at(-1), 'mq2_relative_pct');
  assert.equal(Number(relative.rows[0].at(-1)), 1420 / 4095 * 100);
  assert.equal(relative.rows[1].at(-1), '100');
  assert.deepEqual(item, original);
});
