import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createDataGateway, retryableQuickTunnelError } from './data-quick-tunnel.mjs';
import { createCameraProxy } from '../mqtt-data-server/src/camera.mjs';
import { cameraAtIp } from '../mqtt-data-server/src/camera-settings.mjs';
import { createMonitorHttp } from '../mqtt-data-server/src/server.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));

test('only transient failures while requesting a Quick Tunnel are retried', () => {
  assert.equal(retryableQuickTunnelError('failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": wsarecv: An existing connection was forcibly closed by the remote host.'), true);
  assert.equal(retryableQuickTunnelError('failed to request quick Tunnel: HTTP 429'), false);
  assert.equal(retryableQuickTunnelError('Edge connection reset after registration'), false);
});

test('Quick Tunnel gateway preserves Web authentication and CSV downloads and blocks robot commands and writes', async () => {
  const seen = [];
  const auth = 'Basic Zml4dHVyZTp0ZXN0';
  const web = createServer((req, res) => {
    seen.push({ path: req.url, method: req.method });
    if (req.headers.authorization !== auth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Robot Data Server", charset="UTF-8"' }).end();
    } else {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="fixture.csv"', 'Content-Type': 'text/csv' }).end('time_s,cte_m\n0,0\n');
    }
  });
  const gateway = createDataGateway(await listen(web));
  try {
    const address = `http://127.0.0.1:${await listen(gateway)}`;
    const headers = { Authorization: auth };
    const unauthorized = await fetch(address + '/api/status');
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get('www-authenticate'), /^Basic realm="Robot Data Server"/);
    const csv = await fetch(address + '/api/runs/run-1/sensors/csv', { headers });
    assert.equal(csv.headers.get('content-disposition'), 'attachment; filename="fixture.csv"');
    assert.equal(await csv.text(), 'time_s,cte_m\n0,0\n');
    assert.equal((await fetch(address + '/api/runs/run-1', { method: 'DELETE', headers })).status, 405);
    assert.equal((await fetch(address + '/api/robot-control/status', { headers })).status, 404);
    assert.equal((await fetch(address + '/socket.io/?EIO=4&transport=polling', { headers })).status, 404);
    assert.equal((await fetch(address + '/.env', { headers })).status, 404);
    assert.deepEqual(seen.map(x => x.path), ['/api/status', '/api/runs/run-1/sensors/csv']);
  } finally {
    await Promise.all([close(gateway), close(web)]);
  }
});

test('monitoring tunnel authenticates MJPEG and allows only approved camera IP changes', async () => {
  const frame = '--fixture\r\nContent-Type: image/jpeg\r\n\r\nframe\r\n--fixture--\r\n';
  const phone = createServer((_req, res) => res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=fixture',
  }).end(frame));
  const phonePort = await listen(phone);
  const saved = [], approved = ['192.168.1.48', '192.168.1.49'];
  const camera = createCameraProxy({ url: new URL('http://192.168.1.48:8080/video') },
    (_url, options) => request(`http://127.0.0.1:${phonePort}`, options), async (current, ip) => {
      saved.push(ip);
      return cameraAtIp(current, ip);
    }, approved);
  const salt = Buffer.alloc(16);
  const web = createMonitorHttp({ username: 'demo', salt, expected: scryptSync('test', salt, 64) }, {}, {}, undefined, camera);
  const gateway = createDataGateway(await listen(web));
  try {
    const base = `http://127.0.0.1:${await listen(gateway)}`;
    const headers = { Authorization: `Basic ${Buffer.from('demo:test').toString('base64')}` };
    assert.equal((await fetch(base + '/api/camera/stream')).status, 401);
    assert.deepEqual(await (await fetch(base + '/api/camera', { headers })).json(),
      { available: true, editable: true, ip: approved[0], allowedIps: approved });
    assert.equal((await fetch(base + '/api/camera', { method: 'PUT', headers })).status, 403);
    assert.equal((await fetch(base + '/api/camera/fire')).status, 401);
    assert.equal((await fetch(base + '/api/camera/fire', { headers })).status, 404); // Detector not configured in this fixture.
    assert.equal((await fetch(base + '/api/camera/stop', { method: 'POST', headers })).status, 403);
    const stop = { ...headers, Host: 'camera-fixture.trycloudflare.com', Origin: 'https://camera-fixture.trycloudflare.com',
      'X-Camera-Action': 'stop-view', 'Sec-Fetch-Site': 'same-origin' };
    const status = (path, method, headers, body) => new Promise((resolve, reject) => {
      const req = request(base + path, { method, headers }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject).end(body);
    });
    assert.equal(await status('/api/camera/stop', 'POST', stop), 204);
    const changeIp = (ip, extra = {}) => {
      const body = JSON.stringify({ ip });
      return status('/api/camera', 'PUT', { ...stop, 'X-Camera-Action': 'save-ip',
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...extra }, body);
    };
    assert.equal(await changeIp(approved[1], { Authorization: '' }), 401);
    assert.equal(await changeIp(approved[1], { Origin: 'https://foreign.example' }), 403);
    assert.equal(await changeIp('192.168.1.99'), 403);
    assert.deepEqual(saved, []);
    assert.equal(await changeIp(approved[1]), 200);
    assert.deepEqual(saved, [approved[1]]);
    assert.equal((await (await fetch(base + '/api/camera', { headers })).json()).ip, approved[1]);
    assert.equal((await fetch(base + '/api/camera/stream', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    const stream = await fetch(base + '/api/camera/stream', { headers });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /boundary=fixture/);
    assert.equal(stream.headers.get('cache-control'), 'no-store, no-transform');
    assert.equal(await stream.text(), frame);
  } finally {
    camera.close();
    await Promise.all([close(gateway), close(web), close(phone)]);
  }
});
