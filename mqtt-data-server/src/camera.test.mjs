import assert from 'node:assert/strict';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCameraProxy, loadCamera } from './camera.mjs';
import { cameraAtIp, readCameraIp, saveCameraIp } from './camera-settings.mjs';
import { createMonitorHttp } from './server.mjs';

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
};
const close = server => new Promise(resolve => server.close(resolve));

test('phone camera requires a fixed private IPv4 HTTP video endpoint', () => {
  assert.equal(loadCamera({}), undefined);
  const host = 'http://192.168.10.9:8080/video';
  assert.equal(loadCamera({ CAMERA_URL: host }).url.href, host);
  assert.equal(loadCamera({ CAMERA_URL: host }).allowRemote, false);
  assert.throws(() => loadCamera({ CAMERA_URL: host, CAMERA_USERNAME: 'phone' }));
  for (const url of ['http://127.0.0.1:8080/video', 'http://1.1.1.1/video', 'http://phone.local/video',
    'http://192.168.1.8/status', 'http://192.168.1.8/video?file=1', 'https://192.168.1.8/video', 'http://user:pw@192.168.1.8/video']) {
    assert.throws(() => loadCamera({ CAMERA_URL: url }));
  }
});

test('camera streams only after local dashboard login, preserves MJPEG boundary and refuses redirects', async () => {
  const frame = Buffer.from('--fixture\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n\xff\xd8\xff\xd9\r\n', 'latin1');
  let attempts = 0, mode = 'video';
  const phone = createServer((req, res) => {
    if (!req.headers.authorization) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' }).end(); return; }
    attempts++;
    assert.equal(req.headers.authorization, 'Basic cGhvbmU6Zml4dHVyZQ==');
    assert.equal(req.url, '/video');
    if (mode === 'redirect') { res.writeHead(302, { Location: '/secret' }).end(); return; }
    if (mode === 'html') { res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>login</html>'); return; }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=fixture' });
    res.end(frame);
  });
  const localPhone = await listen(phone);
  const camera = createCameraProxy({ url: new URL('/video', localPhone), credentials: { user: 'phone', password: 'fixture' } });
  const username = 'demo', password = 'dashboard-fixture-password', salt = randomBytes(16);
  const auth = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
  const dashboard = createMonitorHttp({ username, salt, expected: scryptSync(password, salt, 64) }, {}, {}, undefined, camera);
  try {
    const base = await listen(dashboard);
    const stream = `${base}/api/camera/stream`;
    assert.equal((await fetch(stream)).status, 401);
    assert.equal((await fetch(stream, { headers: { ...auth, 'X-Forwarded-Host': 'example.test' } })).status, 404);
    assert.deepEqual(await (await fetch(`${base}/api/camera`, { headers: auth })).json(), { available: true });
    assert.equal((await fetch(stream, { method: 'HEAD', headers: auth })).status, 204);
    assert.equal(attempts, 0);
    const video = await fetch(stream, { headers: auth });
    assert.equal(video.status, 200);
    assert.equal(video.headers.get('content-type'), 'multipart/x-mixed-replace; boundary=fixture');
    assert.deepEqual(Buffer.from(await video.arrayBuffer()), frame);
    mode = 'redirect';
    assert.equal((await fetch(stream, { headers: auth })).status, 502);
    mode = 'html';
    assert.equal((await fetch(stream, { headers: auth })).status, 502);
    assert.equal(attempts, 3);
  } finally {
    camera.close();
    await Promise.all([close(dashboard), close(phone)]);
  }
});

test('IP Webcam Digest challenge is answered without sending a Basic password', async () => {
  const realm = 'IP Webcam', nonce = 'test-iphone-camera', credentials = { user: 'phone', password: 'fixture' };
  const requests = [];
  const md5 = value => createHash('md5').update(value).digest('hex');
  const phone = createServer((req, res) => {
    const header = req.headers.authorization;
    requests.push(header);
    if (!header?.startsWith('Digest ')) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}", qop="auth"` }).end();
      return;
    }
    const [, cnonce] = header.match(/cnonce="([a-f0-9]+)"/) ?? [];
    const digest = md5([
      md5(`${credentials.user}:${realm}:${credentials.password}`), nonce, '00000001', cnonce, 'auth', md5('GET:/video'),
    ].join(':'));
    if (!header.includes(`response="${digest}"`) || !header.includes('uri="/video"')) { res.writeHead(401).end(); return; }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=--BoundaryString' }).end('mjpeg-fixture');
  });
  const localPhone = await listen(phone);
  const camera = createCameraProxy({ url: new URL('/video', localPhone), credentials });
  const noCredentials = createCameraProxy({ url: new URL('/video', localPhone) });
  const app = createServer(async (req, res) => {
    const proxy = req.url === '/no-credentials' ? noCredentials : camera;
    const code = await proxy.stream(req, res);
    if (code && !res.destroyed) res.writeHead(code).end();
  });
  try {
    const base = await listen(app);
    assert.equal((await fetch(base + '/no-credentials')).status, 424);
    const video = await fetch(base);
    assert.equal(video.status, 200);
    assert.equal(await video.text(), 'mjpeg-fixture');
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.slice(0, 2), [undefined, undefined]);
    assert.match(requests[2], /^Digest /);
  } finally {
    camera.close();
    noCredentials.close();
    await Promise.all([close(app), close(phone)]);
  }
});

test('local authenticated dashboard can save a private camera IP; forwarded clients cannot see or edit it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'drobot-camera-settings-')), settings = join(directory, 'camera.json');
  const initial = loadCamera({ CAMERA_URL: 'http://192.168.137.213:8080/video', CAMERA_USERNAME: 'phone', CAMERA_PASSWORD: 'fixture' });
  const camera = createCameraProxy(initial, undefined, async (config, ip) => {
    const next = cameraAtIp(config, ip);
    assert.equal(next.url.port, '8080');
    assert.equal(next.url.pathname, '/video');
    assert.deepEqual(next.credentials, initial.credentials);
    await saveCameraIp(settings, ip);
    return next;
  });
  const username = 'demo', password = 'fixture-local-password', salt = randomBytes(16);
  const auth = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
  const dashboard = createMonitorHttp({ username, salt, expected: scryptSync(password, salt, 64) }, {}, {}, undefined, camera);
  try {
    const base = await listen(dashboard), url = `${base}/api/camera`;
    assert.equal(await readCameraIp(settings), undefined);
    assert.deepEqual(await (await fetch(url, { headers: auth })).json(), { available: true, editable: true, ip: '192.168.137.213' });
    const forwarded = { 'X-Forwarded-Proto': 'https' };
    assert.deepEqual(await (await fetch(url, { headers: { ...auth, ...forwarded } })).json(), { available: false });
    const save = (ip, headers = {}) => fetch(url, { method: 'PUT', body: JSON.stringify({ ip }),
      headers: { ...auth, Origin: base, 'X-Camera-Action': 'save-ip', 'Content-Type': 'application/json', ...headers } });
    assert.equal((await save('192.168.137.25', forwarded)).status, 403);
    assert.equal((await save('192.168.137.25', { Origin: 'https://elsewhere.test' })).status, 403);
    for (const input of ['127.0.0.1', '192.168.137.25:8080', 'http://192.168.137.25', '8.8.8.8', ['192.168.137.25']]) {
      assert.equal((await save(input)).status, 400);
    }
    assert.equal(await readCameraIp(settings), undefined);
    assert.equal((await save('192.168.137.25')).status, 200);
    const result = await save('192.168.137.26');
    assert.deepEqual(await result.json(), { available: true, editable: true, ip: '192.168.137.26' });
    assert.equal(await readCameraIp(settings), '192.168.137.26');
  } finally {
    await close(dashboard);
    await rm(directory, { recursive: true, force: true });
  }
});

test('a new camera view replaces its old connection and changing the IP frees all three viewer slots', async () => {
  const phone = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=fixture' });
    res.write('--fixture\r\nContent-Type: image/jpeg\r\n\r\n');
  });
  const localPhone = await listen(phone);
  const camera = createCameraProxy({ url: new URL('http://192.168.1.47:8080/video') },
    (_url, options) => request(localPhone, options), async (config, ip) => cameraAtIp(config, ip));
  const username = 'demo', password = 'test-views', salt = randomBytes(16);
  const headers = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
  const app = createMonitorHttp({ username, salt, expected: scryptSync(password, salt, 64) }, {}, {}, undefined, camera);
  try {
    const base = await listen(app);
    const openView = (viewer, view = 1) => fetch(`${base}/api/camera/stream?viewer=${viewer.repeat(32)}&view=${view}`, { headers });
    for (const viewer of ['a', 'b', 'c']) assert.equal((await openView(viewer)).status, 200);
    assert.equal((await openView('d')).status, 429);
    assert.equal((await openView('a', 2)).status, 200);
    const stop = view => fetch(`${base}/api/camera/stop?viewer=${'a'.repeat(32)}&view=${view}`, {
      method: 'POST', headers: { ...headers, Origin: base, 'X-Camera-Action': 'stop-view' } });
    assert.equal((await stop(1)).status, 204);
    assert.equal((await openView('d')).status, 429);
    assert.equal((await stop(2)).status, 204);
    assert.equal((await openView('d')).status, 200);
    const change = await fetch(`${base}/api/camera`, { method: 'PUT', body: JSON.stringify({ ip: '192.168.1.48' }),
      headers: { ...headers, Origin: base, 'Content-Type': 'application/json', 'X-Camera-Action': 'save-ip' } });
    assert.equal(change.status, 200);
    assert.equal((await change.json()).ip, '192.168.1.48');
    assert.equal((await openView('e')).status, 200);
  } finally {
    camera.close();
    await Promise.all([close(app), close(phone)]);
  }
});
