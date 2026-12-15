import type { Express, RequestHandler, Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Server } from 'socket.io';
import { z } from 'zod';
import { deviceIdSchema, parsePositiveInt } from './validation.js';
import { gasThresholdSchema, robotHttpConfigSchema, robotMqttSourceSchema } from './robot-http.js';
import { RobotHttpService } from './robot-http-service.js';

const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => { void fn(req, res).catch(next); };
export function configureRobotHttp(app: Express, prisma: PrismaClient, io: Server, requireSession: RequestHandler,
  service = new RobotHttpService(prisma, io)) {
  app.use('/api/robot-http', requireSession);
  const origin: RequestHandler = (req, res, next) => {
    const allowed = (process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173').split(',').map(s => s.trim());
    if (!allowed.includes(req.header('origin') ?? '')) { res.status(403).json({ error: 'Origin không hợp lệ.' }); return; }
    next();
  };
  app.get('/api/robot-http/sources', route(async (_req, res) => { res.json({ data: await service.list() }); }));
  app.get('/api/robot-http/transport', (_req, res) => { res.json({ transport: service.transport }); });
  app.post('/api/robot-http/sources', origin, route(async (req, res) => {
    const schema = service.transport === 'mqtt' ? robotMqttSourceSchema : robotHttpConfigSchema;
    res.json({ data: await service.configure(schema.extend({ gasThreshold: gasThresholdSchema.optional() }).parse(req.body)) });
  }));
  app.post('/api/robot-http/gas-threshold', origin, route(async (req, res) => {
    const { deviceId, gasThreshold } = z.object({ deviceId: deviceIdSchema, gasThreshold: gasThresholdSchema }).strict().parse(req.body);
    res.json({ data: await service.setGasThreshold(deviceId, gasThreshold) });
  }));
  app.post('/api/robot-http/enabled', origin, route(async (req, res) => {
    const body = z.object({ deviceId: deviceIdSchema, enabled: z.boolean() }).strict().parse(req.body);
    res.json({ data: await service.setEnabled(body.deviceId, body.enabled) });
  }));
  app.post('/api/robot-http/odometry', origin, route(async (req, res) => {
    const body = z.object({ deviceId: deviceIdSchema, enabled: z.boolean() }).strict().parse(req.body);
    res.json({ data: await service.setOdometryEnabled(body.deviceId, body.enabled) });
  }));
  app.get('/api/robot-http/latest', route(async (req, res) => { res.json({ data: await service.latest(deviceIdSchema.parse(req.query.deviceId)) }); }));
  app.get('/api/robot-http/history', route(async (req, res) => {
    const deviceId = deviceIdSchema.parse(req.query.deviceId);
    const before = req.query.before === undefined ? undefined : parsePositiveInt(req.query.before, 1, 2_147_483_647);
    res.json(await service.history(deviceId, before, parsePositiveInt(req.query.limit, 300, 1000)));
  }));
  return service;
}
