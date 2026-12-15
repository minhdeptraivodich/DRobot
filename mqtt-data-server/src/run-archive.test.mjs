import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRunArchive, runArchiveSource } from './run-archive.mjs';
import { createMonitorHttp } from './server.mjs';

test('CSV archive retries incomplete exports, catches up, and permanently deletes only copies', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drobot-csv-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const deviceId = 'ROBOT_01', token = randomBytes(32).toString('base64url');
  const source = runArchiveSource({ RUN_ARCHIVE_TOKEN: token });
  assert.throws(() => runArchiveSource({ RUN_ARCHIVE_TOKEN: token, RUN_ARCHIVE_SOURCE_URL: 'http://192.168.0.1' }));
  const run = { id: 'run-a', deviceId, status: 'succeeded', startedAt: '2026-11-28T03:00:00.000Z',
    endedAt: '2026-11-28T03:01:00.000Z', count: 1, meanCte: 0.11, rmse: 0.22, duration: 60 };
  const next = { ...run, id: 'run-b', status: 'cancelled' };
  const csv = '\uFEFFtime_s,cte_m\r\n0.5,0.22\r\n';
  let complete = false, downloads = 0;
  const fetcher = async (url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(url.searchParams.get('deviceId'), deviceId);
    if (url.pathname.endsWith('/csv')) {
      downloads++;
      const body = new ReadableStream({ start(stream) {
        const bytes = Buffer.from(complete ? csv : csv.split('0.5')[0]);
        stream.enqueue(bytes.subarray(0, 1)); stream.enqueue(bytes.subarray(1)); stream.close();
      } });
      return new Response(body, { headers: { 'Content-Type': 'text/csv' } });
    }
    const afterId = url.searchParams.get('afterId') || '';
    return Response.json({ data: [run, next].filter(row => row.id > afterId) });
  };
  const archiveOptions = { directory, deviceId, source, fetcher };
  const archive = await createRunArchive(archiveOptions);
  await archive.sync();
  assert.match(archive.list(1).error, /thiếu dòng/);
  assert.equal(archive.list(1).total, 0);
  complete = true;
  await archive.sync();
  assert.equal(archive.list(1).bytes, Buffer.byteLength(csv) * 2);
  assert.deepEqual(archive.list(1).items.map(item => item.id), ['run-b', 'run-a']);

  const username = 'fixture', password = 'fixture-only-password', salt = randomBytes(16);
  const server = createMonitorHttp({ username, salt, expected: scryptSync(password, salt, 64) }, {}, {}, archive);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/runs`;
    const auth = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
    const deletion = { 'X-Run-Archive-Action': 'delete' };
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base + '/run-a', { method: 'DELETE', headers: deletion })).status, 401);
    assert.equal((await fetch(base + '/run-a', { method: 'DELETE', headers: auth })).status, 403);
    assert.equal((await fetch(base + '/run-a', { method: 'DELETE',
      headers: { ...auth, ...deletion, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    const preview = await (await fetch(base + '/run-a/preview', { headers: auth })).json();
    assert.deepEqual(preview.columns, ['time_s', 'cte_m']);
    assert.deepEqual(preview.rows, [['0.5', '0.22']]);
    const file = await fetch(base + '/run-a/csv', { headers: auth });
    assert.equal(file.headers.get('Content-Disposition'), 'attachment; filename="trajectory-run-a.csv"');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(csv));
    assert.equal((await fetch(base + '/run-a', { method: 'DELETE', headers: { ...auth, ...deletion } })).status, 204);
    assert.equal((await fetch(base + '/run-a/csv', { headers: auth })).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); }

  const restarted = await createRunArchive(archiveOptions);
  await restarted.sync();
  assert.equal(restarted.list(1).total, 1);
  // Simulate a reset checkpoint; the tombstone must still prevent re-downloading.
  await rm(join(directory, `.sync-${deviceId}.json`));
  const reset = await createRunArchive(archiveOptions);
  await reset.sync();
  assert.equal(reset.list(1).total, 1);
  assert.equal(reset.get('run-a'), undefined);
  assert.equal(downloads, 3);
});

test('archives per-run sensor CSV independently, filters time bounds, and resumes across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drobot-sensors-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const deviceId = 'ROBOT_01', source = { origin: 'http://127.0.0.1:3001', token: randomBytes(32).toString('base64url') };
  const startedAt = '2025-01-01T12:00:00.000Z', endedAt = '2025-01-01T12:00:02.000Z';
  const run = { id: 'legacy', deviceId, status: 'succeeded', startedAt, endedAt, count: 1 };
  const fallbackRun = { ...run, id: 'mqtt-only', endedAt: '2025-01-01T12:00:03.000Z' };
  let queried = 0, fallbackQueries = 0, down = true;
  const fetcher = async url => {
    if (url.pathname.endsWith('/sensors')) {
      queried++;
      if (down) return new Response(null, { status: 404 });
      return Response.json({ next: null, data: url.pathname.includes('mqtt-only') ? [] : [
        { time: endedAt, temperature_c: 23.5, mq2_sampled: true, mq2_raw: 105 },
        { time: startedAt, temperature_c: null, mq2_sampled: false },
        { time: '2025-01-01T12:00:02.001Z', temperature_c: 99 },
      ] });
    }
    if (url.pathname.endsWith('/csv')) return new Response('time_s,cte_m\r\n0,0\r\n', { headers: { 'Content-Type': 'text/csv' } });
    return Response.json({ data: url.searchParams.has('afterId') ? [] : [run, fallbackRun] });
  };
  const options = { directory, deviceId, source, fetcher, async readRunTelemetry(start, end) {
    fallbackQueries++;
    assert.equal(end, fallbackRun.endedAt);
    return [{ time: start, humidity_pct: 64, omega_L: 1.5 }];
  } };
  const original = await createRunArchive(options);
  await original.sync();
  assert.equal(original.get(run.id).item.sensorCount, null);
  assert.equal(original.list(1).total, 2);
  down = false;
  const upgraded = await createRunArchive(options);
  await upgraded.sync();
  const preview = await upgraded.preview(run.id, 'sensors');
  assert.equal(preview.run.sensorCount, 2);
  const value = (row, key) => preview.rows[row][preview.columns.indexOf(key)];
  assert.equal(value(0, 'timestamp_utc'), startedAt);
  assert.equal(value(0, 'temperature_c'), '');
  assert.equal(value(0, 'mq2_sampled'), 'false');
  assert.equal(value(1, 'temperature_c'), '23.5');
  assert.equal(value(1, 'mq2_raw'), '105');
  assert.equal(await upgraded.delete(fallbackRun.id), true);
  const restarted = await createRunArchive(options);
  await restarted.sync();
  assert.equal(restarted.get(run.id, 'sensors').item.sensorCount, 2);
  assert.equal(restarted.get(fallbackRun.id, 'sensors'), undefined);
  assert.equal(queried, 4);
  assert.equal(fallbackQueries, 1);
});
