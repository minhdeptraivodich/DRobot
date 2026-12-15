import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const flow = JSON.parse(await readFile(new URL('../node-red/encoder-flow.json', import.meta.url), 'utf8'));
const queueNode = flow.find(n => n.id === 'encoder-validate');
const releaseNode = flow.find(n => n.id === 'encoder-release');
const packet = sequence => ({ device_id: 'SIM_FLOW', session_id: 'boot', timestamp: '2026-10-26T10:00:00.000Z', sequence, encoder_left: -10, encoder_right: 20, source: 'simulator' });
function harness(values = { ENCODER_API_KEY: 'flow-test-key-not-real' }) {
  const state = new Map(), warnings = [];
  const globals = { Buffer, context: { get: key => state.get(key), set: (key, value) => state.set(key, value) }, env: { get: key => values[key] }, node: { warn: message => warnings.push(message) } };
  runInNewContext(queueNode.initialize, globals);
  const call = (func, msg) => runInNewContext(`(function(msg) { ${func} })(msg)`, { ...globals, msg });
  return { state, warnings, ingest: msg => call(queueNode.func, msg), release: msg => call(releaseNode.func, msg), mqtt: sequence => ({ payload: JSON.stringify(packet(sequence)) }) };
}
test('encoder flow is separate, TLS-verified and contains no credentials', () => {
  const mqtt = flow.find(n => n.type === 'mqtt in');
  assert.equal(mqtt.topic, 'drobot/esp32/encoder');
  assert.equal(flow.find(n => n.type === 'tls-config').verifyservercert, true);
  assert.equal(flow.find(n => n.type === 'mqtt-broker').credentials, undefined);
});
test('encoder flow forwards signed counts/source with API key and serial FIFO queue', () => {
  const h = harness(), first = h.ingest(h.mqtt(1));
  assert.equal(first.headers['x-api-key'], 'flow-test-key-not-real');
  assert.equal(first.url, 'http://127.0.0.1:3001/api/odometry');
  assert.equal(first.requestTimeout, 5000);
  assert.deepEqual(JSON.parse(first.payload), packet(1));
  assert.equal(h.ingest(h.mqtt(2)), null);
  assert.equal(h.ingest(h.mqtt(3)), null);
  const second = h.ingest(h.release({ ...first, statusCode: 201 }));
  assert.equal(JSON.parse(second.payload).sequence, 2);
  // Duplicate error/output completion must not release the following in-flight request.
  assert.equal(h.ingest(h.release({ ...first, statusCode: 201 })), null);
  const third = h.ingest(h.release({ ...second, error: { message: 'network unavailable' } }));
  assert.equal(JSON.parse(third.payload).sequence, 3);
  assert.equal(h.warnings.length, 1);
  assert.equal(h.ingest(h.release({ ...third, statusCode: 200 })), null);
  assert.equal(h.state.get('busy'), false);
});
test('encoder flow rejects retained/invalid input and bounds queue growth', () => {
  const h = harness();
  assert.equal(h.ingest({ ...h.mqtt(0), retain: true }), null);
  for (const payload of ['{bad', '{}', JSON.stringify({ ...packet(0), sequence: 1.5 }), JSON.stringify({ ...packet(0), timestamp: '2026-10-26' })]) assert.equal(h.ingest({ payload }), null);
  assert.equal(h.state.get('busy'), false);
  h.ingest(h.mqtt(0));
  for (let i = 1; i <= 201; i++) h.ingest(h.mqtt(i));
  assert.equal(h.state.get('queue').length, 200);
  assert.ok(h.warnings.some(warning => warning.includes('queue full')));
  const missingKey = harness({});
  assert.equal(missingKey.ingest(missingKey.mqtt(0)), null);
  assert.ok(missingKey.warnings[0].includes('ENCODER_API_KEY'));
});
