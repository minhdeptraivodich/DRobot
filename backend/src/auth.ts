import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Request, Response, NextFunction, Express } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Server } from 'socket.io';

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'drobot_session';
const SESSION_HOURS = 8;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const adminUsername = process.env.AUTH_USERNAME?.trim() ?? '';
const passwordHash = process.env.AUTH_PASSWORD_HASH ?? '';

if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(adminUsername) ||
    !/^scrypt\$[a-zA-Z0-9_-]+\$[a-zA-Z0-9_-]+$/.test(passwordHash)) {
  throw new Error('Thiếu AUTH_USERNAME hoặc AUTH_PASSWORD_HASH hợp lệ trong backend/.env. Xem HUONG_DAN_DANG_NHAP.md.');
}

// Password changes revoke existing sessions automatically.
const userFingerprint = createHash('sha256').update(`${adminUsername}\0${passwordHash}`).digest('hex');
const attempts = new Map<string, { failures: number; until: number }>();

function parseCookie(header: string | undefined): string | null {
  if (!header) return null;
  for (const item of header.split(';')) {
    const part = item.trim();
    if (part.startsWith(`${SESSION_COOKIE}=`)) {
      const token = part.slice(SESSION_COOKIE.length + 1);
      return /^[a-zA-Z0-9_-]{40,100}$/.test(token) ? token : null;
    }
  }
  return null;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function findSession(prisma: PrismaClient, rawCookie: string | undefined) {
  const token = parseCookie(rawCookie);
  if (!token) return null;
  const hash = hashToken(token);
  const session = await prisma.authSession.findUnique({ where: { tokenHash: hash } });
  if (!session || session.username !== userFingerprint || session.expiresAt.getTime() <= Date.now()) return null;
  return { tokenHash: hash, expiresAt: session.expiresAt };
}

function cookieOptions(req: Request, maxAgeSeconds: number): string {
  // Explicitly configure AUTH_COOKIE_SECURE=true once serving the site over public HTTPS.
  const secure = process.env.AUTH_COOKIE_SECURE === 'true' ||
    (process.env.AUTH_COOKIE_SECURE !== 'false' && req.secure);
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function setSessionCookie(req: Request, res: Response, token: string) {
  res.setHeader('Set-Cookie', cookieOptions(req, SESSION_HOURS * 3600).replace(`${SESSION_COOKIE}=;`, `${SESSION_COOKIE}=${token};`));
}

function clearSessionCookie(req: Request, res: Response) {
  res.setHeader('Set-Cookie', cookieOptions(req, 0));
}

async function correctPassword(username: string, password: string) {
  const [_, saltString, expectedString] = passwordHash.split('$');
  const salt = Buffer.from(saltString!, 'base64url');
  const expected = Buffer.from(expectedString!, 'base64url');
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  const usernameMatches = timingSafeEqual(
    createHash('sha256').update(username).digest(),
    createHash('sha256').update(adminUsername).digest(),
  );
  return usernameMatches && expected.length >= 32 && timingSafeEqual(actual, expected);
}

function validOrigin(req: Request): boolean {
  // Same-origin browser POST requests include Origin; compare it with configured frontend origins.
  const origin = req.header('origin');
  if (!origin) return false;
  const allowed = (process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173').split(',').map(s => s.trim());
  const forwarded = req.header('x-forwarded-host');
  const host = forwarded || req.header('host');
  const proto = req.header('x-forwarded-proto')?.split(',')[0]?.trim() || (req.secure ? 'https' : 'http');
  return allowed.includes(origin) || (Boolean(host) && origin === `${proto}://${host}` &&
    // Do not trust forwarded host from a remote client for authorization.
    Boolean(req.socket.remoteAddress && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)));
}

export function configureAuth(app: Express, io: Server, prisma: PrismaClient) {
  // Authenticated API responses should not be cached on a shared proxy.
  app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  const requireSession = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = await findSession(prisma, req.header('cookie'));
      if (!session) { res.status(401).json({ success: false, error: 'Vui lòng đăng nhập.' }); return; }
      next();
    } catch (error) { next(error); }
  };

  app.get('/api/auth/me', requireSession, (_req, res) => {
    res.json({ username: adminUsername });
  });

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      if (!validOrigin(req)) { res.status(403).json({ error: 'Origin không hợp lệ.' }); return; }
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const state = attempts.get(ip);
      if (state && state.failures >= MAX_FAILURES && state.until > Date.now()) {
        res.setHeader('Retry-After', String(Math.ceil((state.until - Date.now()) / 1000)));
        res.status(429).json({ error: 'Quá nhiều lần đăng nhập sai. Hãy thử lại sau.' }); return;
      }
      const username = typeof req.body?.username === 'string' ? req.body.username : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (username.length > 64 || password.length > 1024 || !await correctPassword(username, password)) {
        const failures = (state && state.until > Date.now() ? state.failures : 0) + 1;
        attempts.set(ip, { failures, until: Date.now() + FAILURE_WINDOW_MS });
        res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu không đúng.' }); return;
      }
      attempts.delete(ip);
      const token = randomBytes(32).toString('base64url');
      await prisma.authSession.create({ data: {
        tokenHash: hashToken(token), username: userFingerprint,
        expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000),
      } });
      setSessionCookie(req, res, token);
      res.json({ username: adminUsername });
    } catch (error) { next(error); }
  });

  app.post('/api/auth/logout', async (req, res, next) => {
    try {
      if (!validOrigin(req)) { res.status(403).json({ error: 'Origin không hợp lệ.' }); return; }
      const token = parseCookie(req.header('cookie'));
      if (token) {
        const hash = hashToken(token);
        await prisma.authSession.deleteMany({ where: { tokenHash: hash } });
        io.in(`session:${hash}`).disconnectSockets(true);
      }
      clearSessionCookie(req, res);
      res.json({ success: true });
    } catch (error) { next(error); }
  });

  io.use(async (socket, next) => {
    try {
      const session = await findSession(prisma, socket.handshake.headers.cookie);
      if (!session) { next(new Error('UNAUTHORIZED')); return; }
      socket.data.sessionHash = session.tokenHash;
      socket.data.sessionExpires = session.expiresAt.getTime();
      next();
    } catch (_error) { next(new Error('UNAUTHORIZED')); }
  });
  io.on('connection', socket => {
    socket.join('authenticated');
    socket.join(`session:${socket.data.sessionHash as string}`);
    const remaining = Math.max(0, Number(socket.data.sessionExpires) - Date.now());
    const timer = setTimeout(() => socket.disconnect(true), remaining);
    socket.on('disconnect', () => clearTimeout(timer));
  });
  return requireSession;
}
