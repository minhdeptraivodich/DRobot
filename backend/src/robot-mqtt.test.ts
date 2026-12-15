import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import type { MqttClient } from 'mqtt';
import type { Server } from 'socket.io';
import { RobotMqtt, robotMqttPrefix } from './robot-mqtt.js';
import { RobotHttpService } from './robot-http-service.js';
import { testDatabase } from './test-database.js';

type Json = Record<string, unknown>;
const key = 'test-only-robot-secret-never-for-hardware';
const robot = 'ROBOT_01';
const target = { host: 'unused', port: 80, deviceId: robot, bootId: 'boot_fixture', epoch: 2, seq: 0 };
const stop = { seq: 42, lease: 'fixture', pwm: 0, direction: 'S' as const };
class Broker extends EventEmitter {
  connected = true;
  frames: { topic: string; packet: Json; opts: Json }[] = [];
  subscribe(topic: string, opts: Json, cb: (error: null, grants: Json[]) => void) {
    assert.equal(topic, `${robotMqttPrefix}/+/event`); assert.equal(opts.qos, 0);
    cb(null, [{ topic, qos: 0 }]);
  }
  publish(topic: string, payload: string, opts: Json, _cb: (e?: Error) => void) {
    this.frames.push({ topic, packet: JSON.parse(payload), opts });
  }
  event(deviceId: string, json: Json, retain = false) {
    this.emit('message', `${robotMqttPrefix}/${deviceId}/event`, Buffer.from(JSON.stringify(json)), { retain });
  }
  endAsync() { this.connected = false; this.emit('close'); return Promise.resolve(); }
}

function service() {
  const broker = new Broker();
  const mqtt = new RobotMqtt(broker as unknown as MqttClient, key);
  broker.emit('connect');
  return { broker, mqtt };
}
function frame(broker: Broker, kind: string) {
  const { topic, packet, opts } = broker.frames.at(-1)!;
  assert.equal(topic, `${robotMqttPrefix}/${robot}/command`);
  assert.deepEqual(opts, { qos: 0, retain: false });
  assert.equal(packet.key, key);
  assert.equal(packet.kind, kind);
  assert.equal(Number(packet.expires_ms) - Number(packet.issued_ms), 400);
  return packet;
}

test('MQTT telemetry is request-correlated, ignores retained and wrong-robot replies', async () => {
  const { broker, mqtt } = service();
  const request = mqtt.read('unused', 80, new AbortController().signal, robot);
  const packet = frame(broker, 'sensors');
  const reply = { kind: 'reply', rid: packet.rid, body: { control_protocol: 5, mq2_raw: 50 } };
  broker.event(robot, { ...reply, body: { control_protocol: 2 } }, true);
  broker.event('OTHER', { ...reply, body: { control_protocol: 3 } });
  broker.event(robot, { ...reply, rid: 'not-this-request', body: { control_protocol: 4 } });
  broker.event(robot, reply);
  assert.deepEqual(await request, reply.body);
  await mqtt.close();
});

test('MQTT manual and encoder reset require application ACK for the right boot and sequence', async () => {
  const { broker, mqtt } = service();
  const signal = new AbortController().signal;
  const manual = mqtt.write(target, stop, key, signal);
  const request = frame(broker, 'manual');
  assert.equal((request.body as Json).direction, 'S');
  broker.event(robot, { kind: 'reply', rid: request.rid, body: { ok: true, seq: 42, boot_id: 'old' } });
  await assert.rejects(manual, /đúng phiên/);
  const reset = mqtt.write(target, { ...stop, seq: 43, resetId: 'fixture-reset' }, key, signal);
  const command = frame(broker, 'reset');
  assert.equal((command.body as Json).reset_id, 'fixture-reset');
  broker.event(robot, { kind: 'reply', rid: command.rid, body: { ok: true, seq: 43, boot_id: target.bootId, encoder_epoch: 3 } });
  assert.deepEqual(await reset, { encoderEpoch: 3 });
  await mqtt.close();
});

test('firmware clock is learned from a correlated read, and commands use robot uptime rather than Windows wall time', async () => {
  const { broker, mqtt } = service();
  const signal = new AbortController().signal;
  const read = mqtt.read('unused', 80, signal, robot);
  const query = frame(broker, 'sensors');
  broker.event(robot, { kind: 'reply', rid: query.rid, body: { control_protocol: 5, boot_id: target.bootId, mqtt_clock_ms: 55000 } });
  await read;
  const promise = mqtt.write(target, stop, key, signal);
  const command = frame(broker, 'manual');
  assert.equal(command.timebase, 'esp-uptime');
  assert.ok(Number(command.issued_ms) >= 54997 && Number(command.issued_ms) < 55300);
  broker.event(robot, { kind: 'reply', rid: command.rid, body: { ok: true, seq: 42, boot_id: target.bootId } });
  await promise;
  const count = broker.frames.length;
  await assert.rejects(mqtt.write({ ...target, bootId: 'old' }, stop, key, signal), /đồng hồ mới/);
  assert.equal(broker.frames.length, count);
  await mqtt.close();
});

test('MQTT trajectory channel forwards only matching ACK and wheel telemetry and does not queue offline commands', async () => {
  const { broker, mqtt } = service();
  const channel = mqtt.openTrajectory(robot, target.bootId);
  const data: Json[] = [];
  channel.on('data', (line: string) => data.push(JSON.parse(line)));
  channel.write(JSON.stringify({ type: 'params', key: 'do-not-forward-this-key' }));
  const args = frame(broker, 'trajectory');
  assert.equal(args.packet_seq, 1); assert.deepEqual(args.body, { type: 'params' });
  const ack = { kind: 'trajectory', boot_id: target.bootId, sid: args.sid, rid: args.rid, body: { ok: true, type: 'params' } };
  broker.event(robot, { ...ack, boot_id: 'stale' });
  broker.event(robot, { ...ack, rid: 'stale' });
  broker.event(robot, ack);
  broker.event(robot, { ...ack, rid: undefined, body: { omega_L: 3, omega_R: 4, sample_seq: 1 } });
  assert.deepEqual(data, [{ ok: true, type: 'params' }, { omega_L: 3, omega_R: 4, sample_seq: 1 }]);
  const waiting = mqtt.read('unused', 80, new AbortController().signal, robot);
  await mqtt.close();
  await assert.rejects(waiting, /Mất kết nối/);
  assert.equal(channel.destroyed, true);
  const total = broker.frames.length;
  await assert.rejects(mqtt.write(target, stop, key, new AbortController().signal), /chưa kết nối/);
  assert.equal(broker.frames.length, total);
});

test('MQTT batching preserves all wheel samples and heartbeat does not advance command sequence', async () => {
  const { broker, mqtt } = service();
  const read = mqtt.read('unused', 80, new AbortController().signal, robot);
  const query = frame(broker, 'sensors');
  broker.event(robot, { kind: 'reply', rid: query.rid, body: {
    control_protocol: 5, boot_id: target.bootId, mqtt_clock_ms: 5000, mqtt_trajectory_v: 2,
  } });
  await read;
  const channel = mqtt.openTrajectory(robot, target.bootId);
  const data: Json[] = [];
  channel.on('data', (text: string) => data.push(...text.trim().split('\n').map(line => JSON.parse(line))));
  assert.equal(channel.independentHeartbeat, true);
  channel.write(JSON.stringify({ type: 'params' }));
  const request = frame(broker, 'trajectory');
  assert.equal(request.packet_seq, 1);
  assert.equal((request.body as Json).mqtt_batch, true);
  channel.write(JSON.stringify({ type: 'heartbeat' }));
  assert.equal(frame(broker, 'trajectory').heartbeat_seq, 1);
  assert.equal(frame(broker, 'trajectory').packet_seq, undefined);
  const base = { kind: 'trajectory', boot_id: target.bootId, sid: request.sid };
  const params = { ok: true, type: 'params' };
  broker.event(robot, { ...base, rid: request.rid, body: params });
  channel.write(JSON.stringify({ type: 'init_pose' }));
  assert.equal(frame(broker, 'trajectory').packet_seq, 2);
  const samples = [{ sample_seq: 143, dt_ms: 51, omega_L: 2, omega_R: 3 },
    { sample_seq: 144, dt_ms: 50, omega_L: 2.5, omega_R: 3 }];
  broker.event(robot, { ...base, body: { samples } });
  broker.event(robot, { ...base, body: { samples: Array(9).fill(samples[0]) } });
  assert.deepEqual(data, [params, ...samples]);
  await mqtt.close();
});

test('MQTT source uses robot ID, preserves existing source settings and stores protocol 5 without requiring an IP', async t => {
  const { prisma, directory } = await testDatabase();
  const io = { to() { return { emit() {} }; } } as unknown as Server;
  const seen: string[] = [];
  const collector = new RobotHttpService(prisma, io, async (_host, _port, _signal, deviceId) => {
    seen.push(deviceId);
    return { dht_ok: true, temperature_c: 25, humidity_pct: 55, mq2_sampled: true, mq2_raw: 150, mq2_adc_voltage: 1.25, enc_left: -50, enc_right: -50,
      direction: 'S', speed: 0, boot_id: target.bootId, encoder_epoch: 0, web_control_seq: 0, uptime_ms: 1000, control_protocol: 5 };
  }, undefined, 'mqtt', { deviceId: robot, profile: {
    gas: 'LPG', vcc: 5, divider: 2, rl: 10000, r0: 10000, slope: -2, intercept: 3, min: 100, max: 3000,
  } });
  t.after(async () => { await collector.close(); await prisma.$disconnect(); await rm(directory, { recursive: true, force: true }); });
  await prisma.robotHttpSource.create({ data: { deviceId: robot, host: '192.168.1.23', port: 80, gasThreshold: 1777 } });
  const config = await collector.configure({ deviceId: robot, intervalMs: 200, enabled: true });
  assert.equal(config.host, '192.168.1.23');
  assert.equal(config.transport, 'mqtt');
  assert.equal(config.gasThreshold, 1777);
  assert.equal(config.sensorUrl, `${robotMqttPrefix}/${robot}/event`);
  await collector.configure({ deviceId: 'ROBOT_02', intervalMs: 200, gasThreshold: 1600, enabled: false });
  const newSource = await prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId: 'ROBOT_02' } });
  assert.equal(newSource.host, 'mqtt:ROBOT_02');
  const adjusted = await collector.setGasThreshold('ROBOT_02', 1229);
  assert.equal(adjusted.gasThreshold, 1229);
  assert.equal(adjusted.enabled, false);
  assert.equal(adjusted.intervalMs, newSource.intervalMs);
  await assert.rejects(collector.setGasThreshold('ROBOT_02', 0));
  await prisma.robotHttpSource.update({ where: { deviceId: 'ROBOT_02' }, data: { gasActive: true } });
  await assert.rejects(collector.setGasThreshold('ROBOT_02', 2000), /đang cảnh báo/);
  const latchedSource = await prisma.robotHttpSource.findUniqueOrThrow({ where: { deviceId: 'ROBOT_02' } });
  assert.equal(latchedSource.gasActive, true);
  assert.equal(latchedSource.gasThreshold, 1229);
  let sample;
  const until = Date.now() + 2000;
  do {
    sample = await collector.latest(robot);
    if (!sample) await new Promise(resolve => setTimeout(resolve, 20));
  } while (!sample && Date.now() < until);
  assert.equal(sample?.controlProtocol, 5);
  assert.equal(sample.encoderLeft, -50);
  assert.equal(sample.mq2Ppm, 1000);
  assert.equal(sample.mq2Raw, 150);
  assert.equal((await collector.history(robot, undefined, 10)).data.at(-1)?.mq2Ppm, 1000);
  assert.deepEqual([...new Set(seen)], [robot]);
});
