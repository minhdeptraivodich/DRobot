import { createHash, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connect } from 'mqtt';
import { collect } from './collector.mjs';
import { makeInflux, ranges } from './influx.mjs';
import { topicFor, validId } from './telemetry.mjs';
import { createRunArchive, runArchiveSource } from './run-archive.mjs';
import { createCameraProxy, isLocalCameraRequest, isMonitoringCameraRequest, loadCamera, loadTunnelCameraIps } from './camera.mjs';
import { cameraAtIp, readCameraIp, saveCameraIp } from './camera-settings.mjs';
import { loadMq2Calibration, presentSensorPreview, withMq2Ppm } from './mq2-ppm.mjs';
import { createFireDetector } from './fire-detection.mjs';

function loadConfig(env) {
  const deviceId = env.ROBOT_ID || 'ROBOT_01', source = env.MQTT_SOURCE || 'push';
  topicFor(deviceId, source);
  const port = Number(env.PORT || 3100), mqttPort = Number(env.MQTT_PORT || 8883);
  if ([port, mqttPort].some(p => !Number.isInteger(p) || p < 1 || p > 65535)) throw new Error('PORT hoặc MQTT_PORT không hợp lệ.');
  if (!env.MQTT_HOST || !/^[a-z0-9.-]+$/i.test(env.MQTT_HOST) || !env.MQTT_USERNAME || !env.MQTT_PASSWORD) {
    throw new Error('Cần cấu hình broker và tài khoản EMQX chỉ subscribe.');
  }
  const username = env.AUTH_USERNAME, hash = /^scrypt\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(env.AUTH_PASSWORD_HASH || '');
  const salt = hash && Buffer.from(hash[1], 'base64url'), expected = hash && Buffer.from(hash[2], 'base64url');
  if (!username || !/^[\w.-]{3,64}$/.test(username) || salt?.length !== 16 || expected?.length !== 64) {
    throw new Error('Cần AUTH_USERNAME và AUTH_PASSWORD_HASH hợp lệ; không đặt mật khẩu thô.');
  }
  const url = new URL(env.INFLUX_URL || 'http://127.0.0.1:8086');
  if ((!['http:', 'https:'].includes(url.protocol)) || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash || !env.INFLUX_ORG || !validId(env.INFLUX_BUCKET) || !env.INFLUX_TOKEN) {
    throw new Error('Cần URL InfluxDB (HTTP chỉ loopback), org, bucket và token hợp lệ.');
  }
  return { port, deviceId, source, username, salt, expected,
    mqtt: { url: `mqtts://${env.MQTT_HOST}:${mqttPort}`, username: env.MQTT_USERNAME, password: env.MQTT_PASSWORD,
      ca: env.MQTT_CA_PATH ? readFileSync(env.MQTT_CA_PATH) : undefined },
    influx: { url, org: env.INFLUX_ORG, bucket: env.INFLUX_BUCKET, token: env.INFLUX_TOKEN, deviceId } };
}

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
  '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
};
const publicFiles = new Map(Object.entries(assets).map(([path, [file, type]]) =>
  [path, { type, bytes: readFileSync(new URL(`../public/${file}`, import.meta.url)) }]));

export function createMonitorHttp(config, collector, influx, archive, camera = createCameraProxy(), fire = null) {
  let failed = 0, windowStart = 0;
  let acceptedDigest, acceptedUntil = 0;
  const cachedReads = new Map();
  const usernameHash = createHash('sha256').update(config.username).digest();
  function authenticate(req) {
    const input = req.headers.authorization;
    if (!input || input.length > 1800 || !/^Basic [A-Za-z0-9+/=]+$/i.test(input)) return false;
    const now = Date.now();
    const digest = createHash('sha256').update(input).digest();
    if (acceptedDigest && now < acceptedUntil && timingSafeEqual(acceptedDigest, digest)) return true;
    if (now - windowStart > 60_000) { windowStart = now; failed = 0; }
    if (failed >= 8) return false;
    const pair = Buffer.from(input.slice(6), 'base64').toString('utf8'), separator = pair.indexOf(':');
    if (separator < 1) return false;
    const user = createHash('sha256').update(pair.slice(0, separator)).digest();
    const hash = scryptSync(pair.slice(separator + 1), config.salt, config.expected.length);
    if (timingSafeEqual(user, usernameHash) && timingSafeEqual(hash, config.expected)) {
      failed = 0; acceptedDigest = digest; acceptedUntil = now + 300_000; return true;
    }
    failed++; return false;
  }
  const history = range => {
    const now = Date.now(), existing = cachedReads.get(range);
    if (existing && now < existing.until) return existing.result;
    const result = influx.read(range);
    cachedReads.set(range, { until: now + 5000, result });
    void result.catch(() => { if (cachedReads.get(range)?.result === result) cachedReads.delete(range); });
    return result;
  };
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    const send = (code, data, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : Buffer.isBuffer(data) ? data : JSON.stringify(data));
    };
    if (!authenticate(req)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Robot Data Server", charset="UTF-8"');
      send(401, { error: 'Cần đăng nhập Dashboard.' }); return;
    }
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const runPath = /^\/api\/runs\/([A-Za-z0-9_-]{1,96})(?:\/(?:(sensors)\/)?(preview|csv))?$/.exec(url.pathname);
      if (req.method === 'POST' && url.pathname === '/api/camera/stop') {
        const local = isLocalCameraRequest(req) && req.headers.origin === `http://${req.headers.host}`;
        if ((!local && !isMonitoringCameraRequest(req)) || req.headers['x-camera-action'] !== 'stop-view' ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
          req.resume(); send(403, { error: 'Chỉ có thể dừng luồng từ trang giám sát đang mở.' }); return;
        }
        req.resume();
        fire?.stopViewer(req);
        camera.stopViewer(req);
        res.writeHead(204).end(); return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/camera') {
        const local = isLocalCameraRequest(req) && req.headers.origin === `http://${req.headers.host}`;
        if (!camera.status(req).editable || req.headers['x-camera-action'] !== 'save-ip' ||
            (!local && !isMonitoringCameraRequest(req)) ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
          req.resume(); send(403, { error: 'Chưa cho phép đổi IP camera từ kết nối này.' }); return;
        }
        const bytes = Number(req.headers['content-length']);
        if (req.headers['content-type'] !== 'application/json' || !Number.isSafeInteger(bytes) || bytes < 2 || bytes > 256) {
          req.resume(); send(400, { error: 'Yêu cầu lưu IP không hợp lệ.' }); return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { send(400, { error: 'Yêu cầu lưu IP không hợp lệ.' }); return; }
        const code = await camera.setIp(req, body?.ip);
        if (code === 200) { send(200, camera.status(req)); return; }
        send(code, { error: code === 400 ? 'Nhập địa chỉ IPv4 nội bộ, ví dụ 192.168.137.213.' :
          code === 409 ? 'Đang lưu IP camera. Hãy thử lại.' : 'Không thể lưu IP này từ kết nối hiện tại.' });
        return;
      }
      if (archive && req.method === 'DELETE' && runPath && !runPath[3]) {
        if (req.headers['x-run-archive-action'] !== 'delete' ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
          send(403, { error: 'Chỉ có thể xóa từ Dashboard.' }); return;
        }
        if (!await archive.delete(runPath[1])) { send(404, { error: 'Không tìm thấy lượt chạy.' }); return; }
        res.writeHead(204).end(); return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { send(405, { error: 'Thao tác không được hỗ trợ.' }); return; }
      if (url.pathname === '/api/camera') {
        const status = camera.status(req);
        send(200, fire && status.available && fire.available(req) ? { ...status, fire: true } : status); return;
      }
      if (url.pathname === '/api/camera/fire/status') {
        send(200, fire?.status(req) ?? { fire: false }); return;
      }
      if (url.pathname === '/api/camera/stream' || url.pathname === '/api/camera/fire') {
        const code = url.pathname.endsWith('/fire') ? (fire ? await fire.view(req, res, camera) : 404) : await camera.stream(req, res);
        if (code && !res.destroyed) {
          if (code === 204) res.writeHead(code).end();
          else send(code, { error: { 404: 'Camera chưa được bật cho kết nối này.', 409: 'Luồng này đã được thay bằng lượt xem mới.',
            424: 'Kiểm tra tên đăng nhập và mật khẩu IP Webcam.',
            429: 'Camera đang có quá nhiều người xem.',
            502: 'Không nhận được video từ điện thoại.', 503: 'Không khởi động được bộ nhận diện.' }[code] });
        }
        return;
      }
      if (archive && url.pathname === '/api/runs') {
        const page = Number(url.searchParams.get('page') ?? '1');
        if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) { send(400, { error: 'Trang không hợp lệ.' }); return; }
        send(200, archive.list(page)); return;
      }
      if (archive && runPath) {
        const [, id, sensors, action] = runPath, kind = sensors || 'trajectory';
        if (action === 'preview') {
          const item = await archive.preview(id, kind);
          if (item) { send(200, sensors ? presentSensorPreview(item, config.mq2) : item); return; }
          if (sensors && archive.get(id)) { send(202, { pending: true }); return; }
        }
        if (action === 'csv') {
          const file = archive.get(id, kind);
          const handle = file && await open(file.path, 'r').catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (handle) {
            try {
              res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': file.bytes,
                'Content-Disposition': `attachment; filename="${kind}-${id}.csv"` });
              if (req.method === 'HEAD') res.end();
              else await pipeline(handle.createReadStream({ autoClose: false }), res);
            } finally { await handle.close(); }
            return;
          }
        }
        send(404, { error: 'Không tìm thấy lượt chạy.' }); return;
      }
      const asset = publicFiles.get(url.pathname);
      if (asset) { send(200, asset.bytes, asset.type); return; }
      if (url.pathname === '/api/status') {
        const state = collector.state();
        send(200, { ...state, latest: withMq2Ppm(state.latest, config.mq2), mq2Gas: config.mq2?.gas ?? null }); return;
      }
      if (url.pathname === '/api/history') {
        const range = url.searchParams.get('range') || '15m';
        if (!Object.hasOwn(ranges, range)) { send(400, { error: 'Khoảng thời gian không hợp lệ.' }); return; }
        const data = await history(range);
        send(200, { data: config.mq2 ? data.map(sample => withMq2Ppm(sample, config.mq2)) : data, mq2Gas: config.mq2?.gas ?? null });
        return;
      }
      send(404, { error: 'Không tìm thấy trang.' });
    } catch {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      send(503, { error: req.url?.startsWith('/api/camera') ? 'Không lưu được IP camera trên máy chủ.' :
        req.url?.startsWith('/api/runs') ? 'Không truy cập được kho CSV. Kiểm tra thư mục lưu.' :
        'Không đọc được InfluxDB. Kiểm tra dịch vụ, bucket và token.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = loadConfig(process.env);
    try { config.mq2 = loadMq2Calibration(process.env); }
    catch { console.warn('Chưa hiển thị ppm MQ‑2: kiểm tra các thông số hiệu chuẩn trong .env.'); }
    let cameraConfig;
    try { cameraConfig = loadCamera(process.env); }
    catch { console.warn('Camera chưa bật: kiểm tra CAMERA_URL và thông tin đăng nhập camera trong .env.'); }
    const cameraSettings = fileURLToPath(new URL('../.camera-settings.json', import.meta.url));
    try {
      const saved = await readCameraIp(cameraSettings);
      if (saved) cameraConfig = cameraAtIp(cameraConfig, saved);
    } catch { console.warn('Không đọc được IP camera đã lưu. Dùng địa chỉ trong .env.'); }
    let tunnelIps;
    try { tunnelIps = loadTunnelCameraIps(process.env.CAMERA_TUNNEL_ALLOWED_IPS); }
    catch { console.warn('Không bật đổi IP camera qua tunnel: kiểm tra CAMERA_TUNNEL_ALLOWED_IPS.'); }
    const camera = createCameraProxy(cameraConfig, undefined, async (current, ip) => {
      const next = cameraAtIp(current, ip);
      await saveCameraIp(cameraSettings, ip);
      return next;
    }, tunnelIps);
    const influx = makeInflux(config.influx);
    const archive = await createRunArchive({ directory: fileURLToPath(new URL('../run-archive/', import.meta.url)),
      deviceId: config.deviceId, source: runArchiveSource(process.env), readRunTelemetry: influx.readRun });
    const client = connect(config.mqtt.url, { username: config.mqtt.username, password: config.mqtt.password, ca: config.mqtt.ca,
      rejectUnauthorized: true, clean: true, reconnectPeriod: 2000, connectTimeout: 5000, queueQoSZero: false });
    const collector = collect(client, influx, config);
    const fire = createFireDetector({ python: process.env.FIRE_PYTHON || 'python' });
    const server = createMonitorHttp(config, collector, influx, archive, camera, fire);
    server.once('error', async error => { console.error(`Không mở được Web Server: ${error.code ?? 'lỗi cổng'}.`); await collector.stop(); process.exitCode = 1; });
    server.listen(config.port, '127.0.0.1', () => {
      archive.start();
      console.log(`Robot Data Server: http://127.0.0.1:${config.port}`);
    });
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
    for (const signal of signals) process.once(signal, () => { fire.close(); camera.close(); server.close(); void collector.stop(); void archive.close(); });
  } catch (error) { console.error(`Không khởi động được: ${error.message}`); process.exitCode = 1; }
}
