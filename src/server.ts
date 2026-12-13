import express, { type Express } from 'express';
import path from 'path';
import session from 'express-session';
import { config } from './config';
import { webhookRouter } from './routes/webhook';
import { contactsRouter } from './routes/contacts';
import { templatesRouter } from './routes/templates';
import { campaignsRouter } from './routes/campaigns';
import { inboundRouter } from './routes/inbound';
import { whatsappRouter } from './routes/whatsapp';
import { authRouter } from './auth';
import { systemRouter } from './routes/system';
import { creditsRouter } from './routes/credits';
import { adminRouter } from './routes/admin';
import { licenseRouter } from './routes/license';
import { getLicenseStatus } from './services/license';
import { scheduleDbMaintenance } from './services/maintenance';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  // nginx (on this machine) terminates HTTPS: trust its X-Forwarded-For/-Proto, and only from loopback,
  // so req.ip is the real client (login throttling) and req.secure reflects HTTPS (secure cookie).
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  // Webhook route needs the raw body for signature verification, so it's
  // mounted before the JSON body parser and handles its own body parsing.
  app.use(webhookRouter);

  app.use(express.json());
  app.use(express.text({ type: 'text/csv' }));

  app.use(
    session({
      secret: config.dashboard.sessionSecret,
      resave: false,
      saveUninitialized: false,
      // 'auto': the cookie is marked Secure whenever the request came in over HTTPS (via nginx).
      cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' },
    })
  );

  app.use(authRouter);

  app.get('/health', (_req, res) => res.json({ ok: true, dryRun: config.dryRun }));

  // Loopback-only helper to trigger a test send directly from the server CLI
  app.post('/api/internal/test-send', async (req, res) => {
    const isLocal = req.ip === '127.0.0.1' || req.ip === '::1' || req.ip === '::ffff:127.0.0.1';
    if (!isLocal) return res.status(403).json({ error: 'Local only' });
    const { owner = 'rose', message = 'System test broadcast from new server', accountId, mediaPath } = req.body ?? {};
    try {
      const { sendNow } = require('./services/campaigns');
      const { getDb } = require('./db');
      const result = await sendNow(getDb(), owner, message, 'immediate', 0, mediaPath, undefined, accountId);
      res.json({ ok: true, campaign: result });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Loopback-only helper to trigger clean account connection
  app.post('/api/internal/connect-account', async (req, res) => {
    const isLocal = req.ip === '127.0.0.1' || req.ip === '::1' || req.ip === '::ffff:127.0.0.1';
    if (!isLocal) return res.status(403).json({ error: 'Local only' });
    const { accountId } = req.body ?? {};
    if (!accountId) return res.status(400).json({ error: 'accountId required' });
    try {
      const { getDb } = require('./db');
      const { getAccountById } = require('./services/accounts');
      const { startWebJsListeners } = require('./whatsapp/webjs-listeners');
      const { disconnect, getConnectionState } = require('./whatsapp/webjs-client');
      const db = getDb();
      const account = getAccountById(db, accountId);
      if (!account) return res.status(404).json({ error: 'Account not found' });
      await disconnect(accountId, true);
      startWebJsListeners(db, accountId, account.proxy_url);
      res.json({ ok: true, accountId, state: getConnectionState(accountId) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Loopback-only helper to query live connection state
  app.get('/api/internal/account-state/:id', (req, res) => {
    const isLocal = req.ip === '127.0.0.1' || req.ip === '::1' || req.ip === '::ffff:127.0.0.1';
    if (!isLocal) return res.status(403).json({ error: 'Local only' });
    const { getConnectionState } = require('./whatsapp/webjs-client');
    res.json({ ok: true, state: getConnectionState(req.params.id) });
  });

  // Static dashboard pages are served (and requests for them terminated)
  // before the API routers below, so login.html/style.css/etc. are reachable
  // without a session -- the pages themselves hold no data, they just call
  // the (auth-gated) API below and redirect to /login.html on a 401.
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Each of these routers requires auth internally (router.use(requireAuth))
  // since sends messages, manages contacts, or reads business data -- the
  // dashboard is meant to be reachable remotely by more than just the person
  // at this keyboard.
  app.use(contactsRouter);
  app.use(templatesRouter);
  app.use(campaignsRouter);
  app.use(inboundRouter);
  app.use(whatsappRouter);
  app.use(systemRouter);
  app.use(creditsRouter);
  app.use(adminRouter);
  app.use(licenseRouter);

  return app;
}

if (require.main === module) {
  const app = createApp();
  const { getDb } = require('./db');
  const db = getDb();

  // Schedule automated 30-day log purge & VACUUM maintenance task
  scheduleDbMaintenance(db);

  const licenseAtBoot = getLicenseStatus(db);
  if (licenseAtBoot.enforced && !licenseAtBoot.active) {
    console.warn(`[License] ${licenseAtBoot.reason === 'no_license' ? 'No license installed' : `License expired on ${licenseAtBoot.expires_at}`} -- WhatsApp sessions are NOT started. Install/renew with: npm run license, then restart.`);
  }

  if (!config.dryRun && licenseAtBoot.active) {
    // Lazy-required so a dry-run boot never pulls in Puppeteer. Each
    // configured dashboard account gets its own WhatsApp session -- if it
    // was previously linked, this resumes it automatically without a new
    // QR scan; if not, it just sits idle until that account clicks Connect.
    const { startWebJsListeners } = require('./whatsapp/webjs-listeners');
    const { getAccountById } = require('./services/accounts');
    try {
      // Reset any stale READY/CONNECTING statuses on boot so SQLite matches in-memory state
      db.prepare(`UPDATE accounts SET status = 'DISCONNECTED' WHERE status IN ('READY', 'CONNECTING')`).run();

      const fs = require('fs');
      const activeAccounts = db.prepare(`SELECT id, proxy_url, status FROM accounts WHERE is_active = 1`).all() as { id: string, proxy_url: string | null, status: string }[];
      
      const accountsToLaunch = activeAccounts.filter(acc => {
        const safeClientId = acc.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const sessionDbPath = path.join(config.whatsapp.webjsSessionPath, `session-${safeClientId}`, 'Default', 'IndexedDB', 'https_web.whatsapp.com_0.indexeddb.leveldb');
        return fs.existsSync(sessionDbPath);
      });

      console.log(`[Auto-Reconnect] Identified ${accountsToLaunch.length} active WhatsApp accounts to restore. Pacing sequentially (1 at a time)...`);

      const launchAccounts = async () => {
        for (const account of accountsToLaunch) {
          try {
            startWebJsListeners(db, account.id, account.proxy_url);
          } catch (e) {
            console.error(`[Auto-Reconnect] Failed to start ${account.id}:`, e);
          }
          await new Promise(resolve => setTimeout(resolve, 8000));
        }
      };
      // Run auto-reconnect asynchronously after server is listening so web dashboard loads immediately
      setTimeout(launchAccounts, 3000);
    } catch (err) {
      console.error('Failed to auto-reconnect WhatsApp accounts:', (err as Error).message);
    }
  }

  const server = app.listen(config.server.port, () => {
    console.log(`Server listening on port ${config.server.port} (DRY_RUN=${config.dryRun})`);
  });

  const gracefulShutdown = async () => {
    console.log('\n[Graceful Shutdown] Server is shutting down...');
    if (!config.dryRun) {
      try {
        const { destroyAll } = require('./whatsapp/webjs-client');
        await destroyAll();
      } catch (err) {
        console.error('Error during WhatsApp session teardown:', err);
      }
    }
    server.close(() => {
      console.log('Server closed.');
      process.exit(0);
    });
    // Force exit after 10s if graceful shutdown hangs
    setTimeout(() => {
      console.error('Could not close gracefully, forcing exit.');
      process.exit(1);
    }, 10000);
  };

  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGQUIT', gracefulShutdown);
}
