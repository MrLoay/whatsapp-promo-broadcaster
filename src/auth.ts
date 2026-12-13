import { Router, type Request, type Response, type NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { config } from './config';

import { getDb } from './db';
import { getCreditBalance } from './services/credits';
import { getLicenseStatus } from './services/license';

declare module 'express-session' {
  interface SessionData {
    username?: string;
    role?: string;
  }
}

export const authRouter = Router();

// Brute-force protection: after MAX_LOGIN_FAILURES wrong passwords from one IP within the window,
// further login attempts from that IP are refused until the window passes. A success clears it.
export const MAX_LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60_000;
const loginFailures = new Map<string, { n: number; first: number }>();

function loginBlocked(ip: string): boolean {
  const f = loginFailures.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > LOGIN_WINDOW_MS) {
    loginFailures.delete(ip);
    return false;
  }
  return f.n >= MAX_LOGIN_FAILURES;
}

function recordLoginFailure(ip: string): void {
  const f = loginFailures.get(ip);
  if (!f || Date.now() - f.first > LOGIN_WINDOW_MS) loginFailures.set(ip, { n: 1, first: Date.now() });
  else f.n += 1;
  if (loginFailures.size > 10_000) loginFailures.clear(); // bound memory under a wide attack
}

/** Test helper: forget all recorded login failures. */
export function resetLoginThrottle(): void {
  loginFailures.clear();
}

authRouter.post('/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (loginBlocked(ip)) {
    return res.status(429).json({ error: 'Too many failed login attempts. Please try again in 15 minutes.' });
  }
  const { username, password } = req.body ?? {};
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
    return res.status(401).json({ error: 'Missing credentials' });
  }

  const db = getDb();
  const user = db.prepare('SELECT password_hash, role FROM users WHERE username = ?').get(username) as { password_hash: string, role: string } | undefined;

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    recordLoginFailure(ip);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  loginFailures.delete(ip);

  // New session id on login, so a session id planted before login can't be reused (session fixation).
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Login failed, please try again' });
    req.session.username = username;
    req.session.role = user.role;
    res.json({ username, role: user.role });
  });
});

authRouter.post('/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

authRouter.get('/auth/me', (req, res) => {
  if (!req.session.username) return res.sendStatus(401);
  
  const db = getDb();
  if (!req.session.role) {
    const user = db.prepare('SELECT role FROM users WHERE username = ?').get(req.session.username) as { role: string } | undefined;
    if (user) {
      req.session.role = user.role;
    }
  }

  // In license mode there is no per-message billing: no credits, but the license status instead.
  const licenseMode = config.license.enforce;
  res.json({
    username: req.session.username,
    role: req.session.role,
    credits: licenseMode ? undefined : getCreditBalance(db, req.session.username),
    license: licenseMode ? getLicenseStatus(db) : undefined
  });
});

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.username) return next();
  res.status(401).json({ error: 'Not logged in' });
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.username && req.session?.role === 'admin') return next();
  res.status(403).json({ error: 'Forbidden: Admins only' });
}
