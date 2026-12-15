import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { connect, type MqttClient } from 'mqtt';
import { deviceIdSchema } from './validation.js';
import type { ControlWriter } from './robot-control.js';

type Json = Record<string, unknown>;
const nonce = () => randomBytes(16).toString('hex');
const usable = (packet: unknown): packet is Json => !!packet && typeof packet === 'object' && !Array.isArray(packet);
export const robotMqttPrefix = 'drobot/robot/v1';
type Pending = { deviceId: string; resolve: (json: Json) => void; reject: (error: Error) => void };
type Clock = { bootId: string; robotMs: number; receivedMs: number; batchTrajectory: boolean };
const commandTtl = 400;

export class RobotMqtt {
  static fromEnvironment(env = process.env) {
    const transport = env.ROBOT_TRANSPORT?.trim() || 'http';
    if (transport === 'http') return undefined;
    if (transport !== 'mqtt') throw new Error('ROBOT_TRANSPORT phải là mqtt hoặc http.');
    const host = env.ROBOT_MQTT_HOST?.trim(), username = env.ROBOT_MQTT_USERNAME, password = env.ROBOT_MQTT_PASSWORD;
    const port = Number(env.ROBOT_MQTT_PORT || 8883), key = env.ROBOT_CONTROL_KEY;
    if (!host || !/^[a-z0-9.-]+$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !username || !password || !key || key.length < 24 || key.length > 128 || key === 'replace-with-your-random-control-key') {
      throw new Error('Thiếu cấu hình MQTT TLS hoặc ROBOT_CONTROL_KEY trong backend/.env.');
    }
    const ca = env.ROBOT_MQTT_CA_PATH ? readFileSync(env.ROBOT_MQTT_CA_PATH) : undefined;
    const client = connect(`mqtts://${host}:${port}`, {
      username, password, ca, rejectUnauthorized: true, clientId: `drobot-backend-${nonce().slice(0, 12)}`,
      clean: true, protocolVersion: 4, queueQoSZero: false, reconnectPeriod: 1500, connectTimeout: 5000,
    });
    return new RobotMqtt(client, key);
  }

  private pending = new Map<string, Pending>();
  private channels = new Map<string, MqttTrajectoryChannel>();
  private clocks = new Map<string, Clock>();
  private subscribed = false;
  constructor(private client: Pick<MqttClient, 'connected' | 'on' | 'subscribe' | 'publish' | 'endAsync'>, private key: string) {
    client.on('connect', () => {
      this.subscribed = false;
      client.subscribe(`${robotMqttPrefix}/+/event`, { qos: 0 }, (err, result) => {
        this.subscribed = !err && !!result?.some(grant => grant.qos === 0) && client.connected;
      });
    });
    client.on('message', (topic, payload, packet) => {
      if (packet.retain || payload.length > 4096) return;
      const relative = topic.slice(robotMqttPrefix.length + 1).split('/');
      const device = relative[0];
      if (!topic.startsWith(`${robotMqttPrefix}/`) || relative.length !== 2 || relative[1] !== 'event' || !device || !deviceIdSchema.safeParse(device).success) return;
      let event: unknown;
      try { event = JSON.parse(payload.toString()); } catch { return; }
      if (!usable(event) || !usable(event.body)) return;
      const target = typeof event.rid === 'string' ? this.pending.get(event.rid) : undefined;
      if (event.kind === 'reply' && target?.deviceId === device) target.resolve(event.body);
      if (event.kind === 'trajectory' && typeof event.sid === 'string') {
        const channel = this.channels.get(event.sid);
        if (channel?.deviceId === device) channel.receive(event.boot_id, event.rid, event.body);
      }
    });
    client.on('close', () => {
      this.subscribed = false;
      this.clocks.clear();
      for (const target of this.pending.values()) target.reject(new Error('Mất kết nối MQTT.'));
      for (const channel of this.channels.values()) channel.lost();
    });
    client.on('error', () => { /* No credentials/endpoint URLs in error logs. Reconnect is handled by mqtt.js. */ });
  }

  publish(device: string, packet: Json, onError: (e: Error) => void) {
    const deviceId = deviceIdSchema.parse(device);
    if (!this.client.connected || !this.subscribed) throw new Error('Backend chưa kết nối/đăng ký topic EMQX.');
    let issued = Date.now(), timebase = 'wall';
    if (packet.kind !== 'sensors') {
      const clock = this.clocks.get(deviceId);
      if (clock) {
        const age = performance.now() - clock.receivedMs;
        if (packet.boot_id !== clock.bootId || age > 1500) throw new Error('Chưa có mẫu đồng hồ mới của ESP32; không gửi lệnh.');
        // The ESP32 stamped the reply before it arrived here. Advancing from
        // receipt gives a lower bound, so network delay consumes (not extends)
        // the 400 ms allowed by the robot. Do not estimate with RTT / 2.
        issued = Math.floor(clock.robotMs + age) - 3;
        timebase = 'esp-uptime';
      }
    }
    const payload = JSON.stringify({ ...packet, key: this.key, timebase, issued_ms: issued, expires_ms: issued + commandTtl });
    if (Buffer.byteLength(payload) > 4096) throw new Error('Gói MQTT robot quá lớn.');
    this.client.publish(`${robotMqttPrefix}/${deviceId}/command`, payload, { qos: 0, retain: false }, e => { if (e) onError(e); });
  }

  async request(device: string, packet: Json, timeout: number, signal: AbortSignal) {
    if (signal.aborted) throw new Error('Đã hủy lệnh MQTT.');
    if (this.pending.size >= 64) throw new Error('Quá nhiều yêu cầu MQTT chưa phản hồi.');
    return new Promise<Json>((resolve, reject) => {
      const rid = nonce();
      const cleanup = () => { clearTimeout(timer); this.pending.delete(rid); signal.removeEventListener('abort', cancelled); };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const cancelled = () => fail(new Error('Đã hủy lệnh MQTT.'));
      const timer = setTimeout(() => fail(new Error('Hết thời gian chờ ESP32 xác nhận qua MQTT.')), timeout);
      this.pending.set(rid, { deviceId: device, resolve: json => { cleanup(); resolve(json); }, reject: fail });
      signal.addEventListener('abort', cancelled, { once: true });
      try { this.publish(device, { ...packet, rid }, fail); }
      catch (e) { fail(e instanceof Error ? e : new Error('Lỗi gửi MQTT.')); }
    });
  }
  read = async (_host: string, _port: number, signal: AbortSignal, deviceId?: string) => {
    if (!deviceId) throw new Error('Thiếu mã robot MQTT.');
    const reply = await this.request(deviceId, { kind: 'sensors' }, 750, signal);
    if (reply.control_protocol !== 5) throw new Error('ESP32 không dùng firmware MQTT protocol 5.');
    if (typeof reply.mqtt_clock_ms === 'number' && Number.isSafeInteger(reply.mqtt_clock_ms) && reply.mqtt_clock_ms > 4 &&
        typeof reply.boot_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(reply.boot_id)) {
      this.clocks.set(deviceId, { bootId: reply.boot_id, robotMs: reply.mqtt_clock_ms, receivedMs: performance.now(),
        batchTrajectory: reply.mqtt_trajectory_v === 2 });
    } else {
      // Original protocol 5 firmware uses wall time; keep backwards compatibility
      // when both clocks actually agree, without widening that firmware's TTL.
      this.clocks.delete(deviceId);
    }
    return reply;
  };
  write: ControlWriter = async (t, c, _key, signal) => {
    if (!t.deviceId || t.bootId === 'unknown') throw new Error('Chưa có mẫu MQTT từ robot.');
    const body = {
      seq: String(c.seq), lease: c.lease, direction: c.direction, pwm: String(c.pwm), boot_id: t.bootId, encoder_epoch: String(t.epoch),
      ...(c.resetId ? { reset_id: c.resetId } : {}),
      ...(c.velocity ? { omega_left: String(c.velocity.left), omega_right: String(c.velocity.right), ticks: String(c.velocity.ticks),
        sign_left: String(c.velocity.signLeft), sign_right: String(c.velocity.signRight) } : {}),
    };
    const data = await this.request(t.deviceId, { kind: c.resetId ? 'reset' : c.velocity ? 'velocity' : 'manual', boot_id: t.bootId, body }, 450, signal);
    if (data.ok !== true || data.seq !== c.seq || data.boot_id !== t.bootId ||
        (c.resetId && data.encoder_epoch !== ((t.epoch + 1) >>> 0))) {
      throw new Error('ESP32 từ chối lệnh MQTT hoặc chưa xác nhận đúng phiên.');
    }
    return { encoderEpoch: typeof data.encoder_epoch === 'number' ? data.encoder_epoch : undefined };
  };
  openTrajectory(deviceId: string, bootId: string) {
    const sid = nonce();
    const clock = this.clocks.get(deviceId);
    const channel = new MqttTrajectoryChannel(this, deviceId, bootId, sid, () => this.channels.delete(sid),
      clock?.bootId === bootId && clock.batchTrajectory);
    this.channels.set(sid, channel);
    return channel;
  }
  ready() { return this.client.connected && this.subscribed; }
  async close() { await this.client.endAsync(true); }
}

class MqttTrajectoryChannel extends EventEmitter {
  writableLength = 0; connecting = false; destroyed = false;
  private sequence = 0;
  private heartbeatSequence = 0;
  private waiting?: string;
  constructor(private transport: RobotMqtt, readonly deviceId: string, private bootId: string, private sid: string,
    private release: () => void, readonly independentHeartbeat: boolean) { super(); }
  write(line: string) {
    if (this.destroyed) throw new Error('Phiên MQTT đã đóng.');
    const { key: _key, ...body } = JSON.parse(line) as Json;
    const rid = nonce();
    if (body.type !== 'heartbeat') this.waiting = rid;
    const sequence = body.type === 'heartbeat' && this.independentHeartbeat
      ? { heartbeat_seq: ++this.heartbeatSequence } : { packet_seq: ++this.sequence };
    if (body.type === 'params' && this.independentHeartbeat) body.mqtt_batch = true;
    this.transport.publish(this.deviceId, { kind: 'trajectory', sid: this.sid, rid, boot_id: this.bootId, ...sequence, body }, () => this.lost());
    return true;
  }
  receive(boot: unknown, rid: unknown, body: Json) {
    if (this.destroyed || boot !== this.bootId) return;
    if (rid !== undefined && rid !== this.waiting) return;
    if (rid === this.waiting) this.waiting = undefined;
    if (rid === undefined && Array.isArray(body.samples)) {
      if (!this.independentHeartbeat || body.samples.length < 1 || body.samples.length > 8 || !body.samples.every(usable)) return;
      // Deliver every encoder sample in order; the trajectory service keeps
      // the same contiguous firmware sequence check as for individual frames.
      this.emit('data', body.samples.map(sample => JSON.stringify(sample)).join('\n') + '\n');
      return;
    }
    this.emit('data', JSON.stringify(body) + '\n');
  }
  lost() { this.destroy(); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.release(); this.emit('close'); } }
}
