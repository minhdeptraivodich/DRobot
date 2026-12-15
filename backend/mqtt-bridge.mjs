/**
 * EMQX Cloud (MQTTS port 8883) -> DRobotExam existing POST /api/telemetry.
 * Run from project root:
 * node --env-file=backend/.env backend/mqtt-bridge.mjs
 * Install dependency once: npm.cmd install mqtt -w backend
 */
import mqtt from 'mqtt';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { decodeReading, sendToBackend } from './mqtt-bridge-core.mjs';

const env = process.env;
const host = env.MQTT_HOST?.trim();
const port = Number(env.MQTT_PORT || '8883');
const username = env.MQTT_USERNAME;
const password = env.MQTT_PASSWORD;
const topic = env.MQTT_TOPIC || 'drobot/esp32/telemetry';
const apiKey = env.API_KEY;
const ingestUrl = env.MQTT_HTTP_INGEST_URL || 'http://127.0.0.1:3001/api/telemetry';

if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) {
  throw new Error('Thiếu MQTT_HOST hoặc hostname không hợp lệ trong backend/.env');
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('MQTT_PORT không hợp lệ');
}
if (!username || !password) {
  throw new Error('Thiếu MQTT_USERNAME hoặc MQTT_PASSWORD trong backend/.env');
}
if (!apiKey || apiKey.length < 16) {
  throw new Error('Thiếu API_KEY hợp lệ (>=16 ký tự) trong backend/.env');
}
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/api\/telemetry$/.test(ingestUrl)) {
  throw new Error('MQTT_HTTP_INGEST_URL phải là địa chỉ API localhost (HTTP)');
}

const options = {
  username, password,
  clientId: `drobot-backend-${randomUUID().slice(0, 8)}`,
  clean: true,
  protocolVersion: 4,
  rejectUnauthorized: true,
  reconnectPeriod: 5000,
  connectTimeout: 15000,
  keepalive: 30,
};

if (env.MQTT_CA_PATH) {
  options.ca = readFileSync(resolve(env.MQTT_CA_PATH));
}

console.log(`[MQTT] Đang kết nối mqtts://${host}:${port}`);
console.log(`[MQTT] Topic: ${topic}`);
console.log(`[MQTT] Gửi vào Backend: ${ingestUrl}`);

const client = mqtt.connect(`mqtts://${host}:${port}`, options);
let pending = Promise.resolve();

client.on('connect', () => {
  console.log('[MQTT] Đã kết nối EMQX Cloud (TLS)');
  client.subscribe(topic, { qos: 1 }, (error, granted) => {
    if (error) {
      console.error('[MQTT] Subscribe thất bại:', error.message);
      return;
    }
    const accepted = granted?.some((g) => g.topic === topic && g.qos !== 128);
    console.log(accepted ? `[MQTT] Đã subscribe ${topic}` : '[MQTT] Broker từ chối subscribe');
  });
});

client.on('message', (incomingTopic, raw) => {
  if (incomingTopic !== topic) return;
  // Keep POST requests in arrival order for consistent time-series recording.
  pending = pending.then(async () => {
    const reading = decodeReading(raw);
    const result = await sendToBackend(reading, { url: ingestUrl, apiKey });
    console.log(`[MQTT] HTTP ${result.status}: ${reading.device_id} - ${reading.temperature}°C - ${reading.humidity}%`);
  }).catch((error) => {
    console.error('[MQTT] Không lưu được bản tin:', error.message);
    console.error('[MQTT] Kiểm tra Backend port 3001 / API_KEY. Bản tin này chưa được xác nhận lưu vào SQLite.');
  });
});

client.on('reconnect', () => console.log('[MQTT] Đang kết nối lại...'));
client.on('offline', () => console.warn('[MQTT] Broker offline'));
client.on('close', () => console.log('[MQTT] Đã ngắt kết nối'));
client.on('error', (error) => console.error('[MQTT] Lỗi:', error.message));

function shutdown() {
  console.log('\n[MQTT] Đang dừng bridge...');
  client.end(false, {}, () => {
    pending.finally(() => process.exit(0));
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
