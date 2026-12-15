import { realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Express, RequestHandler } from 'express';
import type { PrismaClient } from '@prisma/client';

export const dataModeMessage = 'Máy chủ dữ liệu chỉ giám sát; không gửi lệnh điều khiển robot.';

export function dashboardOrigins(configured: string, dataOnly: boolean, port: number) {
  const values = configured.split(',').map(origin => origin.trim()).filter(Boolean);
  if (dataOnly) values.push(`http://127.0.0.1:${port}`, `http://localhost:${port}`);
  return [...new Set(values)];
}

// Only files built for the public UI. Never serve the workspace, database,
// credentials, source maps, a directory listing, or an external symlink.
export function mountDataDashboard(app: Express, directory: string) {
  const root = realpathSync(directory);
  const index = realpathSync(join(root, 'index.html'));
  const assets = realpathSync(join(root, 'assets'));
  if (index !== join(root, 'index.html') || assets !== join(root, 'assets') || !statSync(index).isFile() || !statSync(assets).isDirectory()) {
    throw new Error('Thư mục bản build Dashboard không hợp lệ.');
  }
  app.get(['/', '/index.html'], (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    res.sendFile(index, { cacheControl: false }, error => { if (error) next(error); });
  });
  app.get(/^\/assets\/([A-Za-z0-9_-]+\.(?:js|css|png|jpe?g|svg|ico|webp|woff2?))$/, (req, res, next) => {
    const name = req.params[0];
    if (!name) { res.sendStatus(404); return; }
    void realpath(join(assets, name)).then(path => {
      if (!path.startsWith(assets + sep)) { res.sendStatus(404); return; }
      res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=3600' });
      res.sendFile(path, { cacheControl: false }, error => {
        if (error && 'status' in error && error.status === 404 && !res.headersSent) res.sendStatus(404);
        else if (error) next(error);
      });
    }, () => { res.sendStatus(404); });
  });
}

export function serverOverview(prisma: PrismaClient, mode: { dataOnly: boolean; transport: 'http' | 'mqtt'; brokerReady: () => boolean }) {
  const getTotals = () => prisma.$transaction([
    prisma.sensorReading.count(), prisma.robotSensorSnapshot.count(), prisma.trajectoryRun.count(), prisma.trajectorySample.count(),
  ]);
  let cache: ReturnType<typeof getTotals> | undefined, until = 0;
  const handler: RequestHandler = (_req, res, next) => {
    if (!cache || Date.now() >= until) {
      until = Date.now() + 15_000;
      cache = getTotals();
      void cache.catch(() => { cache = undefined; });
    }
    void Promise.all([cache, prisma.robotHttpSource.findMany({
      orderBy: { deviceId: 'asc' },
      select: { deviceId: true, enabled: true, lastReadingAt: true, lastError: true, intervalMs: true },
    })]).then(([[environment, snapshots, runs, samples], sources]) => {
      const now = Date.now();
      res.json({
        mode: mode.dataOnly ? 'data-server' : 'dashboard', motionEnabled: !mode.dataOnly,
        storage: 'SQLite', checkedAt: new Date(now).toISOString(), uptimeSeconds: Math.floor(process.uptime()),
        transport: mode.transport, mqttReady: mode.transport === 'mqtt' ? mode.brokerReady() : null,
        totals: { environment, snapshots, runs, samples },
        sources: sources.map(source => ({
          deviceId: source.deviceId, enabled: source.enabled, lastReadingAt: source.lastReadingAt?.toISOString() ?? null,
          status: !source.enabled ? 'disabled' : source.lastError ? 'error' :
            source.lastReadingAt && now - source.lastReadingAt.getTime() <= Math.max(3000, source.intervalMs * 4) ? 'receiving' : 'waiting',
        })),
      });
    }).catch(next);
  };
  return handler;
}
