import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { dashboardOrigins, mountDataDashboard, serverOverview } from './data-dashboard.js';
import { testDatabase } from './test-database.js';

async function listen(t: TestContext, app: express.Express) {
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

test('data server includes its local browser origins, even with an older .env allowlist', () => {
  const configured = 'https://robot.example.com, http://localhost:5173';
  assert.deepEqual(dashboardOrigins(configured, true, 3001), [
    'https://robot.example.com', 'http://localhost:5173', 'http://127.0.0.1:3001', 'http://localhost:3001',
  ]);
  assert.deepEqual(dashboardOrigins(configured, false, 3001), ['https://robot.example.com', 'http://localhost:5173']);
});

test('data Dashboard serves only its index and allowed built assets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drobot-dist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'assets'));
  await Promise.all([
    writeFile(join(dir, 'index.html'), '<!doctype html><title>Robot Dashboard</title>'),
    writeFile(join(dir, 'assets', 'index-fixture.js'), 'console.log("dashboard")'),
    writeFile(join(dir, 'assets', 'index-fixture.js.map'), 'private-source-map'),
    writeFile(join(dir, '.env'), 'private-not-for-web'),
    writeFile(join(dir, 'assets', 'fixture.db'), 'private-database'),
  ]);
  const app = express();
  mountDataDashboard(app, dir);
  const base = await listen(t, app);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Robot Dashboard/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${base}/assets/index-fixture.js`)).status, 200);
  for (const path of ['/api/missing', '/.env', '/backend/prisma/dev.db', '/assets/', '/assets/fixture.db', '/assets/index-fixture.js.map', '/assets/missing.js']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
});

test('server overview shows database totals and source state without exposing source IPs or secrets', async t => {
  const { prisma, directory } = await testDatabase();
  t.after(async () => { await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await prisma.robotHttpSource.create({ data: {
    deviceId: 'MQTT_FIXTURE', enabled: true, host: 'mqtt:MQTT_FIXTURE', intervalMs: 200, lastReadingAt: new Date(),
  } });
  await prisma.trajectoryRun.create({ data: { deviceId: 'MQTT_FIXTURE', status: 'succeeded', definition: '{}' } });
  const app = express();
  app.get('/api/server/status', serverOverview(prisma, { dataOnly: true, transport: 'mqtt', brokerReady: () => true }));
  const base = await listen(t, app);
  const data = await (await fetch(`${base}/api/server/status`)).json() as Record<string, unknown>;
  assert.equal(data.mode, 'data-server');
  assert.equal(data.motionEnabled, false);
  assert.equal(data.mqttReady, true);
  assert.deepEqual(data.totals, { environment: 0, snapshots: 0, runs: 1, samples: 0 });
  assert.equal((data.sources as Record<string, unknown>[])[0]?.status, 'receiving');
  assert.equal((data.sources as Record<string, unknown>[])[0]?.host, undefined);
});
