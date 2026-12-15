/**
 * Small, dependency-free helpers for the EMQX MQTT -> existing HTTP telemetry API bridge.
 * Keeps validation isolated so it can be tested without a live broker.
 */

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_TIMESTAMP_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function decodeReading(buffer) {
  if (!Buffer.isBuffer(buffer) && typeof buffer !== 'string') {
    throw new Error('Message MQTT phải là JSON dạng văn bản');
  }
  const body = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : buffer;
  if (Buffer.byteLength(body, 'utf8') > 4096) {
    throw new Error('Message vượt quá 4096 bytes');
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error('Message không phải JSON hợp lệ');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('JSON phải là object');
  }

  const {device_id, temperature, humidity, timestamp} = payload;
  if (typeof device_id !== 'string' || !DEVICE_ID_PATTERN.test(device_id)) {
    throw new Error('device_id không hợp lệ');
  }
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < -40 || temperature > 125) {
    throw new Error('temperature phải là số trong khoảng -40..125');
  }
  if (typeof humidity !== 'number' || !Number.isFinite(humidity) || humidity < 0 || humidity > 100) {
    throw new Error('humidity phải là số trong khoảng 0..100');
  }

  const reading = { device_id, temperature, humidity };
  if (timestamp !== undefined) {
    if (typeof timestamp !== 'string' || !ISO_TIMESTAMP_WITH_TZ.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
      throw new Error('timestamp phải là ISO 8601 có múi giờ');
    }
    reading.timestamp = timestamp;
  }
  return reading;
}

export async function sendToBackend(reading, {url, apiKey, fetchImpl = fetch, timeoutMs = 10000}) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey
    },
    body: JSON.stringify(reading),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const responseBody = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${responseBody.slice(0, 400)}`);
  }
  // According to README the existing POST endpoint returns 201 Created.
  return { status: response.status, responseBody };
}
