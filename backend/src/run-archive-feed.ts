import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Express, RequestHandler } from 'express';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { deviceIdSchema } from './validation.js';
import { trajectoryCsvHeader, trajectoryCsvRow } from './trajectory-csv.js';

const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const tokenPattern = /^[A-Za-z0-9_-]{43,128}$/;
const endedStatuses = ['succeeded', 'cancelled', 'failed', 'interrupted', 'stop-unconfirmed'];
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const sensorSelect = {
  id: true, receivedAt: true, temperature: true, humidity: true, dhtOk: true, mq2Sampled: true,
  mq2Raw: true, mq2AdcVoltage: true, mq2AoVoltage: true, gasActive: true, gasThreshold: true,
  batteryValid: true, batteryVoltage: true, batteryPercent: true, encoderLeft: true, encoderRight: true,
  deltaLeft: true, deltaRight: true, pwmLeft: true, pwmRight: true, wifiRssi: true, uptimeMs: true,
} as const;

export function configureRunArchiveFeed(app: Express, prisma: PrismaClient, archiveToken?: string) {
  if (!archiveToken) return;
  if (!tokenPattern.test(archiveToken)) throw new Error('RUN_ARCHIVE_TOKEN phải là khóa ngẫu nhiên base64url (ít nhất 43 ký tự).');
  const token = Buffer.from(archiveToken);
  const authorize: RequestHandler = (req, res, next) => {
    // Host and proxy markers keep the local export from being accessible
    // through the public Dashboard tunnel, even though its upstream is local.
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
      !/^127\.0\.0\.1(?::\d{1,5})?$/.test(req.headers.host ?? '') ||
      Object.keys(req.headers).some(key => key === 'origin' || key === 'forwarded' || key.startsWith('x-forwarded-') || key.startsWith('cf-'))) {
      res.sendStatus(404); return;
    }
    const supplied = Buffer.from((req.header('authorization') ?? '').replace(/^Bearer /, ''));
    if (!req.header('authorization')?.startsWith('Bearer ') || supplied.length !== token.length || !timingSafeEqual(supplied, token)) {
      res.sendStatus(401); return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  app.get('/internal/run-archive/runs', authorize, (req, res, next) => {
    void (async () => {
      const query = z.object({ deviceId: deviceIdSchema, afterEndedAt: z.string().datetime().optional(), afterId: idSchema.optional() })
        .refine(q => (q.afterEndedAt === undefined) === (q.afterId === undefined)).parse(req.query);
      const cutoff = query.afterEndedAt ? new Date(query.afterEndedAt) : undefined;
      const rows = await prisma.trajectoryRun.findMany({
        where: { deviceId: query.deviceId, status: { in: endedStatuses }, endedAt: { not: null }, samples: { some: {} },
          ...(cutoff ? { OR: [{ endedAt: { gt: cutoff } }, { endedAt: cutoff, id: { gt: query.afterId } }] } : {}) },
        orderBy: [{ endedAt: 'asc' }, { id: 'asc' }], take: 10,
        select: { id: true, deviceId: true, status: true, startedAt: true, endedAt: true, summary: true, _count: { select: { samples: true } } },
      });
      res.json({ data: rows.map(r => {
        const summary = JSON.parse(r.summary || '{}');
        return { id: r.id, deviceId: r.deviceId, status: r.status, startedAt: r.startedAt.toISOString(), endedAt: r.endedAt!.toISOString(),
          count: r._count.samples, duration: finite(summary?.duration), meanCte: finite(summary?.cte?.mean), rmse: finite(summary?.cte?.rmse) };
      }) });
    })().catch(next);
  });
  app.get('/internal/run-archive/runs/:id/csv', authorize, (req, res, next) => {
    void (async () => {
      const id = idSchema.parse(req.params.id), deviceId = deviceIdSchema.parse(req.query.deviceId);
      const run = await prisma.trajectoryRun.findFirst({ where: { id, deviceId, status: { in: endedStatuses }, endedAt: { not: null },
        samples: { some: {} } }, select: { id: true } });
      if (!run) { res.sendStatus(404); return; }
      async function* rows() {
        yield `\uFEFF${trajectoryCsvHeader}\r\n`;
        let cursor = 0;
        for (;;) {
          const batch = await prisma.trajectorySample.findMany({ where: { runId: id, id: { gt: cursor } },
            orderBy: { id: 'asc' }, take: 1000, select: { id: true, data: true } });
          if (!batch.length || res.destroyed) break;
          yield batch.map(row => trajectoryCsvRow(JSON.parse(row.data)) + '\r\n').join('');
          cursor = batch.at(-1)!.id;
          if (batch.length < 1000) break;
        }
      }
      res.type('text/csv; charset=utf-8');
      await pipeline(Readable.from(rows()), res);
    })().catch(next);
  });
  app.get('/internal/run-archive/runs/:id/sensors', authorize, (req, res, next) => {
    void (async () => {
      const id = idSchema.parse(req.params.id);
      const { deviceId, after } = z.object({ deviceId: deviceIdSchema,
        after: z.coerce.number().int().safe().nonnegative().default(0) }).parse(req.query);
      const run = await prisma.trajectoryRun.findFirst({
        where: { id, deviceId, status: { in: endedStatuses }, endedAt: { not: null }, samples: { some: {} } },
        select: { startedAt: true, endedAt: true },
      });
      if (!run?.endedAt) { res.sendStatus(404); return; }
      const rows = await prisma.robotSensorSnapshot.findMany({
        where: { deviceId, receivedAt: { gte: run.startedAt, lte: run.endedAt }, id: { gt: after } },
        orderBy: { id: 'asc' }, take: 1000, select: sensorSelect,
      });
      res.json({ next: rows.length === 1000 ? rows.at(-1)!.id : null, data: rows.map(s => ({
        time: s.receivedAt.toISOString(), temperature_c: s.dhtOk ? s.temperature : null, humidity_pct: s.dhtOk ? s.humidity : null,
        dht_ok: s.dhtOk, mq2_sampled: s.mq2Sampled, mq2_raw: s.mq2Sampled ? s.mq2Raw : null,
        mq2_adc_voltage: s.mq2Sampled ? s.mq2AdcVoltage : null, mq2_ao_voltage: s.mq2Sampled ? s.mq2AoVoltage : null,
        mq2_alarm: s.gasActive, mq2_threshold: s.gasThreshold, battery_valid: s.batteryValid,
        battery_voltage: s.batteryValid ? s.batteryVoltage : null, battery_percent: s.batteryValid ? s.batteryPercent : null,
        enc_left: s.encoderLeft, enc_right: s.encoderRight, delta_left: s.deltaLeft, delta_right: s.deltaRight,
        pwm_left: s.pwmLeft, pwm_right: s.pwmRight, wifi_rssi_dbm: s.wifiRssi, uptime_ms: s.uptimeMs,
      })) });
    })().catch(next);
  });
}
