import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTunnelProxy } from './quick-tunnel-proxy.mjs';

test('public gateway serves only built files and preserves authenticated API boundaries', async t => {
  const directory = await mkdtemp(path.join(process.env.LOCALAPPDATA ?
    path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir(), 'quick-tunnel-test-'));
  await writeFile(path.join(directory, 'index.html'), '<html>Dashboard fixture</html>');
  await writeFile(path.join(directory, '.env'), 'SHOULD_NOT_BE_PUBLIC');
  const captured = [];
  const backend = http.createServer((req, res) => {
    captured.push({ url: req.url, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/auth/login') {
      res.setHeader('Set-Cookie', 'drobot_session=fixture; Path=/; HttpOnly; SameSite=Lax');
      res.end('{"fixture":true}');
    } else if (req.url.startsWith('/socket.io/') && req.headers.cookie === 'drobot_session=fixture') {
      req.setEncoding('utf8');
      let data = '';
      req.on('data', chunk => { data += chunk; });
      req.on('end', () => res.end(data));
    } else {
      res.statusCode = 401;
      res.end('{"error":"Login required"}');
    }
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const origin = 'https://fixture-test.trycloudflare.com';
  const proxy = createTunnelProxy({ origin, directory, backendPort: backend.address().port });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    proxy.closeConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => backend.close(resolve))]);
    await rm(directory, { recursive: true, force: true });
  });
  function request(url, { method = 'GET', headers = {}, data } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: proxy.address().port, path: url, method,
        headers: { Host: new URL(origin).host, ...headers },
      }, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject); req.end(data);
    });
  }
  assert.equal((await request('/')).status, 200);
  for (const url of ['/.env', '/backend/.env', '/@fs/config.h', '/config.h', '/dev.db', '/missing.js']) {
    const result = await request(url);
    assert.equal(result.status, 404, url);
    assert.ok(!result.body.includes('SHOULD_NOT_BE_PUBLIC'));
  }
  assert.equal((await request('/api/telemetry', { method: 'POST' })).status, 403);
  assert.equal((await request('/api/odometry/', { method: 'POST' })).status, 403);
  assert.equal((await request('/api/auth/me', { headers: { 'x-api-key': 'a-guess' } })).status, 403);
  assert.equal(captured.length, 0);
  assert.equal((await request('/api/auth/me', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request('/', { headers: { Host: 'evil.example' } })).status, 403);
  const protectedData = await request('/api/telemetry/history', { headers: { Origin: origin } });
  assert.equal(protectedData.status, 401);
  assert.equal(captured.at(-1).headers['x-forwarded-host'], new URL(origin).host);
  assert.equal(captured.at(-1).headers['x-forwarded-proto'], 'https');
  assert.equal(captured.at(-1).headers.origin, 'http://localhost:5173');
  const login = await request('/api/auth/login', { method: 'POST', headers: { Origin: origin } });
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'][0], /;\s*Secure/);
  assert.match(login.headers['set-cookie'][0], /HttpOnly/);
  const socketPath = '/socket.io/?EIO=4&transport=polling&sid=fixture';
  const data = '42["trajectory:start",{"deviceId":"FIXTURE"}]';
  assert.equal((await request(socketPath, { method: 'POST', headers: { Origin: origin }, data })).status, 401);
  const command = await request(socketPath, { method: 'POST',
    headers: { Origin: origin, Cookie: 'drobot_session=fixture' }, data });
  assert.equal(command.status, 200);
  assert.equal(command.body, data);
  assert.throws(() => createTunnelProxy({ origin: 'http://evil.example', directory }));
});
