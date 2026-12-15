const values = ['MQ2_VCC_VOLTS', 'MQ2_DIVIDER_RATIO', 'MQ2_RL_OHM', 'MQ2_R0_OHM',
  'MQ2_CURVE_M', 'MQ2_CURVE_B', 'MQ2_MIN_PPM', 'MQ2_MAX_PPM'];
const gases = new Set(['LPG', 'PROPANE', 'BUTANE', 'CH4', 'H2']);

export function loadMq2Calibration(env) {
  if (![env.MQ2_GAS, ...values.map(k => env[k])].some(v => v?.trim())) return undefined;
  const gas = env.MQ2_GAS?.trim().toUpperCase();
  const [vcc, divider, rl, r0, slope, intercept, min, max] = values.map(k =>
    env[k]?.trim() ? Number(env[k]) : NaN);
  if (!gases.has(gas) || ![vcc, divider, rl, r0, slope, intercept, min, max].every(Number.isFinite) ||
      vcc <= 0 || divider < 1 || rl <= 0 || r0 <= 0 || slope >= 0 || min <= 0 || max <= min) {
    throw new Error('Thông số hiệu chuẩn MQ‑2 không đầy đủ hoặc không hợp lệ.');
  }
  return { gas, vcc, divider, rl, r0, slope, intercept, min, max };
}

export function withMq2Ppm(sample, profile) {
  if (!sample || !profile || sample.mq2_sampled !== true) return sample;
  const adcVolts = sample.mq2_adc_voltage;
  if (!Number.isFinite(adcVolts) || adcVolts <= 0 ||
      (Number.isFinite(sample.mq2_raw) && (sample.mq2_raw <= 0 || sample.mq2_raw >= 4095))) return sample;
  const ao = adcVolts * profile.divider;
  if (!(ao > 0 && ao < profile.vcc)) return sample;
  // The factor multiplying the voltage ratio is the load resistance R_L (ohms).
  const rs = profile.rl * (profile.vcc / ao - 1);
  const ppm = 10 ** (profile.slope * Math.log10(rs / profile.r0) + profile.intercept);
  if (!Number.isFinite(ppm) || ppm < profile.min || ppm > profile.max) return sample;
  return { ...sample, mq2_ppm: ppm };
}

export function presentSensorPreview(item, profile) {
  const hidden = new Set(['mq2_raw', 'mq2_adc_voltage', 'mq2_ao_voltage', 'mq2_threshold']);
  const kept = item.columns.map((name, index) => ({ name, index })).filter(({ name }) => !hidden.has(name));
  const raw = item.columns.indexOf('mq2_raw'), voltage = item.columns.indexOf('mq2_adc_voltage');
  const sampled = item.columns.indexOf('mq2_sampled');
  return { ...item, mq2Gas: profile?.gas ?? null, columns: [...kept.map(({ name }) => name), profile ? 'mq2_ppm' : 'mq2_relative_pct'],
    rows: item.rows.map(row => {
      const number = index => row[index]?.trim() ? Number(row[index]) : undefined;
      const sample = withMq2Ppm({ mq2_sampled: row[sampled] === 'true', mq2_raw: number(raw), mq2_adc_voltage: number(voltage) }, profile);
      const rawValue = sample.mq2_raw;
      const relative = sample.mq2_sampled && Number.isFinite(rawValue) && rawValue >= 0 && rawValue <= 4095
        ? rawValue / 4095 * 100 : undefined;
      const reading = profile ? sample.mq2_ppm : relative;
      return [...kept.map(({ index }) => row[index]), reading === undefined ? '' : String(reading)];
    }) };
}
