import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { validId } from './telemetry.mjs';
import { sensorCsv, sensorHeader } from './run-sensors.mjs';

const runId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(id);
const statuses = new Set(['succeeded', 'cancelled', 'failed', 'interrupted', 'stop-unconfirmed']);
const maxBytes = 32 * 1024 * 1024;
const tokenFormat = /^[A-Za-z0-9_-]{43,128}$/;
const numberOrNull = n => typeof n === 'number' && Number.isFinite(n) ? n : null;
const marker = run => ({ endedAt: run.endedAt, id: run.id });
const later = (next, current) => !current || next.endedAt > current.endedAt ||
  (next.endedAt === current.endedAt && next.id > current.id);
const iso = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

async function optional(action) {
  try { return await action(); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}
async function exists(path) {
  return await optional(async () => { await access(path); return true; }) ?? false;
}
async function atomicJson(path, value) {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx' });
    await rename(temporary, path);
  } finally { await optional(() => unlink(temporary)); }
}
function metadata(row) {
  if (!row || !runId(row.id) || !validId(row.deviceId) || !statuses.has(row.status) || !iso(row.startedAt) ||
      !iso(row.endedAt) || !Number.isInteger(row.count) || row.count < 1 || row.count > 100_000) {
    throw new Error('Metadata lượt chạy không hợp lệ.');
  }
  return { id: row.id, deviceId: row.deviceId, status: row.status, startedAt: row.startedAt, endedAt: row.endedAt,
    count: row.count, duration: numberOrNull(row.duration), meanCte: numberOrNull(row.meanCte), rmse: numberOrNull(row.rmse) };
}

export function runArchiveSource(env) {
  if (!env.RUN_ARCHIVE_SOURCE_URL && !env.RUN_ARCHIVE_TOKEN) return undefined;
  const url = new URL(env.RUN_ARCHIVE_SOURCE_URL || 'http://127.0.0.1:3001');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' ||
      url.username || url.password || url.search || url.hash || !tokenFormat.test(env.RUN_ARCHIVE_TOKEN ?? '')) {
    throw new Error('Lưu CSV cần RUN_ARCHIVE_SOURCE_URL trên 127.0.0.1 và RUN_ARCHIVE_TOKEN hợp lệ.');
  }
  return { origin: url.origin, token: env.RUN_ARCHIVE_TOKEN };
}

export async function createRunArchive({ directory, deviceId, source, fetcher = fetch, readRunTelemetry, intervalMs = 5000 }) {
  if (!validId(deviceId)) throw new Error('Mã robot của kho CSV không hợp lệ.');
  const deleted = join(directory, '.deleted');
  await mkdir(deleted, { recursive: true });
  const catalog = new Map();
  const base = id => join(directory, id);
  const csvPath = id => join(base(id), 'run.csv');
  const sensorsPath = id => join(base(id), 'sensors.csv');
  const sensorRetries = new Map();
  const tombstone = id => join(deleted, `${id}.json`);
  const checkpoint = join(directory, `.sync-${deviceId}.json`);
  async function removeFiles(id) {
    await optional(() => unlink(csvPath(id)));
    await optional(() => unlink(sensorsPath(id)));
    await optional(() => unlink(join(base(id), 'meta.json')));
    try { await rmdir(base(id)); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e; }
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !runId(entry.name)) continue;
    if (await exists(tombstone(entry.name))) { await removeFiles(entry.name); continue; }
    const data = await optional(() => readFile(join(base(entry.name), 'meta.json'), 'utf8'));
    if (!data || !await exists(csvPath(entry.name))) continue;
    const row = JSON.parse(data), run = metadata(row);
    if (run.id === entry.name && run.deviceId === deviceId && Number.isSafeInteger(row.bytes) && row.bytes >= 0) {
      const sensorData = await optional(() => readFile(sensorsPath(run.id), 'utf8'));
      const sensorReady = sensorData?.startsWith(`\uFEFF${sensorHeader}\r\n`);
      catalog.set(run.id, { ...run, bytes: row.bytes, sensorCount: sensorReady ? (sensorData.match(/\n/g)?.length ?? 1) - 1 : null,
        sensorBytes: sensorReady ? Buffer.byteLength(sensorData) : 0 });
    }
  }
  let cursor, syncing, timer, lastSync = null, error = null;
  const saved = await optional(() => readFile(checkpoint, 'utf8'));
  if (saved) {
    const state = JSON.parse(saved);
    if (state.origin === source?.origin && runId(state.cursor?.id) && iso(state.cursor?.endedAt)) cursor = state.cursor;
  }
  async function request(path, query, accept) {
    const url = new URL(`/internal/run-archive${path}`, source.origin);
    url.search = new URLSearchParams(query).toString();
    const res = await fetcher(url, { headers: { Authorization: `Bearer ${source.token}`, Accept: accept },
      redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { await res.body?.cancel(); throw new Error(`Backend cổng điều khiển chưa trả được CSV (HTTP ${res.status}).`); }
    return res;
  }
  async function store(run) {
    if (catalog.has(run.id) || await exists(tombstone(run.id))) return;
    const response = await request(`/runs/${run.id}/csv`, { deviceId }, 'text/csv');
    if (!response.body || !/^text\/csv\b/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel(); throw new Error('Backend không trả định dạng CSV.');
    }
    const temp = await mkdtemp(join(directory, '.incoming-'));
    const temporaryCsv = join(temp, 'run.csv'), temporaryMeta = join(temp, 'meta.json');
    try {
      let bytes = 0, lines = 0, head = Buffer.alloc(0);
      const limit = new Transform({
        transform(chunk, _encoding, cb) {
          bytes += chunk.length;
          if (bytes > maxBytes) { cb(new Error('Một file CSV vượt 32 MiB.')); return; }
          if (head.length < 20) head = Buffer.concat([head, chunk.subarray(0, 20 - head.length)]);
          for (const ch of chunk) if (ch === 10) lines++;
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporaryCsv, { flags: 'wx' }));
      if (!head.toString('utf8').replace(/^\uFEFF/, '').startsWith('time_s,') || lines !== run.count + 1) throw new Error('CSV thiếu dòng hoặc sai định dạng.');
      const item = { ...run, bytes, sensorCount: null, sensorBytes: 0 };
      await writeFile(temporaryMeta, JSON.stringify(item), { flag: 'wx' });
      await rename(temp, base(run.id));
      catalog.set(run.id, item);
    } finally {
      await optional(() => unlink(temporaryCsv)); await optional(() => unlink(temporaryMeta)); await optional(() => rmdir(temp));
    }
  }
  async function pull() {
    const response = await request('/runs', { deviceId, ...(cursor ? { afterEndedAt: cursor.endedAt, afterId: cursor.id } : {}) }, 'application/json');
    const body = await response.json();
    if (!Array.isArray(body.data) || body.data.length > 10) throw new Error('Danh sách lượt chạy không hợp lệ.');
    for (const item of body.data) {
      const run = metadata(item);
      if (run.deviceId !== deviceId || !later(run, cursor)) throw new Error('Thứ tự hoặc mã robot trong danh sách không khớp.');
      await store(run);
      const next = marker(run);
      await atomicJson(checkpoint, { origin: source.origin, cursor: next });
      cursor = next;
    }
    lastSync = new Date().toISOString();
  }
  async function saveSensors(run) {
    const rows = [];
    let after = 0;
    for (;;) {
      const response = await request(`/runs/${run.id}/sensors`, { deviceId, after }, 'application/json');
      const page = await response.json();
      if (!Array.isArray(page.data) || page.data.length > 1000 || rows.length + page.data.length > 100_000) {
        throw new Error('Danh sách mẫu cảm biến không hợp lệ.');
      }
      rows.push(...page.data);
      if (page.next === null) break;
      if (page.data.length !== 1000 || !Number.isSafeInteger(page.next) || page.next <= after) {
        throw new Error('Thứ tự mẫu cảm biến không hợp lệ.');
      }
      after = page.next;
    }
    let result = sensorCsv(rows, run);
    if (result.count === 0 && readRunTelemetry) {
      result = sensorCsv(await readRunTelemetry(run.startedAt, run.endedAt), run);
    }
    if (!catalog.has(run.id) || await exists(tombstone(run.id))) return;
    const file = join(directory, `.sensors-${randomBytes(8).toString('hex')}.tmp`);
    try {
      await writeFile(file, result.csv, { flag: 'wx' });
      if (await exists(tombstone(run.id))) return;
      await rename(file, sensorsPath(run.id));
      if (catalog.get(run.id) === run) catalog.set(run.id, { ...run, sensorCount: result.count, sensorBytes: Buffer.byteLength(result.csv) });
    } finally { await optional(() => unlink(file)); }
  }
  async function backfillSensors() {
    const now = Date.now();
    const pending = [...catalog.values()].filter(run => run.sensorCount === null && now >= (sensorRetries.get(run.id) ?? 0)
      && now - Date.parse(run.endedAt) >= 8000).sort((a, b) => later(a, b) ? -1 : 1).slice(0, 6);
    await Promise.all(pending.map(async run => {
      try { await saveSensors(run); sensorRetries.delete(run.id); }
      catch { if (catalog.has(run.id)) sensorRetries.set(run.id, Date.now() + 60_000); }
    }));
  }
  function sync() {
    if (!source) return Promise.resolve();
    if (!syncing) {
      syncing = pull().then(() => { error = null; }).catch(e => {
        error = e instanceof Error && /^(Backend |Danh sách |Thứ tự |CSV |Một file |Metadata )/.test(e.message)
          ? e.message : 'Không đồng bộ được CSV. Kiểm tra Backend, token và thư mục lưu.';
      }).then(backfillSensors).finally(() => { syncing = undefined; });
    }
    return syncing;
  }
  return {
    start() { if (!source || timer) return; void sync(); timer = setInterval(() => void sync(), intervalMs); timer.unref(); },
    async close() { clearInterval(timer); timer = undefined; await syncing; },
    sync,
    list(page) {
      const items = [...catalog.values()].sort((a, b) => later(a, b) ? -1 : 1);
      return { items: items.slice((page - 1) * 30, page * 30), total: items.length, bytes: items.reduce((n, item) => n + item.bytes + item.sensorBytes, 0),
        enabled: !!source, lastSync, error };
    },
    get(id, kind = 'trajectory') {
      const item = runId(id) && catalog.get(id);
      if (!item) return undefined;
      if (kind === 'sensors') return item.sensorCount === null ? undefined : { item, path: sensorsPath(id), bytes: item.sensorBytes };
      return { item, path: csvPath(id), bytes: item.bytes };
    },
    async preview(id, kind = 'trajectory') {
      const file = this.get(id, kind);
      if (!file) return undefined;
      const input = createReadStream(file.path);
      const reader = createInterface({ input, crlfDelay: Infinity });
      const rows = [];
      let header, used;
      try {
        // Scan the whole run so columns that stay empty throughout can be hidden;
        // only the first 60 data rows are returned for display.
        for await (const line of reader) {
          const cells = line.replace(/^\uFEFF/, '').split(',');
          if (!header) { header = cells; used = cells.map(() => false); continue; }
          cells.forEach((value, i) => { if (value !== '') used[i] = true; });
          if (rows.length < 60) rows.push(cells);
        }
      } finally { reader.close(); input.destroy(); }
      if (!header) return { run: file.item, columns: [], rows };
      const keep = header.map((_, i) => used[i]);
      return { run: file.item, columns: header.filter((_, i) => keep[i]), rows: rows.map(row => row.filter((_, i) => keep[i])) };
    },
    async delete(id) {
      if (!runId(id) || !catalog.has(id)) return false;
      // Record the explicit deletion before unlinking, so a retry/backfill
      // cannot resurrect the file after the user removed it.
      await atomicJson(tombstone(id), { deletedAt: new Date().toISOString() });
      await removeFiles(id);
      catalog.delete(id);
      sensorRetries.delete(id);
      return true;
    },
  };
}
