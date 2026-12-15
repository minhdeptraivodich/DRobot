import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { cameraViewIdentity, isLocalCameraRequest, isMonitoringCameraRequest } from './camera.mjs';

const maxJpeg = 1024 * 1024;
const startJpeg = Buffer.from([0xff, 0xd8]), endJpeg = Buffer.from([0xff, 0xd9]);
const boundary = 'drobot-fire-frame';
const alertHoldMs = 5000;
const workerPath = fileURLToPath(new URL('../fire/worker.py', import.meta.url));
const modelPath = fileURLToPath(new URL('../../.tools/fire-model/best.onnx', import.meta.url));

// Only keep a bounded fragment while extracting each JPEG from the MJPEG stream.
export function jpegSampler(emit) {
  let pending = Buffer.alloc(0);
  return chunk => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const begin = pending.indexOf(startJpeg);
      if (begin < 0) { pending = pending.subarray(Math.max(0, pending.length - 1)); return; }
      const end = pending.indexOf(endJpeg, begin + 2);
      if (end < 0) {
        pending = pending.length - begin <= maxJpeg ? pending.subarray(begin) : Buffer.alloc(0);
        return;
      }
      if (end + 2 - begin <= maxJpeg) emit(pending.subarray(begin, end + 2));
      pending = pending.subarray(end + 2);
    }
  };
}

function makeWorker(python, model) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|userprofile|localappdata|programfiles|programfiles\(x86\)|home)$/i.test(key)));
  const child = spawn(python, ['-u', workerPath, model], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pending, ended = false;
  function finish(error, result) {
    const current = pending;
    if (!current) return;
    pending = undefined; clearTimeout(current.timer);
    if (error) current.reject(error); else current.resolve(result);
  }
  function close() {
    if (ended) return;
    ended = true;
    finish(new Error('Detector unavailable.'));
    child.kill();
  }
  reader.on('line', line => {
    if (line.length > maxJpeg * 1.4 + 50) { close(); return; }
    try { finish(null, JSON.parse(line)); } catch { close(); }
  });
  child.on('error', close);
  child.on('exit', close);
  child.stdin.on('error', close);
  child.stderr.resume();
  function reply(timeout, frame) {
    return new Promise((resolve, reject) => {
      if (ended || pending) { reject(new Error('Detector unavailable.')); return; }
      pending = { resolve, reject, timer: setTimeout(close, timeout) };
      if (frame) child.stdin.write(frame.toString('base64') + '\n');
    });
  }
  return { ready: () => reply(18000), annotate: frame => reply(5000, frame), close };
}

export function createFireDetector({ python = 'python', model = modelPath } = {}) {
  let owner = null;
  const authorizedConnection = req => isLocalCameraRequest(req) || isMonitoringCameraRequest(req);
  const available = req => authorizedConnection(req) && existsSync(model);
  function ownsView(req) {
    const id = authorizedConnection(req) && cameraViewIdentity(req);
    return id && owner?.id?.viewer === id.viewer && owner.id.view === id.view ? owner : null;
  }
  const stopViewer = req => ownsView(req)?.cancel();
  const status = req => ({ fire: (ownsView(req)?.fireUntil ?? 0) > Date.now() });
  async function view(req, res, camera) {
    if (!available(req) || !camera.available(req)) return 404;
    if (req.method === 'HEAD') return 204;
    const id = cameraViewIdentity(req);
    if (owner) {
      if (!id || owner.id?.viewer !== id.viewer) return 429;
      if (id.view <= owner.id.view) return 409;
      owner.cancel();
    }
    const worker = makeWorker(python, model);
    const session = owner = { id, fireUntil: 0, cancel() { release(); res.destroy(); } };
    function release() {
      worker.close();
      if (owner === session) owner = null;
    }
    res.once('close', release);
    try {
      if ((await worker.ready()).ready !== true) return 503;
      if (res.destroyed) return;
      return await camera.stream(req, res, async (upstream, outgoing, signal) => {
        outgoing.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Accel-Buffering': 'no' });
        let inflight, nextAt = 0;
        const parse = jpegSampler(frame => {
          if (signal.aborted || inflight || Date.now() < nextAt || outgoing.writableNeedDrain) return;
          nextAt = Date.now() + 700;
          inflight = worker.annotate(frame).then(result => {
            if (signal.aborted || !result?.jpeg) return;
            const image = Buffer.from(result.jpeg, 'base64');
            if (image.length > maxJpeg || !image.subarray(0, 2).equals(startJpeg)) return;
            if (result.fire === true) session.fireUntil = Date.now() + alertHoldMs;
            outgoing.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${image.length}\r\n\r\n`);
            outgoing.write(image); outgoing.write('\r\n');
          }).catch(() => { if (!signal.aborted) outgoing.destroy(); })
            .finally(() => { inflight = undefined; });
        });
        for await (const chunk of upstream) { if (signal.aborted) break; parse(chunk); }
        await inflight;
        if (!signal.aborted) outgoing.end();
      });
    } catch {
      if (!res.destroyed && !res.headersSent) return 503;
      if (!res.destroyed) res.destroy();
    } finally {
      res.off('close', release);
      release();
    }
  }
  return { available, view, status, stopViewer, close: () => owner?.cancel() };
}
