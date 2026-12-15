export const prefix = 'drobot/robot/v1';
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const number = (x, lo, hi) => Number.isFinite(x) && x >= lo && x <= hi;
const int = (x, lo, hi) => Number.isSafeInteger(x) && x >= lo && x <= hi;
export const numericFields = ['temperature_c', 'humidity_pct', 'mq2_raw', 'mq2_adc_voltage', 'enc_left', 'enc_right',
  'pwm_left', 'pwm_right', 'omega_L', 'omega_R', 'wifi_rssi_dbm', 'uptime_ms'];
export const booleanFields = ['dht_ok', 'mq2_sampled', 'mq2_alarm', 'mq2_blocked'];
export const measurement = 'robot_telemetry';
const counts = new Set(['mq2_raw', 'enc_left', 'enc_right', 'pwm_left', 'pwm_right', 'wifi_rssi_dbm', 'uptime_ms']);

export function topicFor(deviceId, source) {
  if (!validId(deviceId) || !['push', 'mirror'].includes(source)) throw new Error('Mã robot hoặc kiểu nguồn MQTT không hợp lệ.');
  return `${prefix}/${deviceId}/${source === 'push' ? 'telemetry' : 'event'}`;
}

export function readTelemetry(payload, source) {
  if (payload.length > 4096) return null;
  let frame;
  try { frame = JSON.parse(payload.toString('utf8')); } catch { return null; }
  if (source === 'mirror') {
    if (!object(frame) || frame.kind !== 'reply' || !/^[a-f0-9]{32}$/.test(frame.rid ?? '')) return null;
    frame = frame.body;
  }
  if (!object(frame) || frame.control_protocol !== 5 || !validId(frame.boot_id) ||
    !int(frame.uptime_ms, 0, 4294967295) || !int(frame.enc_left, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) ||
    !int(frame.enc_right, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) ||
    typeof frame.dht_ok !== 'boolean' || typeof frame.mq2_sampled !== 'boolean') return null;
  const dht = frame.dht_ok && number(frame.temperature_c, -40, 125) && number(frame.humidity_pct, 0, 100);
  const mq = frame.mq2_sampled && int(frame.mq2_raw, 0, 4095);
  return {
    bootId: frame.boot_id, uptime_ms: frame.uptime_ms, dht_ok: dht, mq2_sampled: mq,
    temperature_c: dht ? frame.temperature_c : null, humidity_pct: dht ? frame.humidity_pct : null,
    mq2_raw: mq ? frame.mq2_raw : null, mq2_adc_voltage: mq && number(frame.mq2_adc_voltage, 0, 10) ? frame.mq2_adc_voltage : null,
    mq2_alarm: typeof frame.mq2_alarm === 'boolean' ? frame.mq2_alarm : null,
    mq2_blocked: typeof frame.mq2_blocked === 'boolean' ? frame.mq2_blocked : null,
    enc_left: frame.enc_left, enc_right: frame.enc_right,
    pwm_left: int(frame.pwm_left, -255, 255) ? frame.pwm_left : null,
    pwm_right: int(frame.pwm_right, -255, 255) ? frame.pwm_right : null,
    omega_L: number(frame.omega_L, -1000, 1000) ? frame.omega_L : null,
    omega_R: number(frame.omega_R, -1000, 1000) ? frame.omega_R : null,
    wifi_rssi_dbm: int(frame.wifi_rssi_dbm, -127, 0) ? frame.wifi_rssi_dbm : null,
  };
}

export function lineProtocol(deviceId, sample, timeMs) {
  // A validated device ID is the only tag. Do not create an Influx series per boot.
  if (!validId(deviceId) || !Number.isSafeInteger(timeMs)) throw new Error('Invalid Influx point identity.');
  const fields = [...numericFields, ...booleanFields].flatMap(key => {
    const value = sample[key];
    if (typeof value === 'number' && Number.isFinite(value)) return [`${key}=${value}${counts.has(key) ? 'i' : ''}`];
    if (typeof value === 'boolean') return [`${key}=${value}`];
    return [];
  });
  return `${measurement},device_id=${deviceId} ${fields.join(',')} ${timeMs}`;
}
