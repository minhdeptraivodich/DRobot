import 'dotenv/config';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { Prisma, PrismaClient, type SensorReading } from '@prisma/client';
import { Server } from 'socket.io';
import { ZodError } from 'zod';
import { parseFilters, parsePositiveInt, telemetrySchema, deviceIdSchema } from './validation.js';
import { configureAuth } from './auth.js';
import { configureOdometry } from './odometry-routes.js';
import { OdometryError } from './odometry-service.js';
import { configureRobotHttp } from './robot-http-routes.js';
import { RobotHttpError } from './robot-http.js';
import { RobotControlService, bindRobotControl } from './robot-control.js';
import { configureTrajectory } from './trajectory-service.js';
import { GuiTrajectoryService } from './gui-trajectory-service.js';
import { RobotHttpService } from './robot-http-service.js';
import { RobotMqtt } from './robot-mqtt.js';
import { dashboardOrigins, dataModeMessage, mountDataDashboard, serverOverview } from './data-dashboard.js';
import { configureRunArchiveFeed } from './run-archive-feed.js';
import { loadMq2Calibration, type Mq2Calibration } from '../../mqtt-data-server/src/mq2-ppm.mjs';

const apiKey = process.env.API_KEY;
if (!apiKey || apiKey === 'replace-with-a-long-random-secret' || apiKey.length < 16) {
  throw new Error('Cấu hình API_KEY dài ít nhất 16 ký tự trong backend/.env trước khi chạy.');
}

const dataOnly = process.env.SERVER_DATA_MODE === 'true';
const port = Number(process.env.PORT ?? 3001);
const origins = dashboardOrigins(process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173', dataOnly, port);
// Origin guards in the authenticated API share the exact same list as CORS.
if (dataOnly) process.env.FRONTEND_ORIGIN = origins.join(',');
const corsOptions: cors.CorsOptions = {
  credentials: true,
  origin(origin, callback) {
    if (!origin || origins.includes(origin)) callback(null, true);
    else callback(new RobotHttpError(403, 'Origin không được cho phép.'));
  },
};
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: origins, methods: ['GET', 'POST'], credentials: true } });
const prisma = new PrismaClient();

app.disable('x-powered-by');
// Trust reverse proxy headers only if the direct peer is local (Caddy / Vite proxy).
app.set('trust proxy', 'loopback');
app.use(cors(corsOptions));
if (dataOnly) {
  try { mountDataDashboard(app, fileURLToPath(new URL('../../frontend/dist/', import.meta.url))); }
  catch (error) { throw new Error('Không đọc được bản build Dashboard. Chạy npm.cmd run build trước.', { cause: error }); }
  app.post(['/api/telemetry', '/api/odometry'], (_req, res) => {
    res.status(403).json({ error: 'Máy chủ dữ liệu nhận robot qua bộ thu đã cấu hình; không nhận gói thiết bị qua Web công khai.' });
  });
}
app.use(express.json({ limit: '16kb' }));
const requireSession = configureAuth(app, io, prisma);
configureRunArchiveFeed(app, prisma, process.env.RUN_ARCHIVE_TOKEN);

function serialized(reading: SensorReading) {
  return { ...reading, timestamp: reading.timestamp.toISOString(), receivedAt: reading.receivedAt.toISOString() };
}

function asyncRoute(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: (error?: unknown) => void) => {
    void fn(req, res).catch(next);
  };
}

function requireApiKey(req: Request, res: Response, next: (error?: unknown) => void) {
  const provided = req.header('x-api-key') ?? '';
  const actual = Buffer.from(apiKey!);
  const supplied = Buffer.from(provided);
  if (actual.length !== supplied.length || !timingSafeEqual(actual, supplied)) {
    res.status(401).json({ success: false, error: 'API Key không hợp lệ.' });
    return;
  }
  next();
}

function whereFromQuery(query: Record<string, unknown>) {
  const { deviceId, from, to } = parseFilters(query);
  const where: Prisma.SensorReadingWhereInput = {};
  if (deviceId) where.deviceId = deviceId;
  if (from || to) where.timestamp = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  return where;
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
}));

app.post('/api/telemetry', requireApiKey, asyncRoute(async (req, res) => {
  const input = telemetrySchema.parse(req.body);
  const timestamp = input.timestamp ? new Date(input.timestamp) : new Date();
  if (timestamp.getTime() > Date.now() + 5 * 60_000) {
    res.status(400).json({ success: false, error: 'Timestamp nằm quá xa trong tương lai.' });
    return;
  }
  const reading = await prisma.sensorReading.create({ data: {
    deviceId: input.device_id,
    temperature: input.temperature,
    humidity: input.humidity,
    timestamp,
    receivedAt: new Date(),
    source: input.source ?? 'device',
  } });
  const payload = serialized(reading);
  io.to('authenticated').emit('telemetry:new', payload);
  res.status(201).json({ success: true, data: payload });
}));

const odometry = configureOdometry(app, prisma, io, requireApiKey, requireSession);
const robotMqtt = RobotMqtt.fromEnvironment();
let mq2: { deviceId: string; profile: Mq2Calibration } | undefined;
try {
  const profile = loadMq2Calibration(process.env);
  if (profile) mq2 = { profile, deviceId: deviceIdSchema.parse(process.env.MQ2_DEVICE_ID || 'ROBOT_01') };
} catch {
  console.warn('Không bật hiển thị ppm MQ-2: cấu hình hiệu chuẩn hoặc mã robot không hợp lệ.');
}
const robotHttp = configureRobotHttp(app, prisma, io, requireSession,
  new RobotHttpService(prisma, io, robotMqtt?.read, odometry, robotMqtt ? 'mqtt' : 'http', mq2));
const robotControl = new RobotControlService(prisma, io, robotHttp, robotMqtt?.write, undefined, !!robotMqtt);
bindRobotControl(io, robotControl, dataOnly ? dataModeMessage : undefined);
const trajectory = configureTrajectory(app, prisma, io, requireSession, dataOnly ? undefined :
  new GuiTrajectoryService(prisma, undefined, robotMqtt ? (_host, id, boot) => robotMqtt.openTrajectory(id, boot) : undefined, !!robotMqtt),
  dataOnly ? dataModeMessage : undefined);

// Everything below this point requires a valid login session.
app.use('/api', requireSession);
app.get('/api/server/status', serverOverview(prisma, {
  dataOnly, transport: robotHttp.transport, brokerReady: () => robotMqtt?.ready() ?? false,
}));
app.get('/api/server/capabilities', (_req, res) => { res.json({ motionEnabled: !dataOnly }); });
app.get('/api/robot-control/status', asyncRoute(async (req, res) => {
  const deviceId = deviceIdSchema.parse(req.query.deviceId);
  res.json({ data: dataOnly ? { deviceId, configured: false, firmwareReady: false, canArm: false, canReset: false,
    hasOwner: false, reason: dataModeMessage } : await robotControl.status(deviceId) });
}));

app.get('/api/telemetry/latest', asyncRoute(async (req, res) => {
  const deviceId = req.query.deviceId === undefined ? undefined : deviceIdSchema.parse(req.query.deviceId);
  const readings = await prisma.sensorReading.findMany({
    where: deviceId ? { deviceId } : {},
    orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
    take: 2,
  });
  res.json({ data: readings[0] ? serialized(readings[0]) : null,
    previous: readings[1] ? serialized(readings[1]) : null });
}));

app.get('/api/telemetry/history', asyncRoute(async (req, res) => {
  const where = whereFromQuery(req.query);
  const page = parsePositiveInt(req.query.page, 1, 100_000);
  const limit = parsePositiveInt(req.query.limit, 20, 100);
  const [total, readings] = await prisma.$transaction([
    prisma.sensorReading.count({ where }),
    prisma.sensorReading.findMany({ where, orderBy: [{ timestamp: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
  ]);
  res.json({ data: readings.map(serialized), pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
}));

// SQLite groups samples into at most about 300 time buckets, keeping long ranges fast.
app.get('/api/telemetry/series', asyncRoute(async (req, res) => {
  const filters = parseFilters(req.query);
  const to = filters.to ?? new Date();
  const from = filters.from ?? new Date(to.getTime() - 60 * 60_000);
  if (from > to) throw new Error('Thời gian bắt đầu phải trước thời gian kết thúc.');
  const bucketSeconds = Math.max(1, Math.ceil((to.getTime() - from.getTime()) / 300_000));
  const deviceClause = filters.deviceId ? Prisma.sql`AND "deviceId" = ${filters.deviceId}` : Prisma.empty;
  const bucketMilliseconds = bucketSeconds * 1000;
  type Row = { timestamp: bigint | number; temperature: number; humidity: number; samples: bigint | number };
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT MAX("timestamp") AS timestamp,
           AVG("temperature") AS temperature,
           AVG("humidity") AS humidity,
           COUNT(*) AS samples
    FROM "SensorReading"
    WHERE "timestamp" >= ${from} AND "timestamp" <= ${to} ${deviceClause}
    GROUP BY CAST("timestamp" / ${bucketMilliseconds} AS INTEGER)
    ORDER BY timestamp ASC
  `);
  res.json({ data: rows.map(row => ({
    timestamp: new Date(Number(row.timestamp)).toISOString(),
    temperature: row.temperature,
    humidity: row.humidity,
    samples: Number(row.samples),
  })), bucketSeconds });
}));

app.get('/api/devices', asyncRoute(async (_req, res) => {
  const grouped = await prisma.sensorReading.groupBy({
    by: ['deviceId'], _max: { receivedAt: true },
    orderBy: { _max: { receivedAt: 'desc' } }, take: 100,
  });
  const devices = await Promise.all(grouped.map(async group => {
    const reading = await prisma.sensorReading.findFirst({
      where: { deviceId: group.deviceId }, orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    });
    return reading ? {
      deviceId: group.deviceId, lastSeen: reading.receivedAt.toISOString(),
      online: Date.now() - reading.receivedAt.getTime() <= 30_000,
      source: reading.source, temperature: reading.temperature, humidity: reading.humidity,
    } : null;
  }));
  res.json({ data: devices.filter(Boolean) });
}));

function csvCell(value: string | number) {
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

app.get('/api/telemetry/export', asyncRoute(async (req, res) => {
  const where = whereFromQuery(req.query);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="telemetry.csv"');
  res.write('\ufeffid,timestamp,deviceId,temperature,humidity,source\r\n');
  let cursor: number | undefined;
  while (!res.destroyed) {
    const batch = await prisma.sensorReading.findMany({
      where, orderBy: { id: 'asc' }, take: 1000,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const row of batch) {
      res.write([row.id, row.timestamp.toISOString(), row.deviceId, row.temperature,
        row.humidity, row.source].map(csvCell).join(',') + '\r\n');
    }
    if (batch.length < 1000) break;
    cursor = batch[batch.length - 1]!.id;
  }
  res.end();
}));

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) { res.end(); return; }
  if (error instanceof OdometryError || error instanceof RobotHttpError) {
    res.status(error.status).json({ success: false, error: error.message });
  } else if (error instanceof ZodError) {
    res.status(400).json({ success: false, error: 'Dữ liệu không hợp lệ.', details: error.flatten() });
  } else if (error instanceof SyntaxError && 'body' in error) {
    res.status(400).json({ success: false, error: 'JSON không hợp lệ.' });
  } else if (error instanceof Error && (
    error.message.includes('không hợp lệ') || error.message.includes('phải trước') ||
    error.message.includes('Giá trị phải') || error.message.includes('Ngày giờ phải')
  )) {
    res.status(400).json({ success: false, error: error.message });
  } else {
    console.error(error);
    res.status(500).json({ success: false, error: 'Lỗi máy chủ.' });
  }
};
app.use(errorHandler);

const host = dataOnly ? '127.0.0.1' : process.env.HOST ?? '0.0.0.0';
await robotHttp.start();
httpServer.listen(port, host, () => console.log(`${dataOnly ? 'Dashboard du lieu' : 'IoT API'}: http://${host}:${port}`));

async function shutdown() {
  await trajectory?.close();
  await robotControl.close();
  await robotHttp.close();
  await robotMqtt?.close();
  io.close();
  httpServer.close();
  await prisma.$disconnect();
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
if (process.platform === 'win32') process.once('SIGBREAK', () => void shutdown());
