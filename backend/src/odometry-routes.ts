import type { Express, RequestHandler, Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Server } from 'socket.io';
import { z } from 'zod';
import { deviceIdSchema, parsePositiveInt } from './validation.js';
import { robotConfigSchema } from './odometry.js';
import { OdometryService } from './odometry-service.js';

const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => { void fn(req, res).catch(next); };
export function configureOdometry(app: Express, prisma: PrismaClient, io: Server, requireApiKey: RequestHandler, requireSession: RequestHandler,
  service = new OdometryService(prisma)) {
  app.post('/api/odometry', requireApiKey, route(async (req, res) => {
    const result = await service.ingest(req.body);
    if (!result.duplicate) io.to('authenticated').emit('odometry:new', result.data);
    res.status(result.duplicate ? 200 : 201).json(result);
  }));
  app.use('/api/odometry', requireSession);
  // Cookie-authenticated mutations additionally require an explicitly allowed browser Origin.
  const origin: RequestHandler = (req, res, next) => {
    const allowed = (process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173').split(',').map(s => s.trim());
    if (!allowed.includes(req.header('origin') ?? '')) { res.status(403).json({ error: 'Origin không hợp lệ.' }); return; }
    next();
  };
  app.get('/api/odometry/devices', route(async (_req, res) => {
    const rows = await prisma.robotDevice.findMany({ orderBy: { deviceId: 'asc' }, take: 500 });
    res.json({ data: rows.map(row => ({ ...row, config: JSON.parse(row.config) })) });
  }));
  app.post('/api/odometry/config', origin, route(async (req, res) => {
    const body = z.object({ deviceId: deviceIdSchema, config: robotConfigSchema }).strict().parse(req.body);
    await service.configure(body.deviceId, body.config);
    io.to('authenticated').emit('odometry:session', { deviceId: body.deviceId });
    res.json({ success: true });
  }));
  app.post('/api/odometry/sessions', origin, route(async (req, res) => {
    const body = z.object({ deviceId: deviceIdSchema, reason: z.enum(['new-session', 'reset-origin']) }).strict().parse(req.body);
    const session = await service.newSession(body.deviceId, body.reason);
    io.to('authenticated').emit('odometry:session', { deviceId: body.deviceId });
    res.status(201).json({ data: session });
  }));
  app.get('/api/odometry/sessions', route(async (req, res) => {
    const deviceId = deviceIdSchema.parse(req.query.deviceId);
    const page = parsePositiveInt(req.query.page, 1, 100_000);
    const limit = parsePositiveInt(req.query.limit, 50, 100);
    const [data, total] = await prisma.$transaction([
      prisma.robotSession.findMany({ where: { deviceId }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
      prisma.robotSession.count({ where: { deviceId } }),
    ]);
    res.json({ data: data.map(row => ({ ...row, config: JSON.parse(row.config) })), total });
  }));
  app.get('/api/odometry/latest', route(async (req, res) => {
    res.json({ data: await service.latest(deviceIdSchema.parse(req.query.deviceId)) });
  }));
  app.get('/api/odometry/history', route(async (req, res) => {
    const sessionId = z.string().min(1).max(96).parse(req.query.sessionId);
    const after = req.query.after === undefined || req.query.after === '0' ? 0 : parsePositiveInt(req.query.after, 1, 2_147_483_647);
    const through = req.query.through === undefined ? undefined : req.query.through === '0' ? 0 : parsePositiveInt(req.query.through, 1, 2_147_483_647);
    res.json(await service.history(sessionId, after, parsePositiveInt(req.query.limit, 1000, 2000), through));
  }));
  return service;
}
