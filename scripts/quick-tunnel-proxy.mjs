import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

// A temporary HTTPS entrypoint serving only built frontend assets, never the
// workspace/Vite source tree. Device ingest remains private to the local backend.
export function createTunnelProxy({ origin, directory, backendPort = 3001 }) {
  const publicUrl = new URL(origin);
  if (publicUrl.protocol !== 'https:' || !/^[a-z0-9-]+\.trycloudflare\.com$/.test(publicUrl.hostname) ||
      publicUrl.port || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('Expected one exact HTTPS Quick Tunnel origin.');
  }
  const root = path.resolve(directory);
  const sockets = new Set();
  function problem(response, code, message) {
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ success: false, error: message }));
  }
  function allowed(request) {
    const host = request.headers.host ?? '';
    // Loopback is used only by the launcher's local readiness check.
    if (host !== publicUrl.host && !/^127\.0\.0\.1:\d+$/.test(host)) return false;
    return !request.headers.origin || request.headers.origin === publicUrl.origin;
  }
  function headersFor(request, websocket = false) {
    const headers = { ...request.headers };
    for (const name of Object.keys(headers)) {
      if (name === 'x-api-key' || name.startsWith('x-forwarded-')) delete headers[name];
    }
    headers.host = `127.0.0.1:${backendPort}`;
    headers['x-forwarded-host'] = publicUrl.host;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-for'] = '127.0.0.1';
    // The gateway has already checked the exact public Origin. Translate it to
    // the existing local frontend Origin, so a running backend need not restart.
    if (request.headers.origin) headers.origin = 'http://localhost:5173';
    if (!websocket) { delete headers.upgrade; headers.connection = 'close'; }
    return headers;
  }
  function secureCookies(headers) {
    const outgoing = { ...headers };
    if (outgoing['access-control-allow-origin']) outgoing['access-control-allow-origin'] = publicUrl.origin;
    if (outgoing['set-cookie']) outgoing['set-cookie'] = outgoing['set-cookie'].map(cookie =>
      /;\s*secure(?:;|$)/i.test(cookie) ? cookie : `${cookie}; Secure`);
    return outgoing;
  }
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    if (!allowed(request)) { problem(response, 403, 'Host or Origin is not allowed.'); return; }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      if (pathname.includes('\0') || pathname.includes('\\')) throw new Error();
    } catch { problem(response, 400, 'Invalid URL.'); return; }
    if (pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/socket.io/')) {
      // An API key distributed with a demo must never authorize public writes.
      // Do not rotate the local key here: that could break existing devices.
      const ingest = /^\/api\/(?:telemetry|odometry)\/?$/i.test(pathname);
      if (request.headers['x-api-key'] !== undefined || (ingest && !['GET', 'HEAD'].includes(request.method))) {
        problem(response, 403, 'Device ingest is not exposed through this temporary tunnel.'); return;
      }
      const upstream = http.request({
        hostname: '127.0.0.1', port: backendPort, method: request.method,
        path: request.url, headers: headersFor(request), timeout: 30_000,
      }, incoming => {
        response.writeHead(incoming.statusCode ?? 502, secureCookies(incoming.headers));
        incoming.on('error', () => response.destroy());
        incoming.pipe(response);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('Backend timeout')));
      upstream.on('error', () => problem(response, 502, 'Backend is unavailable.'));
      request.on('aborted', () => upstream.destroy());
      request.pipe(upstream);
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) { problem(response, 405, 'Method not allowed.'); return; }
    const relative = pathname.replace(/^\/+/, '');
    // No dotfiles, Vite internals, source code, database or configuration files.
    if (relative.split('/').some(part => part.startsWith('.') || part.startsWith('@')) ||
        /\.(?:env|db|ts|tsx|h|ino|pem|crt|docx?|pdf|csv|ps1|bat)$/i.test(relative)) {
      problem(response, 404, 'Not found.'); return;
    }
    let filename = path.resolve(root, relative || 'index.html');
    if (filename !== root && !filename.startsWith(root + path.sep)) { problem(response, 404, 'Not found.'); return; }
    try {
      let info = await stat(filename).catch(() => null);
      if (!info?.isFile()) {
        if (path.extname(relative)) { problem(response, 404, 'Not found.'); return; }
        filename = path.join(root, 'index.html');
        info = await stat(filename);
      }
      const extension = path.extname(filename).toLowerCase();
      if (!mime[extension]) { problem(response, 404, 'Not found.'); return; }
      response.writeHead(200, {
        'Content-Type': mime[extension], 'Content-Length': info.size,
        'Cache-Control': extension === '.html' ? 'no-store' : 'public, max-age=3600',
      });
      if (request.method === 'HEAD') response.end();
      else createReadStream(filename).on('error', () => response.destroy()).pipe(response);
    } catch { problem(response, 503, 'Build the frontend before starting the tunnel.'); }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => {
    if (!allowed(request) || !request.url?.startsWith('/socket.io/') || request.headers['x-api-key']) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    // Authentication is still enforced by the backend's Socket.IO middleware.
    const upstream = http.request({
      hostname: '127.0.0.1', port: backendPort, path: request.url,
      headers: headersFor(request, true), timeout: 15_000,
    });
    upstream.on('upgrade', (incoming, remote, remoteHead) => {
      sockets.add(remote);
      remote.on('close', () => sockets.delete(remote));
      socket.write(`HTTP/1.1 ${incoming.statusCode} ${incoming.statusMessage}\r\n` +
        Object.entries(incoming.headers).map(([key, value]) =>
          `${key}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`).join('') + '\r\n');
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      socket.on('error', () => remote.destroy());
      remote.on('error', () => socket.destroy());
      socket.on('close', () => remote.destroy());
      remote.on('close', () => socket.destroy());
      remote.pipe(socket).pipe(remote);
    });
    upstream.on('response', incoming => {
      incoming.resume();
      socket.end(`HTTP/1.1 ${incoming.statusCode ?? 502} Rejected\r\nConnection: close\r\n\r\n`);
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.end();
  });
  server.closeConnections = () => { for (const socket of sockets) socket.destroy(); };
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createTunnelProxy({
    origin: process.env.PUBLIC_TUNNEL_ORIGIN,
    directory: fileURLToPath(new URL('../frontend/dist/', import.meta.url)),
  });
  server.listen(8787, '127.0.0.1', () => console.log('Temporary HTTPS proxy: 127.0.0.1:8787'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.closeConnections();
    server.close();
  });
}
