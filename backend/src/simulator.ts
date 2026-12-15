import 'dotenv/config';

const url = process.env.SIM_SERVER_URL ?? 'http://localhost:3001/api/telemetry';
const apiKey = process.env.API_KEY;
const deviceId = process.env.SIM_DEVICE_ID ?? 'SIM_ESP32_01';
const interval = Number(process.env.SIM_INTERVAL_MS ?? 5000);
if (!apiKey || apiKey.length < 16) throw new Error('Thiếu API_KEY trong backend/.env.');
if (!Number.isInteger(interval) || interval < 1000) throw new Error('SIM_INTERVAL_MS phải >= 1000.');

let temperature = 27.5;
let humidity = 59;
let busy = false;
async function send() {
  if (busy) return;
  busy = true;
  try {
    temperature = Math.min(34, Math.max(21, temperature + (Math.random() - 0.5) * 0.7));
    humidity = Math.min(80, Math.max(35, humidity + (Math.random() - 0.5) * 1.6));
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey! },
      body: JSON.stringify({ device_id: deviceId, temperature: +temperature.toFixed(1),
        humidity: +humidity.toFixed(1), source: 'simulator' }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
    console.log(`[MÔ PHỎNG] ${new Date().toLocaleTimeString()} ${deviceId} ${temperature.toFixed(1)} °C / ${humidity.toFixed(1)} %RH`);
  } catch (error) {
    console.error('[MÔ PHỎNG] Gửi thất bại:', error);
  } finally {
    busy = false;
  }
}

console.log(`Đang mô phỏng ${deviceId} mỗi ${interval / 1000} giây. Nhấn Ctrl+C để dừng.`);
void send();
const timer = setInterval(() => void send(), interval);
process.once('SIGINT', () => { clearInterval(timer); process.exit(0); });
