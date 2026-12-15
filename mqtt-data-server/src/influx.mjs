import { booleanFields, measurement, numericFields, validId } from './telemetry.mjs';

export const ranges = { '15m': ['-15m', '5s'], '1h': ['-1h', '15s'], '24h': ['-24h', '5m'] };

// Influx annotated CSV can contain repeated headers and empty tables.
function csvRows(text) {
  const rows = [];
  let row = [], value = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (ch === ',' || ch === '\n')) {
      row.push(value.replace(/\r$/, '')); value = '';
      if (ch === '\n') { rows.push(row); row = []; }
    } else value += ch;
  }
  if (row.length || value) rows.push([...row, value.replace(/\r$/, '')]);
  return rows;
}

export function parseInfluxCsv(text, expectedDevice) {
  const unique = new Map();
  let header;
  for (const row of csvRows(text)) {
    if (row.includes('_time') && row.includes('device_id')) { header = row; continue; }
    if (!header || row.length !== header.length || row[0]?.startsWith('#')) continue;
    const item = Object.fromEntries(header.map((key, i) => [key, row[i]]));
    if (item.device_id !== expectedDevice || !Number.isFinite(Date.parse(item._time))) continue;
    const data = { time: new Date(item._time).toISOString() };
    for (const field of numericFields) if (item[field] !== undefined && item[field] !== '' && Number.isFinite(Number(item[field]))) data[field] = Number(item[field]);
    for (const field of booleanFields) if (item[field] === 'true' || item[field] === 'false') data[field] = item[field] === 'true';
    unique.set(data.time, { ...unique.get(data.time), ...data });
  }
  return [...unique.values()].sort((a, b) => a.time.localeCompare(b.time));
}

export function makeInflux(config, fetcher = fetch) {
  const { url, org, bucket, token, deviceId } = config;
  if (!validId(bucket) || !validId(deviceId)) throw new Error('Invalid Influx bucket or robot ID.');
  async function request(path, query, body, contentType, accept) {
    const endpoint = new URL(path, url);
    endpoint.search = new URLSearchParams(query).toString();
    const response = await fetcher(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { Authorization: `Token ${token}`, 'Content-Type': contentType, ...(accept ? { Accept: accept } : {}) }, body });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`InfluxDB HTTP ${response.status}`); }
    return response;
  }
  const filter = `|> filter(fn: (r) => r._measurement == "${measurement}" and r.device_id == "${deviceId}")`;
  const pivot = '|> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value") |> group() |> sort(columns: ["_time"])';
  async function readQuery(query) {
    const response = await request('/api/v2/query', { org }, JSON.stringify({ query, type: 'flux', dialect: { header: true, annotations: [] } }),
      'application/json', 'application/csv');
    return parseInfluxCsv(await response.text(), deviceId);
  }
  return {
    async write(lines) {
      await request('/api/v2/write', { org, bucket, precision: 'ms' }, lines.join('\n'), 'text/plain; charset=utf-8');
    },
    async read(range) {
      if (range !== 'latest' && !Object.hasOwn(ranges, range)) throw new Error('Khoảng thời gian không hợp lệ.');
      const [start, every] = range === 'latest' ? ['-30d', '5s'] : ranges[range];
      const query = `from(bucket: "${bucket}") |> range(start: ${start}) ${filter} ${
        range === 'latest' ? '|> last()' : `|> aggregateWindow(every: ${every}, fn: last, createEmpty: false)`} ` +
        '|> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value") |> group() |> sort(columns: ["_time"]) |> limit(n: 500)';
      return readQuery(query);
    },
    async readRun(start, end) {
      const from = Date.parse(start), to = Date.parse(end);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw new Error('Khoảng thời gian lượt chạy không hợp lệ.');
      const begin = new Date(from).toISOString(), stop = new Date(to + 1).toISOString();
      return readQuery(`from(bucket: "${bucket}") |> range(start: ${begin}, stop: ${stop}) ${filter} ${pivot} |> limit(n: 100001)`);
    },
  };
}
