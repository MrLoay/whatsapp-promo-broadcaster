import { Router } from 'express';
import QRCode from 'qrcode';
import { config } from '../config';
import { requireAuth, requireAdmin } from '../auth';
import { getDb } from '../db';
import { getConnectionState, disconnect, testAccountConnection } from '../whatsapp/webjs-client';
import { isBroadcastRunning } from '../services/campaigns';
import { startWebJsListeners } from '../whatsapp/webjs-listeners';
import { getAccountById, upsertAccount, listAccounts, deleteAccount, type Account } from '../services/accounts';
import { assertLicenseActive, assertCanAddAccount, LicenseError } from '../services/license';
import { ProxyError, parseProxy, redactProxy, validateAccountProxy } from '../services/proxies';

export const whatsappRouter = Router();
whatsappRouter.use(requireAuth);
whatsappRouter.use(requireAdmin);

/** In license mode the dashboard never receives proxy credentials -- only protocol://host:port. */
function publicProxy(proxyUrl: string | null | undefined): string | null {
  if (!proxyUrl) return null;
  return config.license.enforce ? redactProxy(proxyUrl) : proxyUrl;
}

function publicAccount<T extends { proxy_url?: string | null }>(acc: T): T {
  return config.license.enforce ? { ...acc, proxy_url: publicProxy(acc.proxy_url) } : acc;
}

whatsappRouter.get('/accounts', (req, res) => {
  const db = getDb();
  const accounts = listAccounts(db);
  const states = accounts.map((acc) => {
    const state = getConnectionState(acc.id);
    return {
      id: acc.id,
      account_name: acc.account_name,
      proxy_url: publicProxy(acc.proxy_url),
      is_active: acc.is_active,
      status: acc.status,
      dbStatus: acc.status,
      liveStatus: state.status,
      qr: state.qr,
      qrDataUrl: state.qrDataUrl,
      error: state.error,
      phone: state.phone,
      pushname: state.pushname,
    };
  });
  res.json(states);
});

whatsappRouter.get('/whatsapp/status', async (req, res) => {
  const username = req.session.username!;
  const db = getDb();
  const state = getConnectionState(username);
  const account = getAccountById(db, username);
  const qrDataUrl = state.qrDataUrl || (state.qr ? await QRCode.toDataURL(state.qr) : null);
  res.json({
    status: state.status,
    qrDataUrl,
    error: state.error,
    account: account ? publicAccount(account) : { id: username, account_name: username, proxy_url: null, status: 'DISCONNECTED' }
  });
});

const demo = () => config.demoMode && config.dryRun;

/** DEMO_MODE: pretend to scan a QR code -- waiting for scan, then connecting, then READY (no real WhatsApp session). */
function simulateDemoConnect(db: ReturnType<typeof getDb>, accountId: string): void {
  upsertAccount(db, accountId, { status: 'QR_READY' });
  setTimeout(() => upsertAccount(db, accountId, { status: 'CONNECTING' }), 4000);
  setTimeout(() => {
    const a = getAccountById(db, accountId);
    if (a && a.status === 'CONNECTING') upsertAccount(db, accountId, { status: 'READY' });
  }, 8000);
}

whatsappRouter.post('/whatsapp/connect', async (req, res) => {
  if (config.dryRun && !demo()) {
    return res.status(400).json({ error: 'Set DRY_RUN=false before connecting a real WhatsApp session' });
  }
  const db = getDb();
  const accountId = req.body?.id || req.session.username!;
  const proxyUrl = req.body?.proxy_url;

  // If the account is currently disconnected or unauthenticated, clean up any stale
  // or corrupt session profile so Puppeteer can render a fresh QR code without hanging.
  const existing = getAccountById(db, accountId);

  // License mode: valid license, free account slot, and a dedicated unshared proxy.
  let proxyToSave: string | undefined = proxyUrl;
  if (config.license.enforce) {
    try {
      assertLicenseActive(db);
      if (!existing) assertCanAddAccount(db);

      // The dashboard only ever sees the masked proxy (no password). A reconnect sends that masked
      // value back, so treat "same host:port, no credentials" as "keep the saved proxy".
      if (proxyUrl && existing?.proxy_url) {
        const sent = parseProxy(proxyUrl);
        if (sent && !sent.hasCredentials && redactProxy(proxyUrl) === redactProxy(existing.proxy_url)) {
          proxyToSave = undefined;
        }
      }
      validateAccountProxy(db, accountId, proxyToSave !== undefined ? proxyToSave : existing?.proxy_url);
    } catch (err) {
      const status = err instanceof LicenseError ? 403 : err instanceof ProxyError ? 400 : 500;
      return res.status(status).json({ error: (err as Error).message });
    }
  }

  const state = getConnectionState(accountId);
  if ((!existing || existing.status === 'DISCONNECTED') && state.status !== 'ready' && state.status !== 'authenticated') {
    try {
      await disconnect(accountId, true);
    } catch {}
  }

  const account = upsertAccount(db, accountId, {
    account_name: req.body?.account_name || accountId,
    ...(proxyToSave !== undefined ? { proxy_url: proxyToSave } : {})
  });

  if (demo()) simulateDemoConnect(db, accountId);
  else startWebJsListeners(db, accountId, account.proxy_url);
  res.json({ started: true, account: publicAccount(account) });
});

whatsappRouter.get('/whatsapp/events', (req, res) => {
  const username = req.session.username!;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();

  const sendStatus = async () => {
    const db = getDb();
    const accounts = listAccounts(db).map((a) => publicAccount(a) as Account);
    const states = accounts.map((acc) => {
      const state = getConnectionState(acc.id);
      return {
        id: acc.id,
        account_name: acc.account_name,
        proxy_url: acc.proxy_url,
        is_active: acc.is_active,
        dbStatus: acc.status,
        liveStatus: state.status,
        qr: state.qr,
        qrDataUrl: state.qrDataUrl,
        error: state.error,
        phone: state.phone,
        pushname: state.pushname,
      };
    });

    const userState = getConnectionState(username);
    const userAccount = getAccountById(db, username);
    const qrDataUrl = userState.qrDataUrl || (userState.qr ? await QRCode.toDataURL(userState.qr) : null);

    const payload = JSON.stringify({
      accounts,
      states,
      status: userState.status,
      qrDataUrl,
      error: userState.error,
      account: userAccount ? publicAccount(userAccount) : { id: username, account_name: username, proxy_url: null, status: 'DISCONNECTED' },
    });
    res.write(`data: ${payload}\n\n`);
  };

  sendStatus();
  const interval = setInterval(sendStatus, 5000);

  req.on('close', () => {
    clearInterval(interval);
  });
});

whatsappRouter.post('/whatsapp/disconnect', async (req, res) => {
  const accountId = req.body?.id || req.session.username!;
  await disconnect(accountId);
  const db = getDb();
  upsertAccount(db, accountId, { status: 'DISCONNECTED' });
  res.json({ disconnected: true });
});

import fs from 'fs';
import path from 'path';

whatsappRouter.post('/whatsapp/delete', async (req, res) => {
  const accountId = req.body?.id;
  if (!accountId) return res.status(400).json({ error: 'Missing account id' });
  await disconnect(accountId);
  const db = getDb();
  deleteAccount(db, accountId);
  const safeClientId = accountId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessionDir = path.join(config.whatsapp.webjsSessionPath, `session-${safeClientId}`);
  try {
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  } catch {}
  res.json({ deleted: true });
});

/**
 * "Test" button: checks an account can really reach WhatsApp. Without sendTo nothing is sent.
 * With sendTo (a phone number) it also sends one short test message to that number.
 */
whatsappRouter.post('/whatsapp/test', async (req, res) => {
  const accountId = req.body?.id;
  if (!accountId || typeof accountId !== 'string') return res.status(400).json({ error: 'Missing account id' });
  const db = getDb();
  const account = getAccountById(db, accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  let sendTo: string | undefined;
  const raw = req.body?.sendTo;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const digits = String(raw).replace(/[\s\-()]/g, '');
    if (!/^\+?\d{8,15}$/.test(digits)) {
      return res.status(400).json({ error: 'Test number must be a phone number with country code, e.g. +60123456789' });
    }
    sendTo = digits.startsWith('+') ? digits : `+${digits}`;
    if (isBroadcastRunning()) {
      return res.status(409).json({ error: 'A broadcast is running right now. Send the test message after it finishes (a check without a message is fine).' });
    }
  }

  try {
    const result = await testAccountConnection(accountId, { sendTo, label: account.account_name || accountId });
    res.json(result);
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

whatsappRouter.post('/whatsapp/edit-name', async (req, res) => {
  const accountId = req.body?.id;
  const newName = req.body?.account_name;
  if (!accountId || !newName) return res.status(400).json({ error: 'Missing account id or name' });
  
  const db = getDb();
  const account = getAccountById(db, accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  
  upsertAccount(db, accountId, { account_name: newName });
  res.json({ updated: true });
});

whatsappRouter.post('/whatsapp/toggle', async (req, res) => {
  const accountId = req.body?.id;
  const isActive = req.body?.is_active;
  if (!accountId || typeof isActive !== 'boolean') return res.status(400).json({ error: 'Missing account id or is_active boolean' });
  
  const db = getDb();
  const account = getAccountById(db, accountId);
  if (!account) return res.status(404).json({ error: 'Account not found' });

  // Re-activating an account uses up a licensed slot
  if (isActive && !account.is_active) {
    try {
      assertCanAddAccount(db);
    } catch (err) {
      return res.status(err instanceof LicenseError ? 403 : 500).json({ error: (err as Error).message });
    }
  }

  upsertAccount(db, accountId, { is_active: isActive ? 1 : 0 });
  
  if (!isActive) {
    await disconnect(accountId);
  } else {
    // Attempt to start listeners again if ticked
    if (demo()) simulateDemoConnect(db, accountId);
    else startWebJsListeners(db, accountId, account.proxy_url);
  }
  
  res.json({ toggled: true, is_active: isActive });
});
