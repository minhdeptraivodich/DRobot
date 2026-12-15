import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const gatewayPort = 8788, webPort = 3100;
const paths = new Set(['/', '/dashboard.css', '/dashboard.js', '/api/status', '/api/history', '/api/runs', '/api/camera', '/api/camera/fire/status']);
const runRead = /^\/api\/runs\/[A-Za-z0-9_-]{1,96}\/(?:sensors\/)?(?:preview|csv)$/;
const forwarded = ['content-type', 'content-length', 'content-disposition', 'cache-control', 'www-authenticate',
  'x-content-type-options', 'content-security-policy', 'referrer-policy', 'cross-origin-resource-policy', 'x-accel-buffering'];

export function createDataGateway(port = webPort) {
  return createServer((req, res) => {
    const sendError = code => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: code === 405 ? 'Thao tác không được phép qua tunnel giám sát.' :
        code === 403 ? 'Chỉ thao tác camera từ trang giám sát đang mở.' :
          code === 400 ? 'Yêu cầu lưu IP không hợp lệ.' :
            code === 502 ? 'Không kết nối được Web 3100.' : 'Không tìm thấy trang.' }));
    };
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { sendError(400); return; }
    const fire = url.pathname === '/api/camera/fire';
    const stream = url.pathname === '/api/camera/stream' || fire;
    const stop = req.method === 'POST' && url.pathname === '/api/camera/stop';
    const save = req.method === 'PUT' && url.pathname === '/api/camera';
    if (!stop && !save && req.method !== 'GET' && req.method !== 'HEAD') { sendError(405); return; }
    if (!stop && !stream && !paths.has(url.pathname) && !runRead.test(url.pathname)) { sendError(404); return; }

    const headers = { Host: `127.0.0.1:${port}`, 'X-Forwarded-Proto': 'https' };
    if (stream || stop || url.pathname === '/api/camera' || url.pathname === '/api/camera/fire/status') {
      if (req.headers['sec-fetch-site'] === 'cross-site') { sendError(403); return; }
      // This marker is generated here, never taken from the public request.
      headers['X-DRobot-Monitor-Camera'] = 'view';
    }
    if (stop || save) {
      const host = req.headers.host ?? '';
      const action = save ? 'save-ip' : 'stop-view';
      if (!/^[a-z0-9-]+\.trycloudflare\.com$/i.test(host) || req.headers.origin !== `https://${host}` ||
          req.headers['x-camera-action'] !== action ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        req.resume(); sendError(403); return;
      }
      headers['X-Camera-Action'] = action;
      if (save) {
        const size = Number(req.headers['content-length']);
        if (req.headers['content-type'] !== 'application/json' || !Number.isInteger(size) || size < 2 || size > 256) {
          req.resume(); sendError(400); return;
        }
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = size;
      } else req.resume();
    }
    if (req.headers.authorization) headers.Authorization = req.headers.authorization;
    const up = request({ host: '127.0.0.1', port, method: req.method, headers, path: `${url.pathname}${url.search}`,
      timeout: fire ? 35000 : 12000, agent: false }, incoming => {
      const out = {};
      for (const key of forwarded) if (incoming.headers[key] !== undefined) out[key] = incoming.headers[key];
      if (stream && incoming.statusCode === 200) out['cache-control'] = 'no-store, no-transform';
      res.writeHead(incoming.statusCode ?? 502, out);
      incoming.on('error', () => res.destroy());
      incoming.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('Web 3100 timeout')));
    up.on('error', () => { if (!res.destroyed) sendError(502); });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    if (save) req.pipe(up);
    else up.end();
  });
}

export function retryableQuickTunnelError(line) {
  return /^failed to request quick tunnel:/i.test(line) &&
    /(?:forcibly closed|connection reset|unexpected eof|i\/o timeout|timed out|context deadline exceeded)/i.test(line);
}

async function main() {
  let probe;
  try {
    probe = await fetch(`http://127.0.0.1:${webPort}/api/status`,
      { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(4000) });
  } catch {}
  if (probe?.status !== 401 || !/^Basic realm="Robot Data Server"(?:,|$)/i.test(probe.headers.get('www-authenticate') ?? '')) {
    throw new Error('Hãy bật Web dữ liệu cổng 3100 trước. Web phải yêu cầu đăng nhập.');
  }
  const bundled = fileURLToPath(new URL('../.tools/cloudflared.exe', import.meta.url));
  const binary = existsSync(bundled) ? bundled : 'cloudflared.exe';
  const config = fileURLToPath(new URL('./data-quick-tunnel.yml', import.meta.url));
  const gateway = createDataGateway();
  await new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(gatewayPort, '127.0.0.1', resolve);
  });
  const args = ['tunnel', '--config', config, '--no-autoupdate', '--protocol', 'http2',
    '--url', `http://127.0.0.1:${gatewayPort}`];
  let child;
  const stop = new AbortController();
  function interrupt() { stop.abort(); child?.kill(); }
  function attempt() {
    return new Promise(resolve => {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let link, ready = false, announced = false, transient = false;
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on('line', line => {
          console.log(line);
          transient ||= retryableQuickTunnelError(line);
          // The failed POST log includes the API URL, which is not a public tunnel URL.
          link ??= line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com\b/i)?.[0];
          if (line.includes('Registered tunnel connection')) ready = true;
          if (link && ready && !announced) {
            announced = true;
            console.log(`HTTPS_URL=${link}`);
            console.log('Link cần đăng nhập Web 3100. Nhấn Ctrl+C để tắt tunnel.');
          }
        });
      }
      child.once('error', error => {
        console.error(error.code === 'ENOENT' ? 'Không tìm thấy cloudflared.exe.' : 'Không mở được Cloudflare Tunnel.');
      });
      child.once('close', code => {
        child = undefined;
        resolve({ code: code ?? 1, retry: !link && !ready && transient });
      });
    });
  }
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
  for (const sig of signals) process.on(sig, interrupt);
  try {
    for (let n = 1; n <= 3 && !stop.signal.aborted; n++) {
      console.log(`Đang xin link Cloudflare Quick Tunnel cho Web dữ liệu 3100 (lần ${n}/3)…`);
      const { code, retry } = await attempt();
      if (!retry || !code || n === 3 || stop.signal.aborted) {
        if (!stop.signal.aborted) process.exitCode = code;
        break;
      }
      console.log('Kết nối tới API Cloudflare bị ngắt. Đang đợi để thử lại…');
      await delay(n * 2000, undefined, { signal: stop.signal }).catch(error => {
        if (!stop.signal.aborted) throw error;
      });
    }
  } finally {
    for (const sig of signals) process.off(sig, interrupt);
    gateway.close();
    gateway.closeAllConnections();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch (error) { console.error(error.code === 'EADDRINUSE' ? 'Cổng nội bộ 8788 đang bận; không mở thêm tunnel.' : error.message); process.exitCode = 1; }
}
