import { booleanFields, numericFields } from './telemetry.mjs';

export const sensorFields = [
  ...numericFields, ...booleanFields, 'mq2_ao_voltage', 'mq2_threshold',
  'battery_valid', 'battery_voltage', 'battery_percent', 'delta_left', 'delta_right',
];
export const sensorHeader = ['timestamp_utc', ...sensorFields].join(',');
const format = value => typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ? String(value) : '';

export function sensorCsv(rows, { startedAt, endedAt }) {
  if (!Array.isArray(rows) || rows.length > 100_000) throw new Error('Danh sách mẫu cảm biến không hợp lệ.');
  const start = Date.parse(startedAt), end = Date.parse(endedAt);
  const sorted = rows.map(row => ({ row, time: Date.parse(row?.time) }))
    .filter(({ time }) => Number.isFinite(time) && time >= start && time <= end)
    .sort((a, b) => a.time - b.time);
  return { count: sorted.length, csv: `\uFEFF${sensorHeader}\r\n` + sorted.map(({ row, time }) =>
    `${new Date(time).toISOString()},${sensorFields.map(field => format(row[field])).join(',')}\r\n`).join('') };
}
