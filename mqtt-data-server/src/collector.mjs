import { lineProtocol, readTelemetry, topicFor } from './telemetry.mjs';

export function collect(client, influx, { deviceId, source, now = Date.now }) {
  const topic = topicFor(deviceId, source);
  const queue = [];
  let ready = false, stopped = false, busy = false, lastAccepted, lastStoredAt, influxError = false, rejected = 0, overflow = 0;
  let lastSequence, lastStamp = 0;
  let lastMirrorMs = -Infinity;
  client.on('connect', () => {
    ready = false;
    client.subscribe(topic, { qos: 0 }, (error, result) => {
      ready = !stopped && client.connected && !error && result?.some(row => row.topic === topic && row.qos === 0) === true;
    });
  });
  client.on('close', () => { ready = false; });
  client.on('error', () => { ready = false; });
  client.on('message', (incoming, payload, packet) => {
    if (stopped || !ready || incoming !== topic || packet.retain) return;
    const decoded = readTelemetry(payload, source);
    if (!decoded) { rejected++; return; }
    const received = now();
    if (source === 'mirror' && received - lastMirrorMs < 1000) return; // Separate DB need not mirror each 200ms query.
    if (lastSequence?.bootId === decoded.bootId && decoded.uptime_ms === lastSequence.uptime_ms) return;
    if (queue.length >= 300) { overflow++; return; }
    lastSequence = decoded; lastMirrorMs = received;
    const stamp = Math.max(received, lastStamp + 1);
    lastStamp = stamp;
    const { bootId: _bootId, ...sample } = decoded;
    lastAccepted = { time: new Date(stamp).toISOString(), ...sample };
    queue.push({ stamp, line: lineProtocol(deviceId, sample, stamp) });
  });
  async function flush() {
    if (busy || stopped || !queue.length) return;
    busy = true;
    try {
      const batch = queue.slice(0, 30);
      await influx.write(batch.map(item => item.line));
      queue.splice(0, batch.length);
      lastStoredAt = new Date(batch.at(-1).stamp).toISOString();
      influxError = false;
    } catch {
      // Preserve the exact points (including their timestamp) for idempotent retry.
      influxError = true;
    } finally { busy = false; }
  }
  const ticker = setInterval(() => void flush(), 1000);
  ticker.unref();
  return {
    state: () => ({ deviceId, source, topic, mqttReady: ready, influxError, pending: queue.length, overflow, rejected,
      latest: lastAccepted ?? null, lastStoredAt: lastStoredAt ?? null }),
    flush,
    async stop() { clearInterval(ticker); stopped = true; await client.endAsync(true); },
  };
}
