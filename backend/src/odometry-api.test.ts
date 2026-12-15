import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { createServer } from 'node:net';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { testDatabase } from './test-database.js';
import type { RobotConfig } from './odometry.js';

test('HTTP auth, Socket.IO post-commit events, deduplication and saved history', { timeout: 40_000 }, async t => {
  const { prisma, directory, url } = await testDatabase();
  const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const origin = 'http://localhost:5173', base = `http://127.0.0.1:${port}`;
  const key = 'test-api-key-not-real-12345', password = 'test-password-not-real-12345';
  const salt = randomBytes(16);
  const hash = `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 64).toString('base64url')}`;
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, DATABASE_URL: url, API_KEY: key, AUTH_USERNAME: 'testadmin', AUTH_PASSWORD_HASH: hash,
      AUTH_COOKIE_SECURE: 'false', ROBOT_TRANSPORT: 'http', SERVER_DATA_MODE: 'false', ROBOT_CONTROL_KEY: '', PORT: String(port), HOST: '127.0.0.1', FRONTEND_ORIGIN: origin }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', chunk => { output += String(chunk); });
  child.stderr?.on('data', chunk => { output += String(chunk); });
  t.after(async () => {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => child.once('exit', () => resolve()));
    await prisma.$disconnect(); await rm(directory, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch { /* booting */ }
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready, output);
  for (const path of ['/api/odometry/latest?deviceId=SIM_TEST', '/api/odometry/history?sessionId=x', '/api/odometry/sessions?deviceId=SIM_TEST', '/api/odometry/devices', '/api/telemetry/latest', '/api/robot-http/sources', '/api/robot-http/latest?deviceId=ROBOT_TEST', '/api/robot-http/history?deviceId=ROBOT_TEST', '/api/robot-control/status?deviceId=ROBOT_TEST', '/api/server/status', '/api/server/capabilities']) {
    assert.equal((await fetch(base + path)).status, 401, path);
  }
  const unauthenticated = io(base, { transports: ['websocket'], reconnection: false });
  t.after(() => unauthenticated.disconnect());
  const refusal = await new Promise<string>(resolve => unauthenticated.once('connect_error', error => resolve(error.message)));
  assert.equal(refusal, 'UNAUTHORIZED');
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'testadmin', password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  assert.deepEqual(await (await fetch(`${base}/api/server/capabilities`, { headers: { cookie } })).json(), { motionEnabled: true });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const httpConfig = { deviceId: 'ROBOT_HTTP_TEST', host: '10.0.0.50', enabled: false };
  assert.equal((await post('/api/robot-http/sources', httpConfig)).status, 401);
  assert.equal((await post('/api/robot-http/sources', httpConfig, { cookie })).status, 403);
  assert.equal((await post('/api/robot-http/sources', { ...httpConfig, host: '127.0.0.1' }, { cookie, origin })).status, 400);
  assert.equal((await post('/api/robot-http/sources', httpConfig, { cookie, origin })).status, 200);
  assert.equal((await post('/api/robot-http/odometry', { deviceId: httpConfig.deviceId, enabled: true })).status, 401);
  assert.equal((await post('/api/robot-http/odometry', { deviceId: httpConfig.deviceId, enabled: true }, { cookie })).status, 403);
  assert.equal((await post('/api/robot-http/odometry', { deviceId: httpConfig.deviceId, enabled: true }, { cookie, origin })).status, 409, 'No physical calibration is guessed');
  const httpSources = await (await fetch(`${base}/api/robot-http/sources`, { headers: { cookie } })).json() as { data: { host: string; enabled: boolean }[] };
  assert.equal(httpSources.data[0]!.host, '10.0.0.50'); assert.equal(httpSources.data[0]!.enabled, false);
  assert.equal((await prisma.robotSensorSnapshot.count()), 0, 'Disabled HTTP source never polls a real LAN device in tests');
  const config: RobotConfig = { wheelRadiusLeft: 0.05, wheelRadiusRight: 0.05, wheelBase: 0.3, ticksPerWheelRevolution: 1000, encoderSignLeft: 1, encoderSignRight: 1, maxWheelSpeed: 2, maxGapMs: 2000, disconnectMs: 3000 };
  assert.equal((await post('/api/odometry/config', { deviceId: 'SIM_TEST', config }, { cookie })).status, 403);
  assert.equal((await post('/api/odometry/config', { deviceId: 'SIM_TEST', config }, { cookie, origin })).status, 200);
  const socket = io(base, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
  t.after(() => socket.disconnect());
  await new Promise<void>((resolve, reject) => { socket.once('connect', () => resolve()); socket.once('connect_error', reject); });
  const forbidden = await new Promise<{ ok: boolean; error: string }>(resolve => socket.emit('robot:control:arm', { deviceId: 'ROBOT_TEST' }, resolve));
  assert.equal(forbidden.ok, false); assert.match(forbidden.error, /Origin/);
  const events: { id: number }[] = [];
  socket.on('odometry:new', row => events.push(row as { id: number }));
  const packet = { device_id: 'SIM_TEST', session_id: 'boot1', timestamp: new Date(Date.now() - 1000).toISOString(), sequence: 0, encoder_left: 100, encoder_right: 100, source: 'simulator' };
  assert.equal((await post('/api/odometry', packet)).status, 401);
  assert.equal((await post('/api/odometry', { ...packet, encoder_left: 'bad' }, { 'x-api-key': key })).status, 400);
  const first = await post('/api/odometry', packet, { 'x-api-key': key }); assert.equal(first.status, 201);
  const firstData = await first.json() as { data: { id: number; sessionId: string; pose: { x: number; integrated: boolean } } };
  assert.equal(firstData.data.pose.integrated, false);
  assert.ok(await prisma.encoderSample.findUnique({ where: { id: firstData.data.id } }), 'event payload is already committed');
  assert.equal((await post('/api/odometry', packet, { 'x-api-key': key })).status, 200);
  const second = await post('/api/odometry', { ...packet, sequence: 1, timestamp: new Date(Date.parse(packet.timestamp) + 100).toISOString(), encoder_left: 110, encoder_right: 110 }, { 'x-api-key': key });
  assert.equal(second.status, 201);
  const secondData = await second.json() as { data: { pose: { x: number } } };
  assert.ok(secondData.data.pose.x > 0);
  const history = await fetch(`${base}/api/odometry/history?sessionId=${firstData.data.sessionId}`, { headers: { cookie } });
  assert.equal(history.status, 200);
  const saved = await history.json() as { data: { pose: { x: number } }[] }; assert.equal(saved.data.length, 2);
  assert.equal(saved.data[1]!.pose.x, secondData.data.pose.x);
  const latest = await (await fetch(`${base}/api/odometry/latest?deviceId=SIM_TEST`, { headers: { cookie } })).json() as { data: { pose: { x: number } } };
  assert.equal(latest.data.pose.x, secondData.data.pose.x);
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(events.length, 2, 'duplicates/invalid packets emit no new pose');
  const rateStarted = Date.now();
  for (let i = 0; i < 40; i++) {
    const waitMs = rateStarted + i * 50 - Date.now();
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    const result = await post('/api/odometry', { ...packet, sequence: i + 2, timestamp: new Date().toISOString(), encoder_left: 120 + i * 10, encoder_right: 120 + i * 10 }, { 'x-api-key': key });
    assert.equal(result.status, 201);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await prisma.encoderSample.count(), 42);
  assert.equal(events.length, 42, '20 Hz smoke test: one event per committed sample');
  t.diagnostic(`20 Hz smoke test: 40 packets saved, elapsed ${Date.now() - rateStarted} ms; not a sustained hardware benchmark.`);
  // The existing environmental endpoint still uses the same key and stores readings independently.
  assert.equal((await post('/api/telemetry', { device_id: 'TEST_ENV', temperature: 25, humidity: 60 }, { 'x-api-key': key })).status, 201);
  assert.equal(await prisma.sensorReading.count(), 1);
  assert.equal((await post('/api/odometry/config', { deviceId: httpConfig.deviceId, config }, { cookie, origin })).status, 200);
  assert.equal((await post('/api/robot-http/odometry', { deviceId: httpConfig.deviceId, enabled: true }, { cookie, origin })).status, 200);
  const blockedMix = await post('/api/odometry', { ...packet, device_id: httpConfig.deviceId, session_id: 'external_cannot_replace_http' }, { 'x-api-key': key });
  assert.equal(blockedMix.status, 409, 'API key cannot mix another stream into the HTTP-bound robot');
  assert.equal(await prisma.encoderSample.count({ where: { deviceId: httpConfig.deviceId } }), 0, 'Disabled source never contacts hardware or fabricates samples');
  const disconnected = new Promise<void>(resolve => socket.once('disconnect', () => resolve()));
  assert.equal((await post('/api/auth/logout', {}, { cookie, origin })).status, 200);
  await disconnected;
  assert.equal((await fetch(`${base}/api/odometry/devices`, { headers: { cookie } })).status, 401);
});
