import { z } from 'zod';

export const telemetrySchema = z.object({
  device_id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  temperature: z.number().finite().min(-40).max(125),
  humidity: z.number().finite().min(0).max(100),
  timestamp: z.string().datetime({ offset: true }).optional(),
  source: z.enum(['device', 'simulator']).optional(),
}).strict();

export const deviceIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export function parseDate(value: unknown): Date | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new Error('Ngày giờ phải là chuỗi ISO 8601.');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Ngày giờ không hợp lệ.');
  return date;
}

export function parseFilters(query: Record<string, unknown>) {
  const deviceId = query.deviceId === undefined || query.deviceId === ''
    ? undefined : deviceIdSchema.parse(query.deviceId);
  const from = parseDate(query.from);
  const to = parseDate(query.to);
  if (from && to && from > to) throw new Error('Thời gian bắt đầu phải trước thời gian kết thúc.');
  return { deviceId, from, to };
}

export function parsePositiveInt(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new Error('Tham số phân trang không hợp lệ.');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new Error(`Giá trị phải từ 1 đến ${maximum}.`);
  return parsed;
}
