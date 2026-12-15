import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { collect } from './collector.mjs';
import { lineProtocol, readTelemetry, topicFor } from './telemetry.mjs';
import { makeInflux, parseInfluxCsv } from './influx.mjs';
import { createMonitorHttp } from './server.mjs';

const deviceId = 'ROBOT_01';
const sample = { control_protocol: 5, boot_id: 'esp_boot', uptime_ms: 200, dht_ok: true,
  temperature_c: 25.5, humidity_pct: 60, mq2_sampled: false, mq2_raw: 0, enc_left: -30, enc_right: -29, omega_L: 0 };
const wire = data => Buffer.from(JSON.stringify(data));
const csv = ',result,table,_time,device_id,humidity_pct,mq2_sampled\n' +
  ',_result,0,2026-11-28T02:00:00Z,ROBOT_01,60,false\n' +
  ',_result,0,2026-11-28T02:05:00Z,OTHER,99,true\n';

test('push and mirror use different topics; telemetry does not invent missing sensor values', () => {
  const packet = readTelemetry(wire(sample), 'push');
  assert.equal(packet.mq2_raw, null);
  assert.equal(packet.temperature_c, 25.5);
  assert.equal(packet.omega_L, 0);
  assert.equal(readTelemetry(wire({ kind: 'trajectory', body: sample }), 'mirror'), null);
  assert.equal(readTelemetry(wire({ kind: 'reply', rid: 'a'.repeat(32), body: sample }), 'mirror').enc_right, -29);
  assert.throws(() => topicFor('ROBOT/+','push'));
  const point = lineProtocol(deviceId, packet, 123);
  assert.match(point, /enc_left=-30i/);
  assert.match(point, /temperature_c=25\.5/);
  assert.match(point, / 123$/);
  assert.doesNotMatch(point, /mq2_raw|bootId/);
});

test('collector only subscribes, ignores retained and retries the same Influx points', async t => {
  const client = new EventEmitter();
  client.connected = true;
  const topic = topicFor(deviceId, 'push');
  client.subscribe = (name, options, ack) => { assert.equal(name, topic); ack(null, [{ topic, qos: 0 }]); };
  client.publish = () => { throw new Error('The monitoring server must never publish.'); };
  client.endAsync = async () => {};
  const batches = [];
  const influx = { write: async lines => { batches.push(lines); if (batches.length === 1) throw new Error('unavailable'); } };
  const worker = collect(client, influx, { deviceId, source: 'push', now: () => 1000 });
  t.after(() => worker.stop());
  client.emit('connect');
  client.emit('message', topic, wire(sample), { retain: true });
  client.emit('message', `${topic}/extra`, wire(sample), { retain: false });
  assert.equal(worker.state().pending, 0);
  client.emit('message', topic, wire(sample), { retain: false });
  client.emit('message', topic, wire(sample), { retain: false });
  await worker.flush();
  assert.equal(worker.state().influxError, true);
  assert.equal(worker.state().pending, 1);
  await worker.flush();
  assert.equal(worker.state().influxError, false);
  assert.equal(worker.state().pending, 0);
  assert.equal(worker.state().lastStoredAt, new Date(1000).toISOString());
  assert.deepEqual(batches[0], batches[1]);
});

test('InfluxDB API writes milliseconds, reads validated Flux ranges and parses typed values', async () => {
  const calls = [];
  const influx = makeInflux({ url: 'http://127.0.0.1:8086', org: 'drobot', bucket: 'robot', token: 'fixture-only', deviceId },
    async (url, options) => { calls.push({ url, options }); return url.pathname === '/api/v2/write' ? new Response(null, { status: 204 }) : new Response(csv); });
  await influx.write(['robot_telemetry,device_id=ROBOT_01 humidity_pct=60 123']);
  assert.equal(calls[0].url.searchParams.get('precision'), 'ms');
  assert.equal(calls[0].options.headers.Authorization, 'Token fixture-only');
  const data = await influx.read('15m');
  assert.match(JSON.parse(calls[1].options.body).query, /range\(start: -15m\)/);
  assert.equal(data.length, 1);
  assert.equal(data[0].humidity_pct, 60);
  assert.equal(data[0].mq2_sampled, false);
  assert.deepEqual(data, parseInfluxCsv(csv, deviceId));
  assert.equal((await influx.readRun('2026-11-28T02:00:00.000Z', '2026-11-28T02:05:00.000Z')).length, 1);
  const query = JSON.parse(calls.at(-1).options.body).query;
  assert.match(query, /stop: 2026-11-28T02:05:00.001Z/);
  assert.doesNotMatch(query, /aggregateWindow/);
  await assert.rejects(influx.read('other'));
});

test('standalone Dashboard serves authenticated UI, history and status; no config or motor API', async t => {
  const salt = randomBytes(16), user = 'fixture_admin', password = 'fixture-monitor-password';
  const collector = { state: () => ({ deviceId, mqttReady: true }) }, influx = { read: async () => [{ time: '2026-11-28T02:00:00Z' }] };
  const server = createMonitorHttp({ username: user, salt, expected: scryptSync(password, salt, 64) }, collector, influx);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/api/status')).status, 401);
  const auth = { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
  assert.match(await (await fetch(base, { headers: auth })).text(), /Robot Data Server/);
  assert.equal((await fetch(base + '/dashboard.js', { headers: auth })).status, 200);
  assert.equal((await fetch(base + '/.env', { headers: auth })).status, 404);
  assert.equal((await fetch(base + '/api/history?range=15m', { headers: auth })).status, 200);
  assert.equal((await fetch(base + '/api/history?range=invalid', { headers: auth })).status, 400);
  assert.equal((await fetch(base + '/api/motor', { method: 'POST', headers: auth })).status, 405);
});
