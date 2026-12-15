import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeInflux } from './influx.mjs';
import { lineProtocol } from './telemetry.mjs';

const executable = process.env.INFLUX_TEST_EXE;
test('actual InfluxDB 2.x setup, store measurement, read history and exclude other robots', { skip: !executable, timeout: 30_000 }, async () => {
  const scratch = await mkdtemp(join(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : tmpdir(), 'drobot-influx-'));
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const address = `127.0.0.1:${port}`, url = `http://${address}`;
  const child = spawn(executable, ['--http-bind-address', address, '--bolt-path', join(scratch, 'influxd.bolt'), '--engine-path', join(scratch, 'engine'), '--reporting-disabled'],
    { cwd: scratch, stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-5000); });
  try {
    let ready = false;
    for (let i = 0; i < 65 && child.exitCode === null; i++) {
      try { if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(300) })).ok) { ready = true; break; } } catch { /* starting */ }
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    assert.ok(ready, diagnostics);
    const token = randomBytes(40).toString('base64url');
    const setup = await fetch(`${url}/api/v2/setup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'fixture', password: 'fixture-password-only', org: 'drobot', bucket: 'robot', token }),
    });
    assert.equal(setup.status, 201);
    const result = await setup.json();
    const influx = makeInflux({ url, org: 'drobot', bucket: 'robot', token: result.auth?.token || token, deviceId: 'ROBOT_01' });
    const fields = { temperature_c: 25.5, humidity_pct: 60, dht_ok: true, mq2_sampled: false, enc_left: -15, enc_right: -12, omega_L: 0, omega_R: 1.25 };
    const now = Date.now();
    await influx.write([lineProtocol('OTHER', { ...fields, temperature_c: 90 }, now - 1000), lineProtocol('ROBOT_01', fields, now - 1000)]);
    const rows = await influx.read('15m');
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.fromEntries(Object.keys(fields).map(key => [key, rows[0][key]])), fields);
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    await rm(scratch, { recursive: true, force: true });
  }
});
