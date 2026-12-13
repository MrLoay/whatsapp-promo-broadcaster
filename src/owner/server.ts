/**
 * Owner console: ONE page for the person who sells the system. Lists every customer copy and lets the owner
 * extend, change the account limit, suspend / resume and restart it. Runs as its own small service with its own
 * login (never part of a customer's dashboard), so customers cannot reach or change any of this.
 *
 * Settings (this folder's .env):
 *   OWNER_USER, OWNER_PASSWORD_HASH (bcrypt), OWNER_SESSION_SECRET, OWNER_PORT (default 3100),
 *   OWNER_INSTANCES (path to the customer list, default ./instances.json)
 *   OWNER_HTTPS_DOMAIN (recommended): new customer copies are served at https://<domain>:<port + OWNER_HTTPS_PORT_OFFSET>
 *     via scripts/expose-https.sh, and their own port is never opened. Without it: OWNER_PUBLIC_HOST/OWNER_OPEN_FIREWALL.
 *
 * instances.json: [{ "id": "customer-a", "dir": "/opt/whatsapp-customer-a", "port": 3011, "pm2": "whatsapp-customer-a", "url": "https://..." }]
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import '../config'; // loads .env
import { openDb } from '../db';
import { getLicense, isValidLicenseDate, listLicenseLog, resumeLicense, setLicense, suspendLicense } from '../services/license';

interface Instance {
  id: string;
  dir: string;
  port: number;
  pm2?: string;
  url?: string;
}

declare module 'express-session' {
  interface SessionData {
    owner?: boolean;
  }
}

const OWNER = 'owner-console';

function loadInstances(): Instance[] {
  const file = path.resolve(process.env.OWNER_INSTANCES || './instances.json');
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf-8')) as Instance[];
    return list.filter((i) => i && /^[a-z0-9-]+$/.test(i.id) && i.dir && Number.isInteger(i.port));
  } catch {
    return [];
  }
}

function findInstance(id: string): Instance | undefined {
  return loadInstances().find((i) => i.id === id);
}

function withDb<T>(inst: Instance, fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(path.join(inst.dir, 'data', 'app.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Valid through the END of the expiry day, Malaysia time -- same rule the customer app uses. */
function licenseState(l: ReturnType<typeof getLicense>, now = Date.now()) {
  if (!l) return { state: 'none' as const, days_left: null };
  const expiry = Date.parse(`${l.expires_at}T23:59:59+08:00`);
  const days = Math.ceil((expiry - now) / 86_400_000);
  if (l.suspended === 1) return { state: 'suspended' as const, days_left: days };
  if (now > expiry) return { state: 'expired' as const, days_left: days };
  return { state: 'active' as const, days_left: days };
}

async function isUp(port: number): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    return r.ok;
  } catch {
    return false;
  }
}

async function describe(inst: Instance) {
  const up = await isUp(inst.port);
  try {
    return withDb(inst, (db) => {
      const l = getLicense(db);
      const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
      const s = licenseState(l);
      return {
        id: inst.id,
        url: inst.url ?? null,
        up,
        customer: l?.customer_name ?? inst.id,
        state: s.state,
        days_left: s.days_left,
        max_accounts: l?.max_accounts ?? 0,
        expires_at: l?.expires_at ?? null,
        suspended_reason: l?.suspended ? l.suspended_reason : null,
        accounts_used: one('SELECT COUNT(*) AS n FROM accounts WHERE is_active = 1'),
        accounts_online: one("SELECT COUNT(*) AS n FROM accounts WHERE is_active = 1 AND status = 'READY'"),
        contacts: one('SELECT COUNT(*) AS n FROM contacts'),
        broadcasts: one('SELECT COUNT(*) AS n FROM campaigns'),
        last_broadcast: (db.prepare('SELECT MAX(created_at) AS t FROM campaigns').get() as { t: string | null }).t,
        error: null as string | null,
      };
    });
  } catch (err) {
    return { id: inst.id, url: inst.url ?? null, up, customer: inst.id, state: 'error' as const, error: (err as Error).message };
  }
}

// ---- login throttling: 5 wrong passwords per IP per 15 minutes ----
const fails = new Map<string, { n: number; first: number }>();
function throttled(ip: string): boolean {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > 15 * 60_000) {
    fails.delete(ip);
    return false;
  }
  return f.n >= 5;
}

export function createOwnerApp(): Express {
  const app = express();
  const user = process.env.OWNER_USER;
  const hash = process.env.OWNER_PASSWORD_HASH;
  const secret = process.env.OWNER_SESSION_SECRET;
  if (!user || !hash || !secret) {
    throw new Error('Set OWNER_USER, OWNER_PASSWORD_HASH and OWNER_SESSION_SECRET in .env before starting the owner console.');
  }

  app.disable('x-powered-by');
  // Behind nginx (HTTPS) on this machine: real client IP for login throttling, and req.secure for the cookie.
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use(
    session({
      name: 'owner.sid',
      secret,
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'strict', maxAge: 8 * 3600_000, secure: process.env.OWNER_COOKIE_SECURE === 'true' ? true : 'auto' },
    })
  );

  const pub = path.resolve(__dirname, '..', '..', 'public');
  app.get('/style.css', (_req, res) => res.sendFile(path.join(pub, 'style.css')));
  app.get('/', (_req, res) => res.sendFile(path.join(pub, 'owner.html')));

  app.post('/api/login', (req, res) => {
    const ip = req.ip || 'unknown';
    if (throttled(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const { username, password } = req.body ?? {};
    const ok = username === user && typeof password === 'string' && bcrypt.compareSync(password, hash);
    if (!ok) {
      const f = fails.get(ip) ?? { n: 0, first: Date.now() };
      f.n += 1;
      fails.set(ip, f);
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    fails.delete(ip);
    req.session.owner = true;
    res.json({ ok: true });
  });
  app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

  const requireOwner = (req: Request, res: Response, next: NextFunction) =>
    req.session.owner ? next() : res.status(401).json({ error: 'Not logged in' });

  app.get('/api/me', requireOwner, (_req, res) => res.json({ ok: true }));

  app.get('/api/customers', requireOwner, async (_req, res) => {
    res.json(await Promise.all(loadInstances().map(describe)));
  });

  const customer = (req: Request, res: Response): Instance | null => {
    const inst = findInstance(String(req.params.id));
    if (!inst) {
      res.status(404).json({ error: 'Unknown customer' });
      return null;
    }
    return inst;
  };
  const guard = (fn: (inst: Instance, req: Request, res: Response) => void) => (req: Request, res: Response) => {
    const inst = customer(req, res);
    if (!inst) return;
    try {
      fn(inst, req, res);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  };

  app.post('/api/customers/:id/extend', requireOwner, guard((inst, req, res) => {
    const days = Number(req.body?.days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('days must be a whole number from 1 to 3650');
    withDb(inst, (db) => {
      const l = getLicense(db);
      if (!l) throw new Error('No license installed');
      const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
      const base = l.expires_at > today ? l.expires_at : today;
      const d = new Date(`${base}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      setLicense(db, { customer_name: l.customer_name, max_accounts: l.max_accounts, expires_at: d.toISOString().slice(0, 10), note: l.note }, OWNER);
    });
    res.json({ ok: true });
  }));

  app.post('/api/customers/:id/expiry', requireOwner, guard((inst, req, res) => {
    const date = String(req.body?.expires_at ?? '');
    if (!isValidLicenseDate(date)) throw new Error('Date must be YYYY-MM-DD');
    withDb(inst, (db) => {
      const l = getLicense(db);
      if (!l) throw new Error('No license installed');
      setLicense(db, { customer_name: l.customer_name, max_accounts: l.max_accounts, expires_at: date, note: l.note }, OWNER);
    });
    res.json({ ok: true });
  }));

  app.post('/api/customers/:id/limit', requireOwner, guard((inst, req, res) => {
    const max = Number(req.body?.max_accounts);
    if (!Number.isInteger(max) || max < 0 || max > 10000) throw new Error('Limit must be a whole number from 0 to 10000');
    withDb(inst, (db) => {
      const l = getLicense(db);
      if (!l) throw new Error('No license installed');
      setLicense(db, { customer_name: l.customer_name, max_accounts: max, expires_at: l.expires_at, note: l.note }, OWNER);
    });
    res.json({ ok: true });
  }));

  app.post('/api/customers/:id/suspend', requireOwner, guard((inst, req, res) => {
    withDb(inst, (db) => suspendLicense(db, String(req.body?.reason ?? '').slice(0, 200), OWNER));
    res.json({ ok: true });
  }));

  app.post('/api/customers/:id/resume', requireOwner, guard((inst, _req, res) => {
    withDb(inst, (db) => resumeLicense(db, OWNER));
    res.json({ ok: true });
  }));

  app.get('/api/customers/:id/log', requireOwner, guard((inst, _req, res) => {
    res.json(withDb(inst, (db) => listLicenseLog(db, 30)));
  }));

  // ---- Add a customer: builds a separate copy (own folder, database, port, license) with the same script used by hand ----
  let creating = false;
  app.post('/api/customers', requireOwner, (req, res) => {
    const template = process.env.OWNER_TEMPLATE_DIR;
    const script = template ? path.join(template, 'scripts', 'new-instance.sh') : '';
    if (!template || !fs.existsSync(script)) return res.status(501).json({ error: 'Creating customers is not set up (OWNER_TEMPLATE_DIR).' });
    if (creating) return res.status(409).json({ error: 'Another customer is being created. Wait a moment.' });

    const b = req.body ?? {};
    const customerName = String(b.customer ?? '').trim();
    const id = String(b.id ?? '').trim().toLowerCase();
    const max = Number(b.max_accounts);
    const expires = String(b.expires_at ?? '');
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    if (!customerName || customerName.length > 60 || /[\u0000-\u001f]/.test(customerName)) return res.status(400).json({ error: 'Customer name is required (up to 60 characters).' });
    if (!/^[a-z0-9-]{2,30}$/.test(id)) return res.status(400).json({ error: 'ID must be 2-30 lowercase letters, digits or dashes.' });
    if (!Number.isInteger(max) || max < 1 || max > 10000) return res.status(400).json({ error: 'Account limit must be a whole number from 1 to 10000.' });
    if (!isValidLicenseDate(expires) || expires <= today) return res.status(400).json({ error: 'Expiry must be a valid future date (YYYY-MM-DD).' });

    const list = loadInstances();
    const dir = `/opt/whatsapp-${id}`;
    if (list.some((i) => i.id === id) || fs.existsSync(dir)) return res.status(409).json({ error: 'That ID is already used.' });
    const start = Number(process.env.OWNER_PORT_START || 3020);
    let port = start;
    while (list.some((i) => i.port === port)) port += 1;

    const username = id.replace(/-/g, '') .slice(0, 20) || 'customer';
    const password = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 12);
    const mode = process.env.OWNER_NEW_MODE === 'live' ? 'live' : 'dry';

    creating = true;
    execFile('bash', [script, id, String(port), customerName, String(max), expires, username, password, mode],
      { env: { ...process.env, SRC: template }, timeout: 180_000, maxBuffer: 1024 * 1024 }, (err) => {
        const finish = (status: number, body: object) => { creating = false; res.status(status).json(body); };
        if (err) return finish(500, { error: 'Could not create the customer copy. Check the server logs.' });
        const pm2Name = `whatsapp-${id}`;
        const record = (url: string) => {
          try {
            const file = path.resolve(process.env.OWNER_INSTANCES || './instances.json');
            const next = [...loadInstances(), { id, dir, port, pm2: pm2Name, url }];
            fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 2));
            fs.renameSync(file + '.tmp', file);
            finish(200, { id, url, username, password, port });
          } catch {
            finish(500, { error: 'Customer was created but could not be added to the list.' });
          }
        };
        const done = () => {
          // Preferred: put the new copy behind HTTPS (nginx, port + offset); its own port stays closed.
          const domain = process.env.OWNER_HTTPS_DOMAIN;
          if (domain) {
            const httpsPort = port + Number(process.env.OWNER_HTTPS_PORT_OFFSET || 5000);
            const expose = path.join(template, 'scripts', 'expose-https.sh');
            return execFile('bash', [expose, String(port), String(httpsPort), domain], { timeout: 60_000 }, (e) => {
              if (e) return finish(500, { error: 'Customer was created but HTTPS could not be set up. Check the server logs.' });
              record(`https://${domain}:${httpsPort}`);
            });
          }
          const host = process.env.OWNER_PUBLIC_HOST || '127.0.0.1';
          if (process.env.OWNER_OPEN_FIREWALL === 'true') execFile('ufw', ['allow', `${port}/tcp`], () => {});
          record(`http://${host}:${port}`);
        };
        if (mode !== 'dry') return done();
        // Demo copy: let it simulate connecting accounts, optionally with sample data.
        fs.appendFileSync(path.join(dir, '.env'), 'DEMO_MODE=true\n');
        execFile('pm2', ['restart', pm2Name], { timeout: 30_000 }, () => {
          setTimeout(() => {
            if (b.sample_data === true) {
              execFile('node', ['dist/cli/seed-demo.js', '--owner', username], { cwd: dir, timeout: 60_000 }, () => done());
            } else done();
          }, 4000);
        });
      });
  });

  app.post('/api/customers/:id/restart', requireOwner, (req, res) => {
    const inst = customer(req, res);
    if (!inst) return;
    if (!inst.pm2 || !/^[A-Za-z0-9_-]+$/.test(inst.pm2)) return res.status(400).json({ error: 'No PM2 name configured for this customer' });
    execFile('pm2', ['restart', inst.pm2], { timeout: 30_000 }, (err) => {
      if (err) return res.status(500).json({ error: 'Restart failed' });
      res.json({ ok: true });
    });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.OWNER_PORT || 3100);
  createOwnerApp().listen(port, () => console.log(`Owner console listening on port ${port}`));
}
