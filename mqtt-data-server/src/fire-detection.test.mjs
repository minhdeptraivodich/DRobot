import assert from 'node:assert/strict';
import test from 'node:test';
import { createFireDetector, jpegSampler } from './fire-detection.mjs';

test('samples split JPEGs without retaining an oversized frame', () => {
  const frames = [], consume = jpegSampler(jpeg => frames.push([...jpeg]));
  consume(Buffer.from([32, 45, 0xff]));
  consume(Buffer.from([0xd8, 3, 4, 0xff]));
  consume(Buffer.from([0xd9, 45, 0xff, 0xd8, 8, 0xff, 0xd9]));
  consume(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(1024 * 1024 + 4)]));
  consume(Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]));
  assert.deepEqual(frames, [[255,216,3,4,255,217], [255,216,8,255,217], [255,216,9,255,217]]);
});

test('recognition accepts the monitoring gateway marker only on loopback', async () => {
  const detector = createFireDetector({ model: new URL(import.meta.url) });
  const fake = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3100', 'x-forwarded-proto': 'https' } };
  assert.equal(detector.available(fake), false);
  assert.equal(await detector.view(fake, {}, {}), 404);
  const gateway = { ...fake, headers: { ...fake.headers, 'x-drobot-monitor-camera': 'view' } };
  assert.equal(detector.available(gateway), true);
  assert.equal(detector.available({ ...gateway, socket: { remoteAddress: '192.168.1.2' } }), false);
});
