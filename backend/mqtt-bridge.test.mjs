import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { decodeReading, sendToBackend } from './mqtt-bridge-core.mjs';

test('nhận dữ liệu đúng định dạng MQTT của ESP32', () => {
  const reading = decodeReading(Buffer.from('{"device_id":"ESP32_01","temperature":28.5,"humidity":65.2}'));
  assert.deepEqual(reading, {device_id:'ESP32_01',temperature:28.5,humidity:65.2});
});

test('từ chối dữ liệu không hợp lệ', () => {
  assert.throws(() => decodeReading('{bad json}'), /JSON/);
  assert.throws(() => decodeReading('{"device_id":"ESP32_01","temperature":1000,"humidity":45}'), /temperature/);
  assert.throws(() => decodeReading('{"device_id":"ESP32_01","temperature":25,"humidity":"60"}'), /humidity/);
});

test('gửi HTTP POST kèm API Key tới Backend', async (t) => {
  let received;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received = {
        method: req.method,
        path: req.url,
        apiKey: req.headers['x-api-key'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
      };
      res.writeHead(201, {'content-type':'application/json'});
      res.end('{"success":true}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const result = await sendToBackend({device_id:'ESP32_01',temperature:28.5,humidity:65.2}, {
    url:`http://127.0.0.1:${port}/api/telemetry`, apiKey:'a-secure-api-key-123'
  });
  assert.equal(result.status, 201);
  assert.equal(received.method, 'POST');
  assert.equal(received.path, '/api/telemetry');
  assert.equal(received.apiKey, 'a-secure-api-key-123');
  assert.deepEqual(received.body, {device_id:'ESP32_01',temperature:28.5,humidity:65.2});
});

test('trả lỗi rõ ràng khi Backend từ chối', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(401); res.end('Unauthorized');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  await assert.rejects(() => sendToBackend({device_id:'ESP32_01',temperature:28.5,humidity:65.2},{
    url:`http://127.0.0.1:${port}/api/telemetry`, apiKey:'wrong-key'
  }), /HTTP 401/);
});
