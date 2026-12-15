import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { Server } from 'socket.io';
import { io as clientIo, type Socket as ClientSocket } from 'socket.io-client';
import { testDatabase } from './test-database.js';
import { RobotControlService, bindRobotControl, writeRobotControl, type ControlWriter, type WireCommand } from './robot-control.js';

const KEY = 'unit-control-key-not-real-123456';
const owner = 'test_socket';
async function fixture(t: { after: (fn: () => Promise<void>) => void }, writer?: ControlWriter, key = KEY) {
  const { prisma, directory } = await testDatabase();
  await prisma.robotHttpSource.create({ data: { deviceId: 'ROBOT_TEST', host: '10.0.0.50', port: 80, intervalMs: 500, enabled: true, lastReadingAt: new Date() } });
  const row = await prisma.robotSensorSnapshot.create({ data: {
    deviceId: 'ROBOT_TEST', dhtOk: true, temperature: 22.8, humidity: 43.7,
    mq2Sampled: true, mq2Raw: 273, gasThreshold: 1600, gasActive: false, gasHighSamples: 0,
    batteryEnabled: false, batteryValid: false, encoderLeft: 221, encoderRight: 224,
    deltaLeft: 0, deltaRight: 0, sampleState: 'ok', direction: 'S', pwm: 0, uptimeMs: 1000,
    bootId: 'boot_test', encoderEpoch: 0, controlProtocol: 1, controlSeq: 0,
  } });
  const writes: WireCommand[] = [], events: { room: string; event: string; data: unknown }[] = [];
  const io = { to(room: string) { return { emit(event: string, data: unknown) { events.push({ room, event, data }); } }; } } as unknown as Server;
  let baselineResets = 0;
  const control = new RobotControlService(prisma, io, { async resetBaseline() { baselineResets++; } },
    writer ?? (async (_target, cmd, keyValue) => { assert.equal(keyValue, KEY); writes.push(cmd); return { encoderEpoch: cmd.resetId ? 1 : 0 }; }), key);
  t.after(async () => { await control.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  const drive = (leaseId: string, gesture = 1, sequence = 1) => ({ deviceId: 'ROBOT_TEST', leaseId, gesture, sequence, direction: 'F' as const, pwm: 80 });
  return { prisma, control, writes, events, row, drive, resets: () => baselineResets };
}
async function until(check: () => Promise<boolean> | boolean, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('Timed out waiting for mock control state');
}

test('arm sends STOP only, exclusive owner, release closes old gesture and never exposes key', async t => {
  const f = await fixture(t);
  const lease = await f.control.arm(owner, 'ROBOT_TEST');
  assert.deepEqual(f.writes.map(c => c.direction), ['S']);
  await assert.rejects(() => f.control.arm('other_socket', 'ROBOT_TEST'), /phiên điều khiển/);
  await assert.rejects(() => f.control.drive('other_socket', f.drive(lease.leaseId)), /Phiên/);
  await f.control.drive(owner, f.drive(lease.leaseId));
  await until(() => f.writes.length === 2);
  assert.equal(f.writes[1]!.direction, 'F');
  await f.control.stop(owner, 'ROBOT_TEST');
  assert.equal(f.writes.at(-1)!.direction, 'S');
  assert.ok(f.writes.at(-1)!.seq > f.writes[1]!.seq);
  await assert.rejects(() => f.control.drive(owner, f.drive(lease.leaseId, 1, 2)), /cử chỉ/);
  await f.control.drive(owner, f.drive(lease.leaseId, 2, 3));
  await until(() => f.writes.filter(c => c.direction === 'F').length === 2);
  await f.control.stop(owner, 'ROBOT_TEST', true);
  await assert.rejects(() => f.control.drive(owner, f.drive(lease.leaseId, 3, 4)), /Phiên/);
  assert.equal(JSON.stringify(f.events).includes(KEY), false);
});
test('missing key, old firmware, stale data and gas/missing MQ-2 all block motor commands', async t => {
  const missing = await fixture(t, undefined, '');
  await assert.rejects(() => missing.control.arm(owner, 'ROBOT_TEST'), /ROBOT_CONTROL_KEY/);
  assert.equal(missing.writes.length, 0);
  const f = await fixture(t);
  await f.prisma.robotSensorSnapshot.update({ where: { id: f.row.id }, data: { controlProtocol: null } });
  await assert.rejects(() => f.control.arm(owner, 'ROBOT_TEST'), /sketch/);
  await f.prisma.robotSensorSnapshot.update({ where: { id: f.row.id }, data: { controlProtocol: 1, receivedAt: new Date(Date.now() - 5000) } });
  await assert.rejects(() => f.control.arm(owner, 'ROBOT_TEST'), /dữ liệu robot mới/);
  await f.prisma.robotSensorSnapshot.update({ where: { id: f.row.id }, data: { receivedAt: new Date() } });
  await f.prisma.robotHttpSource.update({ where: { deviceId: 'ROBOT_TEST' }, data: {
    lastError: 'Hết thời gian chờ ESP32 xác nhận qua MQTT.',
  } });
  const status = await f.control.status('ROBOT_TEST');
  assert.equal(status.canArm, false);
  assert.match(status.reason, /ESP32 xác nhận qua MQTT/);
  await assert.rejects(() => f.control.arm(owner, 'ROBOT_TEST'), /ESP32 xác nhận qua MQTT/);
  await f.prisma.robotHttpSource.update({ where: { deviceId: 'ROBOT_TEST' }, data: { lastError: null } });
  await f.prisma.robotHttpSource.update({ where: { deviceId: 'ROBOT_TEST' }, data: { gasActive: true } });
  await assert.rejects(() => f.control.arm(owner, 'ROBOT_TEST'), /MQ-2/);
  await f.prisma.robotHttpSource.update({ where: { deviceId: 'ROBOT_TEST' }, data: { gasActive: false } });
  await f.prisma.robotSensorSnapshot.update({ where: { id: f.row.id }, data: { mq2Sampled: false } });
  await assert.rejects(() => f.control.arm(owner, 'ROBOT_TEST'), /MQ-2/);
  assert.equal(f.writes.length, 0);
});
test('lost heartbeat and socket disconnect revoke owner and request stop; no automatic restart', async t => {
  const f = await fixture(t);
  let lease = await f.control.arm(owner, 'ROBOT_TEST');
  await f.control.drive(owner, f.drive(lease.leaseId));
  await until(() => f.writes.some(c => c.direction === 'F'));
  await until(async () => !(await f.control.status('ROBOT_TEST')).hasOwner);
  assert.equal(f.writes.at(-1)!.direction, 'S');
  const count = f.writes.length;
  await new Promise(resolve => setTimeout(resolve, 250)); assert.equal(f.writes.length, count);
  lease = await f.control.arm(owner, 'ROBOT_TEST');
  await f.control.drive(owner, f.drive(lease.leaseId));
  f.control.disconnect(owner);
  await until(async () => !(await f.control.status('ROBOT_TEST')).hasOwner);
  assert.equal(f.writes.at(-1)!.direction, 'S');
});
test('gas interlock revokes an already moving controller', async t => {
  const f = await fixture(t); const lease = await f.control.arm(owner, 'ROBOT_TEST');
  await f.control.drive(owner, f.drive(lease.leaseId));
  await f.prisma.robotHttpSource.update({ where: { deviceId: 'ROBOT_TEST' }, data: { gasActive: true } });
  await until(async () => !(await f.control.status('ROBOT_TEST')).hasOwner);
  assert.equal(f.writes.at(-1)!.direction, 'S');
});
test('in-flight move is aborted on stop; stale gesture cannot restart it', async t => {
  const writes: WireCommand[] = []; let aborted = false;
  const f = await fixture(t, async (_target, cmd, _key, signal) => {
    writes.push(cmd);
    if (cmd.direction !== 'S') await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted mock request')); }, { once: true });
    });
    return {};
  });
  const lease = await f.control.arm(owner, 'ROBOT_TEST');
  await f.control.drive(owner, f.drive(lease.leaseId)); await until(() => writes.length === 2);
  await f.control.stop(owner, 'ROBOT_TEST'); assert.equal(aborted, true);
  assert.equal(writes.at(-1)!.direction, 'S'); assert.ok(writes.at(-1)!.seq > writes[1]!.seq);
  await assert.rejects(() => f.control.drive(owner, f.drive(lease.leaseId, 1, 2)), /cử chỉ/);
  assert.equal(writes.filter(c => c.direction === 'F').length, 1);
});
test('canceling pending arm never leaves an orphan controller', async t => {
  let calls = 0, aborted = false;
  const f = await fixture(t, async (_target, _cmd, _key, signal) => {
    if (++calls === 1) await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error('arm aborted')); }, { once: true });
    });
    return {};
  });
  const pending = f.control.arm(owner, 'ROBOT_TEST').then(() => false, () => true);
  await until(() => calls === 1);
  await f.control.stop(owner, 'ROBOT_TEST', true);
  assert.equal(await pending, true); assert.equal(aborted, true);
  assert.equal((await f.control.status('ROBOT_TEST')).hasOwner, false);
});
test('reset stops first, requires stationary wheels, preserves history and resets collector baseline', async t => {
  const f = await fixture(t);
  await f.prisma.robotSensorSnapshot.update({ where: { id: f.row.id }, data: { deltaLeft: 1 } });
  await assert.rejects(() => f.control.reset(owner, 'ROBOT_TEST'), /Chỉ reset/);
  assert.equal(f.writes.length, 0);
  await f.prisma.robotSensorSnapshot.update({ where: { id: f.row.id }, data: { deltaLeft: 0 } });
  const count = await f.prisma.robotSensorSnapshot.count();
  const result = await f.control.reset(owner, 'ROBOT_TEST');
  assert.equal(result.encoderEpoch, 1); assert.equal(f.resets(), 1);
  assert.equal(f.writes[0]!.direction, 'S'); assert.ok(f.writes[1]!.resetId);
  assert.equal(await f.prisma.robotSensorSnapshot.count(), count);
  assert.equal((await f.prisma.robotSensorSnapshot.findUniqueOrThrow({ where: { id: f.row.id } })).encoderLeft, 221);
});
test('wire writer uses authenticated POST only, rejects redirects/invalid ack and times out', async t => {
  const calls: { method: string; path: string; key: string | string[] | undefined }[] = [];
  let mode = 'valid';
  const server = createServer((req, res) => {
    calls.push({ method: req.method!, path: req.url!, key: req.headers['x-robot-key'] });
    const chunks: Buffer[] = [];req.on('data', c => chunks.push(c));req.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      if (mode === 'hang') return;
      if (mode === 'redirect') { res.writeHead(302, { location: '/cmd?d=F' }); res.end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: mode !== 'invalid', seq: Number(form.get('seq')), boot_id: 'boot_test', encoder_epoch: 1 }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const target = { host: '127.0.0.1', port: (server.address() as { port: number }).port, bootId: 'boot_test', epoch: 0, seq: 0 };
  const cmd: WireCommand = { seq: 1000, lease: 'test_lease', direction: 'S', pwm: 0 };
  await writeRobotControl(target, cmd, KEY, new AbortController().signal);
  assert.equal((await writeRobotControl(target, { ...cmd, resetId: 'test_reset' }, KEY, new AbortController().signal)).encoderEpoch, 1);
  mode = 'redirect'; await assert.rejects(() => writeRobotControl(target, cmd, KEY, new AbortController().signal), /302/);
  mode = 'invalid'; await assert.rejects(() => writeRobotControl(target, cmd, KEY, new AbortController().signal), /không hợp lệ/);
  mode = 'hang'; await assert.rejects(() => writeRobotControl(target, cmd, KEY, new AbortController().signal), /timeout/);
  assert.ok(calls.every(c => c.method === 'POST' && c.key === KEY && ['/web/control', '/web/encoder/reset'].includes(c.path)));
});

test('control WebSocket accepts allowed Origin; missing/foreign Origin and expired sessions stay blocked', { timeout: 10000 }, async t => {
  const f = await fixture(t), origin = 'http://localhost:5173';
  const savedOrigin = process.env.FRONTEND_ORIGIN;
  process.env.FRONTEND_ORIGIN = origin;
  const http = createServer(), io = new Server(http), clients: ClientSocket[] = [];
  // Isolated authentication fixture only; the production server still requires its session cookie.
  io.use((socket, next) => { socket.data.sessionExpires = Date.now() + 60000; next(); });
  bindRobotControl(io, f.control);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const client of clients) client.disconnect();
    await new Promise<void>(resolve => io.close(() => resolve()));
    if (savedOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
    else process.env.FRONTEND_ORIGIN = savedOrigin;
  });
  const connect = async (transport: 'polling' | 'websocket', header?: string) => {
    const client = clientIo(`http://127.0.0.1:${(http.address() as { port: number }).port}`, {
      transports: [transport], reconnection: false, forceNew: true,
      ...(header ? { extraHeaders: { Origin: header } } : {}),
    });
    clients.push(client);
    await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
    return client;
  };
  const command = (client: ClientSocket, event = 'robot:control:arm', body: object = { deviceId: 'ROBOT_TEST' }) =>
    new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
      client.timeout(1500).emit(event, body, (error: Error | null, ack: { ok: boolean; error?: string }) => error ? reject(error) : resolve(ack));
    });
  // Browser same-origin polling may omit Origin; it must not be trusted implicitly.
  for (const client of [await connect('polling'), await connect('websocket', 'http://untrusted.invalid')]) {
    for (const event of ['robot:control:arm', 'robot:control:drive', 'robot:control:stop', 'robot:encoder:reset']) {
      const reply = await command(client, event);
      assert.equal(reply.ok, false); assert.match(reply.error!, /Origin/);
    }
  }
  assert.equal(f.writes.length, 0);
  const trusted = await connect('websocket', origin);
  assert.equal(io.sockets.sockets.get(trusted.id!)!.handshake.headers.origin, origin);
  assert.equal((await command(trusted)).ok, true);
  assert.deepEqual(f.writes.map(cmd => cmd.direction), ['S'], 'Arm sends mock Stop only');
  assert.equal((await command(trusted, 'robot:control:stop', { deviceId: 'ROBOT_TEST', disarm: true })).ok, true);
  const written = f.writes.length, serverSocket = io.sockets.sockets.get(trusted.id!)!;
  for (const expiry of [Date.now() - 1000, undefined]) {
    serverSocket.data.sessionExpires = expiry;
    const reply = await command(trusted);
    assert.equal(reply.ok, false); assert.match(reply.error!, /Phiên điều khiển/);
  }
  assert.equal(f.writes.length, written, 'Invalid sessions never reach the writer');
});
