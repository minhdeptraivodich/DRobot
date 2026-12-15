import { request } from 'node:http';
import { isIPv4 } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes } from 'node:crypto';

const cameraType = /^multipart\/x-mixed-replace\s*;\s*boundary\s*=\s*(?:"[A-Za-z0-9'()+_,.\/:=?-]{1,70}"|[A-Za-z0-9'()+_,.\/:=?-]{1,70})\s*$/i;
export function privateHost(host) {
  if (typeof host !== 'string' || !isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function loadTunnelCameraIps(raw = '') {
  const ips = [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))];
  if (ips.length > 10 || ips.some(ip => !privateHost(ip))) throw new Error('Danh sách IP camera qua tunnel không hợp lệ.');
  return ips;
}

export function loadCamera(env) {
  if (!env.CAMERA_URL) return undefined;
  const url = new URL(env.CAMERA_URL);
  if (url.protocol !== 'http:' || !privateHost(url.hostname) || url.pathname !== '/video' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('CAMERA_URL cần có dạng http://IP-noi-bo:8080/video.');
  }
  const { CAMERA_USERNAME: user, CAMERA_PASSWORD: password } = env;
  if ((user || password) && (!user || !password || user.includes(':'))) {
    throw new Error('Cần khai báo cả CAMERA_USERNAME và CAMERA_PASSWORD.');
  }
  return { url, allowRemote: env.CAMERA_REMOTE === '1', credentials: user ? { user, password } : undefined };
}

function answerChallenge(challenge, { user, password }, uri) {
  if (typeof challenge !== 'string') return undefined;
  if (/^Basic(?:\s|$)/i.test(challenge)) return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  if (!/^Digest\s/i.test(challenge)) return undefined;
  const fields = new Map();
  for (const [, key, quoted, bare] of challenge.matchAll(/([a-z][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gi)) {
    fields.set(key.toLowerCase(), quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1'));
  }
  const realm = fields.get('realm'), nonce = fields.get('nonce'), opaque = fields.get('opaque');
  if (!realm || !nonce || fields.get('userhash')?.toLowerCase() === 'true') return undefined;
  const algorithm = (fields.get('algorithm') ?? 'MD5').toUpperCase();
  const family = { MD5: 'md5', 'MD5-SESS': 'md5', 'SHA-256': 'sha256', 'SHA-256-SESS': 'sha256' }[algorithm];
  if (!family) return undefined;
  const offered = fields.get('qop')?.toLowerCase().split(',').map(x => x.trim());
  if (offered && !offered.includes('auth')) return undefined;
  const hash = value => createHash(family).update(value, 'utf8').digest('hex');
  const quote = value => `"${value.replace(/[\\"]/g, '\\$&')}"`;
  const nc = '00000001', cnonce = randomBytes(16).toString('hex');
  let a1 = hash(`${user}:${realm}:${password}`);
  if (algorithm.endsWith('-SESS')) a1 = hash(`${a1}:${nonce}:${cnonce}`);
  const a2 = hash(`GET:${uri}`);
  const response = offered ? hash(`${a1}:${nonce}:${nc}:${cnonce}:auth:${a2}`) : hash(`${a1}:${nonce}:${a2}`);
  const values = [`username=${quote(user)}`, `realm=${quote(realm)}`, `nonce=${quote(nonce)}`, `uri=${quote(uri)}`,
    `response=${quote(response)}`, `algorithm=${algorithm}`];
  if (opaque !== undefined) values.push(`opaque=${quote(opaque)}`);
  if (offered) values.push('qop=auth', `nc=${nc}`, `cnonce=${quote(cnonce)}`);
  else if (algorithm.endsWith('-SESS')) values.push(`cnonce=${quote(cnonce)}`);
  return `Digest ${values.join(', ')}`;
}

export function isLocalCameraRequest(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(req.headers.host ?? '') &&
    !Object.keys(req.headers).some(k => k === 'forwarded' || k.startsWith('x-forwarded-') || k.startsWith('cf-'));
}

export function isMonitoringCameraRequest(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    req.headers['x-drobot-monitor-camera'] === 'view' && req.headers['x-forwarded-proto'] === 'https';
}

export function cameraViewIdentity(req) {
  const query = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
  const viewer = query.get('viewer'), view = query.get('view');
  return /^[a-f0-9]{32}$/.test(viewer ?? '') && /^[1-9]\d{0,8}$/.test(view ?? '') ? { viewer, view: Number(view) } : null;
}

export function createCameraProxy(config, upstreamRequest = request, updateConfig, tunnelIps = []) {
  let updating = false;
  const active = new Set();
  const byViewer = new Map();
  const maxViewers = 3;
  const close = () => { for (const lease of active) lease.cancel(); };
  function available(req) {
    return !!config?.url && (config.allowRemote || isLocalCameraRequest(req) || isMonitoringCameraRequest(req));
  }
  const editable = req => !!updateConfig && (isLocalCameraRequest(req) || (tunnelIps.length > 0 && isMonitoringCameraRequest(req)));
  const status = req => {
    const local = isLocalCameraRequest(req), ip = config?.url?.hostname ?? '';
    return { available: available(req),
      ...(editable(req) ? (local ? { editable: true, ip } :
        { editable: true, ip: tunnelIps.includes(ip) ? ip : '', allowedIps: tunnelIps }) : {}),
      ...(available(req) && active.size >= maxViewers ? { busy: true } : {}) };
  };
  function stopViewer(req) {
    const id = (isLocalCameraRequest(req) || isMonitoringCameraRequest(req)) && cameraViewIdentity(req);
    const previous = id && byViewer.get(id.viewer);
    if (previous && previous.id.view === id.view) previous.cancel();
  }
  async function setIp(req, ip) {
    if (!editable(req)) return 403;
    if (!privateHost(ip)) return 400;
    if (!isLocalCameraRequest(req) && !tunnelIps.includes(ip)) return 403;
    if (updating) return 409;
    updating = true;
    try {
      const next = await updateConfig(config, ip);
      const changed = config?.url?.href !== next.url.href;
      config = next;
      if (changed) close();
      return 200;
    } finally { updating = false; }
  }
  async function stream(req, res, render = null) {
    if (!available(req)) return 404;
    const selected = config;
    if (req.method === 'HEAD') return 204;
    const id = cameraViewIdentity(req), previous = id && byViewer.get(id.viewer);
    if (previous) {
      if (previous.id.view >= id.view) return 409;
      previous.cancel();
    }
    if (active.size >= maxViewers) return 429;
    const controller = new AbortController();
    const { signal } = controller;
    const release = () => {
      active.delete(lease);
      if (id && byViewer.get(id.viewer) === lease) byViewer.delete(id.viewer);
      controller.abort();
    };
    const lease = { id, cancel() { release(); res.destroy(); } };
    active.add(lease);
    if (id) byViewer.set(id.viewer, lease);
    res.once('close', release);
    try {
      const headers = { Accept: 'multipart/x-mixed-replace', 'Accept-Encoding': 'identity' };
      const requestVideo = authorization => new Promise((resolve, reject) => {
        const connectTimeout = setTimeout(() => controller.abort(), 5000);
        const fetch = upstreamRequest(selected.url, { signal, headers: authorization ? { ...headers, Authorization: authorization } : headers,
          agent: false, method: 'GET' });
        fetch.once('response', result => { clearTimeout(connectTimeout); resolve(result); });
        fetch.once('error', error => { clearTimeout(connectTimeout); reject(error); });
        fetch.setTimeout(8000, () => controller.abort());
        fetch.end();
      });
      let upstream = await requestVideo();
      if (upstream.statusCode === 401) {
        const challenge = upstream.headers['www-authenticate'];
        upstream.destroy();
        const authorization = selected.credentials && answerChallenge(challenge, selected.credentials, selected.url.pathname);
        if (!authorization) return 424;
        upstream = await requestVideo(authorization);
        if (upstream.statusCode === 401) { upstream.destroy(); return 424; }
      }
      const type = upstream.headers['content-type'];
      if (upstream.statusCode !== 200 || !cameraType.test(type ?? '') ||
          (upstream.headers['content-encoding'] && upstream.headers['content-encoding'] !== 'identity')) {
        upstream.destroy();
        return 502;
      }
      if (render) { await render(upstream, res, signal); return; }
      res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin', 'X-Accel-Buffering': 'no' });
      await pipeline(upstream, res, { signal });
    } catch {
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); return; }
      return 502;
    } finally {
      res.off('close', release);
      release();
    }
  }
  return { available, status, setIp, stream, stopViewer, close };
}
