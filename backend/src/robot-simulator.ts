import 'dotenv/config';
import mqtt from 'mqtt';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { EncoderInput } from './odometry.js';

// Explicitly fictional calibration; NEVER applied to a physical robot automatically.
const config = { wheelRadiusLeft: 0.05, wheelRadiusRight: 0.05, wheelBase: 0.3,
  ticksPerWheelRevolution: 1000, encoderSignLeft: 1, encoderSignRight: 1,
  maxWheelSpeed: 2, maxGapMs: 2000, disconnectMs: 3000 };
const deviceId = process.env.ROBOT_SIM_DEVICE ?? 'SIM_ROBOT_01';
if (!deviceId.startsWith('SIM_')) throw new Error('Mô phỏng chỉ dùng device_id bắt đầu SIM_.');
const hz = Number(process.env.ROBOT_SIM_HZ ?? 10);
if (!Number.isFinite(hz) || hz < 5 || hz > 20) throw new Error('ROBOT_SIM_HZ phải từ 5..20.');
const base = process.env.ROBOT_SIM_URL ?? 'http://127.0.0.1:3001';
const transport = process.env.ROBOT_SIM_TRANSPORT ?? 'http';
if (!['http', 'mqtt'].includes(transport)) throw new Error('ROBOT_SIM_TRANSPORT phải là http hoặc mqtt.');
const key = process.env.API_KEY;
if (!key) throw new Error('Thiếu API_KEY.');
console.log('[MÔ PHỎNG] Thông số hư cấu:', config);
console.log(`[MÔ PHỎNG] ${deviceId}, ${hz} Hz, transport=${transport}. Cấu hình robot này trong Dashboard trước khi chạy.`);

let client: mqtt.MqttClient | undefined;
if (transport === 'mqtt') {
  if (!process.env.MQTT_HOST || !process.env.MQTT_USERNAME || !process.env.MQTT_PASSWORD) throw new Error('Thiếu cấu hình MQTT trong backend/.env.');
  client = await mqtt.connectAsync(`mqtts://${process.env.MQTT_HOST}:${process.env.MQTT_PORT ?? 8883}`, {
    username: process.env.MQTT_USERNAME, password: process.env.MQTT_PASSWORD, rejectUnauthorized: true,
    ...(process.env.MQTT_CA_PATH ? { ca: readFileSync(process.env.MQTT_CA_PATH) } : {}),
  });
}
async function send(body: EncoderInput, expectOutOfOrder = false) {
  if (client) {
    await client.publishAsync(process.env.MQTT_ENCODER_TOPIC ?? 'drobot/esp32/encoder', JSON.stringify(body), { qos: 1, retain: false });
  } else {
    const response = await fetch(`${base}/api/odometry`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key! }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    if (expectOutOfOrder && response.status === 409) {
      console.log('[MÔ PHỎNG] Đúng dự kiến: Backend từ chối gói đến muộn (409).');
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    if (expectOutOfOrder) throw new Error('Backend không từ chối gói sai thứ tự như dự kiến.');
  }
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let stopped = false;
process.once('SIGINT', () => { stopped = true; client?.end(true); });
let stream = `sim_${randomUUID()}`, sequence = 0, left = 0, right = 0;
let previous: EncoderInput | undefined;
let delayed: EncoderInput | undefined;
// Ticks scale with dt so physical speed remains the same at 5..20 Hz.
const cases: [string, number, number][] = [
  ['Đi thẳng', 200, 200], ['Rẽ trái', 100, 300], ['Rẽ phải', 300, 100],
  ['Quay tại chỗ', -200, 200], ['Đi lùi', -200, -200], ['Dừng', 0, 0],
];
try {
  for (const [name, l, r] of cases) {
    console.log(`[MÔ PHỎNG] ${name}`);
    for (let i = 0; i < hz * 4 && !stopped; i++) {
      left += l / hz; right += r / hz;
      const body: EncoderInput = { device_id: deviceId, session_id: stream, sequence: sequence++, timestamp: new Date().toISOString(), encoder_left: Math.round(left), encoder_right: Math.round(right), source: 'simulator' };
      // Hold one previously unseen sequence, then deliver it after a newer sequence.
      if (sequence === 20) delayed = body;
      else await send(body);
      if (sequence === 10) { console.log('[MÔ PHỎNG] Gửi trùng cùng sequence (không tích phân lần hai)'); await send(body); }
      if (sequence === 15 && previous) { console.log('[MÔ PHỎNG] Gói cũ đã lưu: deduplicate'); await send(previous); }
      if (sequence === 21 && delayed) {
        console.log('[MÔ PHỎNG] Gói chưa từng lưu đến sai thứ tự; HTTP 409 được mong đợi (MQTT: xem log Node-RED).');
        await send(delayed, true); delayed = undefined;
      }
      previous = body;
      await wait(1000 / hz);
    }
    if (stopped) break;
  }
  if (!stopped) {
    console.log('[MÔ PHỎNG] Ngừng gửi 4 giây (HTTP: giả lập im lặng; MQTT: ngắt broker thật).');
    if (client) await client.endAsync();
    await wait(4000);
    if (client && !stopped) { client.reconnect(); await new Promise<void>(resolve => client!.once('connect', () => resolve())); }
    if (!stopped) {
      // First sample after gap: keep pose, discard unknown motion.
      await send({ device_id: deviceId, session_id: stream, sequence: sequence++, timestamp: new Date().toISOString(), encoder_left: Math.round(left + 500), encoder_right: Math.round(right + 500), source: 'simulator' });
      await wait(1000 / hz);
      console.log('[MÔ PHỎNG] Reboot: stream mới, sequence và ticks về 0.');
      stream = `sim_${randomUUID()}`; sequence = 0; left = 0; right = 0;
      for (let i = 0; i < hz * 3 && !stopped; i++) {
        await send({ device_id: deviceId, session_id: stream, sequence: sequence++, timestamp: new Date().toISOString(), encoder_left: Math.round(left), encoder_right: Math.round(right), source: 'simulator' });
        left += 200 / hz; right += 200 / hz; await wait(1000 / hz);
      }
    }
  }
} finally { await client?.endAsync(); }
console.log('[MÔ PHỎNG] Hoàn tất. Xem lại các phiên đã lưu; Ctrl+R để kiểm tra khôi phục.');
