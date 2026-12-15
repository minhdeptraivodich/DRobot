import { get } from 'node:http';
import { isIP } from 'node:net';
import { z } from 'zod';
import { deviceIdSchema } from './validation.js';

export class RobotHttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function privateIPv4(host: string) {
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}
export const gasThresholdSchema = z.number().int().min(200).max(4000);
export const robotHttpConfigSchema = z.object({
  deviceId: deviceIdSchema,
  host: z.string().trim().refine(privateIPv4, 'Chỉ chấp nhận IPv4 mạng LAN riêng; không nhập URL hoặc /cmd.'),
  port: z.number().int().min(1).max(65535).default(80),
  intervalMs: z.number().int().min(200).max(5000).default(500),
  gasThreshold: gasThresholdSchema.default(1600),
  enabled: z.boolean().default(true),
}).strict();
export type RobotHttpConfig = z.infer<typeof robotHttpConfigSchema>;
export const robotMqttSourceSchema = robotHttpConfigSchema.omit({ host: true, port: true });

const nullableNumber = (min: number, max: number) => z.number().finite().min(min).max(max).nullable().default(null);
const ticks = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
export const robotSensorsSchema = z.object({
  dht_ok: z.boolean(),
  temperature_c: nullableNumber(-40, 125),
  humidity_pct: nullableNumber(0, 100),
  mq2_sampled: z.boolean(),
  mq2_raw: z.number().int().min(0).max(4095),
  mq2_adc_voltage: nullableNumber(0, 10),
  mq2_ao_voltage: nullableNumber(0, 100),
  mq2_alarm: z.boolean().optional(),
  battery_enabled: z.boolean().default(false),
  battery_valid: z.boolean().default(false),
  battery_voltage: nullableNumber(0, 100),
  battery_percent: nullableNumber(0, 100),
  enc_left: ticks,
  enc_right: ticks,
  direction: z.enum(['F', 'B', 'L', 'R', 'S']).nullable().default(null),
  speed: z.number().int().min(0).max(255).nullable().default(null),
  pwm_left: z.number().int().min(-255).max(255).nullable().default(null),
  pwm_right: z.number().int().min(-255).max(255).nullable().default(null),
  balance_trim: nullableNumber(-30, 30),
  balance_enabled: z.boolean().nullable().default(null),
  wifi_rssi_dbm: z.number().int().min(-127).max(0).nullable().default(null),
  uptime_ms: z.number().int().min(0).max(4_294_967_295),
  boot_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).nullable().default(null),
  encoder_epoch: z.number().int().min(0).max(4_294_967_295).nullable().default(null),
  control_protocol: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).nullable().default(null),
  web_control_seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
}).superRefine((p, ctx) => {
  if (p.dht_ok && (p.temperature_c === null || p.humidity_pct === null)) {
    ctx.addIssue({ code: 'custom', message: 'DHT báo OK nhưng không có nhiệt độ/độ ẩm hợp lệ.' });
  }
  if (p.battery_valid && p.battery_enabled && (p.battery_voltage === null || p.battery_percent === null)) {
    ctx.addIssue({ code: 'custom', message: 'Pin báo hợp lệ nhưng thiếu điện áp/phần trăm.' });
  }
});
export type RobotSensors = z.infer<typeof robotSensorsSchema>;

// http.get uses no HTTP proxy environment and never follows redirects. The path is
// fixed in code; this collector cannot call the motor command endpoint.
export function readRobotSensors(host: string, port: number, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = get({ hostname: host, port, path: '/sensors', signal,
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Connection: 'close' } }, res => {
      if (res.statusCode !== 200) {
        res.resume(); reject(new Error(`Robot trả HTTP ${res.statusCode}; chỉ chấp nhận GET /sensors HTTP 200.`)); return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 65_536) { req.destroy(new Error('Phản hồi /sensors vượt 64 KB.')); return; }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown); }
        catch { reject(new Error('Robot không trả JSON hợp lệ tại /sensors.')); }
      });
    });
    // Total wall-clock deadline, including connection, headers, slow body and body validation.
    const timeout = setTimeout(() => req.destroy(new Error('Hết thời gian chờ /sensors (2500 ms). Kiểm tra IP, Wi-Fi hoặc cách ly mạng LAN.')), 2500);
    req.once('close', () => clearTimeout(timeout));
    req.once('error', reject);
  });
}

export function gasState(active: boolean, high: number, raw: number | null, threshold: number) {
  if (raw === null) return { active, high: 0 };
  if (raw >= threshold) return { active: active || high + 1 >= 2, high: Math.min(2, high + 1) };
  return { active: raw < threshold - 150 ? false : active, high: 0 };
}
