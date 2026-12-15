import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createCameraProxy } from './camera.mjs';
import { createFireDetector } from './fire-detection.mjs';
import { createMonitorHttp } from './server.mjs';
import { createDataGateway } from '../../scripts/data-quick-tunnel.mjs';

const sample = process.env.FIRE_TEST_JPEG;
test('real ONNX detector annotates a fixture stream through the authenticated monitoring gateway',
  { skip: !sample, timeout: 30000 }, async () => {
    const jpeg = await readFile(sample);
    const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const close = server => new Promise(resolve => server.close(resolve));
    const phone = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=fixture' });
      const frame = () => {
        res.write(`--fixture\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
        res.write(jpeg); res.write('\r\n');
      };
      const timer = setInterval(frame, 400);
      res.once('close', () => clearInterval(timer));
      frame();
    });
    const camera = createCameraProxy({ url: new URL(`http://127.0.0.1:${await listen(phone)}/video`) });
    const fire = createFireDetector({ python: process.env.FIRE_PYTHON || 'python' });
    const username = 'fixture', password = 'fixture-password-not-for-production', salt = randomBytes(16);
    const web = createMonitorHttp({ username, salt, expected: scryptSync(password, salt, 64) }, {}, {}, undefined, camera, fire);
    const gateway = createDataGateway(await listen(web));
    const abort = new AbortController();
    try {
      const origin = `http://127.0.0.1:${await listen(gateway)}`;
      const headers = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
      const viewer = '1'.repeat(32), query = `viewer=${viewer}&view=1`;
      const fireStatus = `${origin}/api/camera/fire/status?${query}`;
      assert.equal((await fetch(`${origin}/api/camera/fire`)).status, 401);
      assert.equal((await fetch(fireStatus)).status, 401);
      assert.equal((await (await fetch(`${origin}/api/camera`, { headers })).json()).fire, true);
      assert.deepEqual(await (await fetch(fireStatus, { headers })).json(), { fire: false });
      const video = await fetch(`${origin}/api/camera/fire?${query}`, { headers, signal: abort.signal });
      assert.equal(video.status, 200);
      assert.match(video.headers.get('content-type'), /boundary=drobot-fire-frame/);
      assert.equal(video.headers.get('cache-control'), 'no-store, no-transform');
      const reader = video.body.getReader();
      let seen = Buffer.alloc(0);
      while (seen.length < 1024 * 1024 + 128) {
        const { value, done } = await reader.read();
        if (done) break;
        seen = Buffer.concat([seen, value]);
        if (seen.indexOf(Buffer.from([0xff, 0xd9])) >= 0) break;
      }
      const start = seen.indexOf(Buffer.from([0xff, 0xd8])), end = seen.indexOf(Buffer.from([0xff, 0xd9]));
      assert.ok(start >= 0 && end > start, 'expected an annotated JPEG');
      assert.notDeepEqual(seen.subarray(start, end + 2), jpeg);
      assert.deepEqual(await (await fetch(fireStatus, { headers })).json(), { fire: true });
      assert.deepEqual(await (await fetch(fireStatus.replace('view=1', 'view=2'), { headers })).json(), { fire: false });
      await reader.cancel();
      fire.close();
      assert.deepEqual(await (await fetch(fireStatus, { headers })).json(), { fire: false });
    } finally {
      abort.abort(); fire.close(); camera.close();
      await Promise.all([close(gateway), close(web), close(phone)]);
    }
  });
