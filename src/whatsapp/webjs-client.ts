import fs from 'fs';
import path from 'path';
import { Client, LocalAuth, type Message } from 'whatsapp-web.js';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import { config } from '../config';
import { getDb } from '../db';

export type ConnectionStatus = 'idle' | 'connecting' | 'qr' | 'authenticated' | 'ready' | 'error';

interface Session {
  client: Client | null;
  readyPromise: Promise<Client> | null;
  connectionStatus: ConnectionStatus;
  latestQr: string | null;
  latestQrDataUrl: string | null;
  lastError: string | null;
  cleanup?: () => void;
}

// Each dashboard account (owner) gets its own WhatsApp session
const sessions = new Map<string, Session>();

function getSession(owner: string): Session {
  let session = sessions.get(owner);
  if (!session) {
    session = { client: null, readyPromise: null, connectionStatus: 'idle', latestQr: null, latestQrDataUrl: null, lastError: null };
    sessions.set(owner, session);
  }
  return session;
}

export function getActiveSessionCount(): number {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.client) count++;
  }
  return count;
}

let demoQrDataUrl: string | null = null;
QRCode.toDataURL('DEMO - this is not a real WhatsApp code', { margin: 1, width: 260 }).then((u) => { demoQrDataUrl = u; }).catch(() => {});

/** DEMO_MODE only: show an account's saved status as if it were a live session (fake phone, no real WhatsApp). */
function demoConnectionState(owner: string) {
  try {
    const row = getDb().prepare('SELECT status, account_name FROM accounts WHERE id = ?').get(owner) as
      | { status: string; account_name: string | null } | undefined;
    if (!row) return null;
    const status: ConnectionStatus =
      row.status === 'READY' ? 'ready' : row.status === 'CONNECTING' ? 'connecting' : row.status === 'QR_READY' ? 'qr' : 'idle';
    let h = 0;
    for (const ch of owner) h = (h * 131 + ch.charCodeAt(0) * 7919) % 100000007;
    h = (h * 48271) % 100000000;
    const phone = status === 'ready' ? `+60 12-${String(h).padStart(8, '0').slice(0, 3)} ${String(h).padStart(8, '0').slice(3, 7)}` : null;
    return { status, qr: status === 'qr' ? 'demo' : null, qrDataUrl: status === 'qr' ? demoQrDataUrl : null, error: null, phone, pushname: status === 'ready' ? row.account_name : null };
  } catch {
    return null;
  }
}


export function getConnectionState(owner: string): { 
  status: ConnectionStatus; 
  qr: string | null; 
  qrDataUrl: string | null;
  error: string | null;
  phone: string | null;
  pushname: string | null;
} {
  if (config.demoMode && config.dryRun) {
    const demo = demoConnectionState(owner);
    if (demo) return demo;
  }
  const s = getSession(owner);
  const isReady = s.connectionStatus === 'ready';
  const qr = (!isReady && s.latestQr) ? s.latestQr : null;
  const qrDataUrl = (!isReady && s.latestQrDataUrl) ? s.latestQrDataUrl : null;
  const phone = s.client?.info?.wid?.user ? `+${s.client.info.wid.user}` : null;
  const pushname = s.client?.info?.pushname || null;
  return { status: s.connectionStatus, qr, qrDataUrl, error: s.lastError, phone, pushname };
}

/**
 * Unofficial interim bridge (drives a real WhatsApp Web session via
 * Puppeteer) for use before a Meta WhatsApp Business account is approved.
 * Violates WhatsApp's ToS for bulk/automated sending -- carries real ban
 * risk.
 */
import * as proxyChain from 'proxy-chain';

/** Reduces a proxy URL to protocol://host:port so credentials never reach logs. */
export function redactProxyUrl(proxyUrl?: string | null): string | null {
  if (!proxyUrl) return null;
  try {
    const u = new URL(proxyUrl);
    return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch {
    return '[invalid proxy url]';
  }
}

/** Masks any user:password@ credentials embedded in free text (e.g. error messages). */
export function redactSecrets(text: string): string {
  return String(text).replace(/(\w+:\/\/)[^\/\s:@]+:[^\/\s@]+@/g, '$1***:***@');
}

export async function getWebJsClient(owner: string, proxyUrl?: string | null): Promise<Client> {
  const s = getSession(owner);
  if (!s.client) {
    let activeCount = 0;
    for (const session of sessions.values()) {
      if (session.client) activeCount++;
    }
    if (activeCount >= config.whatsapp.maxConcurrentSessions) {
      throw new Error(`Max active WhatsApp sessions limit (${config.whatsapp.maxConcurrentSessions}) reached. Cannot launch more Chromium processes.`);
    }

    const puppeteerArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-extensions',
      '--no-first-run',
      '--no-zygote',
      '--renderer-process-limit=1',
      '--disable-site-isolation-trials',
      '--disable-accelerated-2d-canvas',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-breakpad',
      '--disable-client-side-phishing-detection',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-domain-reliability',
      '--disable-hang-monitor',
      '--disable-ipc-flooding-protection',
      '--disable-popup-blocking',
      '--disable-prompt-on-repost',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--force-color-profile=srgb',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-default-browser-check',
      '--js-flags=--max-old-space-size=96',
      '--disk-cache-size=5242880',
      '--media-cache-size=5242880',
      '--disable-audio-output',
      '--window-size=800,600',
      '--disable-notifications',
      '--password-store=basic',
      '--use-mock-keychain'
    ];
    let localBridgeUrl: string | null = null;

    if (proxyUrl) {
      try {
        localBridgeUrl = await proxyChain.anonymizeProxy(proxyUrl);
        console.log(`[${owner}] Proxy local anonymized bridge established: ${localBridgeUrl}`);
        puppeteerArgs.push(`--proxy-server=${localBridgeUrl}`);
      } catch (err) {
        console.error(`[${owner}] Failed to create proxy bridge, falling back:`, redactSecrets((err as Error)?.message || String(err)));
        let formattedProxy = proxyUrl;
        try {
          const u = new URL(proxyUrl);
          formattedProxy = `${u.protocol}//${u.hostname}:${u.port}`;
        } catch {}
        puppeteerArgs.push(`--proxy-server=${formattedProxy}`);
      }
    }

    const safeClientId = owner.replace(/[^a-zA-Z0-9_-]/g, '_');

    // Clean up any stale Chromium Singleton locks left from previous crashes or migrations
    try {
      const sessionDir = path.join(config.whatsapp.webjsSessionPath, 'session-' + safeClientId);
      ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].forEach((lockFile) => {
        const lockPath = path.join(sessionDir, lockFile);
        try { fs.unlinkSync(lockPath); } catch {}
      });
    } catch {}

    s.client = new Client({
      authStrategy: new LocalAuth({ dataPath: config.whatsapp.webjsSessionPath, clientId: safeClientId }),
      qrMaxRetries: 15,
      authTimeoutMs: 90000,
      puppeteer: {
        headless: true,
        args: puppeteerArgs,
        timeout: 90000,
        protocolTimeout: 180000
      },
      webVersionCache: {
        type: 'remote',
        remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.2412.54.html'
      }
    });

    // Setup cleanup function
    s.cleanup = () => {
      if (localBridgeUrl) {
        proxyChain.closeAnonymizedProxy(localBridgeUrl, true).catch(() => {});
      }
    };

    s.client.on('disconnected', () => {
      if (s.cleanup) s.cleanup();
    });
  }
  return s.client;
}

function resetForRetry(owner: string): void {
  // A failed launch/auth attempt must not be cached forever -- otherwise the
  // dashboard's "Connect" button looks like it retries but silently returns
  // the same stale rejected promise every time. Clearing both lets the next
  // ensureReady() call build a fresh Client and actually try again.
  const s = getSession(owner);
  const oldClient = s.client;
  if (s.cleanup) {
    try { s.cleanup(); } catch {}
    s.cleanup = undefined;
  }
  s.client = null;
  s.readyPromise = null;
  s.latestQr = null; // Wipe stale QR on reset!
  s.latestQrDataUrl = null;
  if (oldClient) {
    try {
      if (oldClient.pupBrowser) {
        const proc = oldClient.pupBrowser.process();
        if (proc && proc.pid) {
          try { process.kill(proc.pid, 'SIGKILL'); } catch {}
        }
        oldClient.pupBrowser.close().catch(() => {});
      }
    } catch {}
    oldClient.destroy().catch(() => {});
  }
}

export async function ensureReady(owner: string, proxyUrl?: string | null): Promise<Client> {
  const s = getSession(owner);
  s.lastError = null; // Clear any old error on new attempt
  if (s.connectionStatus === 'error' || s.connectionStatus === 'idle') {
    s.connectionStatus = 'connecting';
  }
  if (s.readyPromise) return s.readyPromise;

  s.readyPromise = new Promise<Client>(async (resolve, reject) => {
    try {
      const c = await getWebJsClient(owner, proxyUrl);
      c.on('qr', async (qr) => {
        s.connectionStatus = 'qr';
        s.latestQr = qr;
        s.lastError = null;
        try {
          s.latestQrDataUrl = await QRCode.toDataURL(qr, { width: 240, margin: 1 });
        } catch {
          s.latestQrDataUrl = null;
        }
        console.log(`\n[${owner}] Scan this QR code in WhatsApp on your phone: Settings > Linked Devices > Link a Device\n`);
        qrcodeTerminal.generate(qr, { small: true });
      });

      c.on('authenticated', () => {
        s.connectionStatus = 'authenticated';
        s.latestQr = null;
        s.latestQrDataUrl = null;
        s.lastError = null;
        console.log(`[${owner}] whatsapp-web.js: authenticated, session saved for next time.`);
      });
      c.on('auth_failure', (msg) => {
        s.connectionStatus = 'error';
        s.lastError = msg;
        s.latestQr = null;
        s.latestQrDataUrl = null;
        resetForRetry(owner);
        reject(new Error(`whatsapp-web.js auth failure: ${msg}`));
      });
      c.on('ready', () => {
        s.connectionStatus = 'ready';
        s.latestQr = null;
        s.latestQrDataUrl = null;
        s.lastError = null;
        console.log(`[${owner}] whatsapp-web.js: client ready.`);
        resolve(c);
      });
      c.on('disconnected', () => {
        s.connectionStatus = 'idle';
        s.latestQr = null;
        s.latestQrDataUrl = null;
        resetForRetry(owner);
      });
      c.initialize().catch((err) => {
        s.connectionStatus = 'error';
        s.lastError = err.message;
        s.latestQr = null;
        s.latestQrDataUrl = null;
        resetForRetry(owner);
        reject(err);
      });
    } catch (err) {
      reject(err);
    }
  });

  return s.readyPromise;
}

/** Logs out of WhatsApp (clears the saved session -- next connect needs a fresh QR scan) and resets state. */
export async function disconnect(owner: string, purgeSession: boolean = true): Promise<void> {
  const s = getSession(owner);
  const c = s.client;
  s.client = null;
  s.readyPromise = null;
  s.connectionStatus = 'idle';
  s.latestQr = null;
  s.latestQrDataUrl = null;
  s.lastError = null;
  if (s.cleanup) {
    s.cleanup();
    s.cleanup = undefined;
  }
  
  if (c) {
    const withTimeout = (promise: Promise<any>, ms: number) =>
      Promise.race([promise, new Promise((res) => setTimeout(res, ms))]);

    try {
      await withTimeout(c.logout(), 1000);
    } catch {}
    try {
      if (c.pupBrowser) {
        const proc = c.pupBrowser.process();
        if (proc && proc.pid) {
          try { process.kill(proc.pid, 'SIGKILL'); } catch {}
        }
        await withTimeout(c.pupBrowser.close(), 1000);
      }
    } catch {}
    try {
      await withTimeout(c.destroy(), 1000);
    } catch {}
  }

  if (purgeSession) {
    try {
      const safeClientId = owner.replace(/[^a-zA-Z0-9_-]/g, '_');
      const sessionDir = path.join(config.whatsapp.webjsSessionPath, 'session-' + safeClientId);
      if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

/** 
 * Safely destroys all active sessions and kills their browser processes.
 * Essential for preventing zombie Chromium processes on server restart.
 */
export async function destroyAll(): Promise<void> {
  const promises = [];
  for (const owner of sessions.keys()) {
    const s = sessions.get(owner);
    if (s && s.client) {
      console.log(`[Graceful Shutdown] Tearing down WhatsApp session for ${owner}...`);
      promises.push(
        Promise.resolve().then(async () => {
          try {
            if (s.client?.pupBrowser) {
              const proc = s.client.pupBrowser.process();
              if (proc && proc.pid) {
                try { process.kill(proc.pid, 'SIGKILL'); } catch {}
              }
              await s.client.pupBrowser.close().catch(() => {});
            }
          } catch {}
          try {
            await s.client?.destroy().catch(() => {});
          } catch {}
          if (s.cleanup) {
            try { s.cleanup(); } catch {}
          }
        })
      );
    }
  }
  await Promise.all(promises);
  sessions.clear();
}

import { MessageMedia } from 'whatsapp-web.js';

export async function sendTextMessage(
  owner: string, 
  toPhoneE164: string, 
  text: string, 
  mediaPath?: string, 
  mediaMimeType?: string
): Promise<{ id: string }> {
  if (config.dryRun) {
    const fakeId = `dryrun-webjs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    console.log(`[DRY_RUN web_js][${owner}] Would send to ${toPhoneE164}:\n${text}\nMedia: ${mediaPath ?? 'None'}`);
    return { id: fakeId };
  }

  const s = getSession(owner);
  if (s.connectionStatus !== 'ready' || !s.client) {
    throw new Error(`WhatsApp session for ${owner} is not ready (status: ${s.connectionStatus})`);
  }
  const c = s.client;
  
  const rawNumber = toPhoneE164.replace(/^\+/, '');

  const registered = await c.getNumberId(rawNumber);
  if (!registered) {
    throw new Error(`${toPhoneE164} is not a registered WhatsApp number (or is unreachable) -- skipped.`);
  }

  let messageContent: string | MessageMedia = text;
  let options: any = { waitUntilMsgSent: true };

  if (mediaPath && fs.existsSync(mediaPath)) {
    try {
      const b64data = fs.readFileSync(mediaPath, { encoding: 'base64' });
      let finalMime = mediaMimeType;

      // If mimeType not provided or generic, detect via extension or file magic bytes
      if (!finalMime || finalMime === 'application/octet-stream') {
        const ext = path.extname(mediaPath).toLowerCase();
        if (ext === '.jpg' || ext === '.jpeg') finalMime = 'image/jpeg';
        else if (ext === '.png') finalMime = 'image/png';
        else if (ext === '.webp') finalMime = 'image/webp';
        else if (ext === '.gif') finalMime = 'image/gif';
        else if (ext === '.mp4') finalMime = 'video/mp4';
        else if (ext === '.pdf') finalMime = 'application/pdf';
        else {
          // Detect by magic bytes
          const buf = fs.readFileSync(mediaPath);
          if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
            finalMime = 'image/jpeg';
          } else if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
            finalMime = 'image/png';
          } else if (buf.length >= 12 && buf.toString('utf8', 0, 4) === 'RIFF' && buf.toString('utf8', 8, 12) === 'WEBP') {
            finalMime = 'image/webp';
          } else {
            finalMime = 'image/jpeg';
          }
        }
      }

      const fileExt = finalMime.includes('png') ? 'png' : finalMime.includes('webp') ? 'webp' : 'jpg';
      const filename = path.basename(mediaPath).includes('.')
        ? path.basename(mediaPath)
        : `photo_${Date.now()}.${fileExt}`;

      messageContent = new MessageMedia(finalMime, b64data, filename);
      if (text) {
        options.caption = text;
      }
    } catch (err) {
      console.error(`[${owner}] Failed to load media from ${mediaPath}:`, err);
      // Fallback to text only if media fails
      messageContent = text;
    }
  }

  if (!c.pupPage || c.pupPage.isClosed()) {
    throw new Error(`WhatsApp page for ${owner} is closed or unreachable.`);
  }

  // Ensure WWebJS helper module is alive and patch media memoize getter issue
  try {
    await c.pupPage.evaluate(() => {
      const w = globalThis as any;
      if (!w.WWebJS) return false;
      if (!w.WWebJS._mediaMemoizePatched) {
        w.WWebJS._mediaMemoizePatched = true;
        
        // Patch processMediaData to strip __x_id
        const origProcess = w.WWebJS.processMediaData;
        if (origProcess) {
          w.WWebJS.processMediaData = async function(...args: any[]) {
            const res = await origProcess.apply(this, args);
            if (res) {
              try { delete res.__x_id; } catch {}
              if (res.toJSON) {
                const origToJSON = res.toJSON;
                res.toJSON = function() {
                  const json = origToJSON.apply(this, arguments);
                  if (json) {
                    try { delete json.__x_id; } catch {}
                  }
                  return json;
                };
              }
            }
            return res;
          };
        }

        // Patch sendMessage to delete message.__x_id
        const origSend = w.WWebJS.sendMessage;
        if (origSend) {
          w.WWebJS.sendMessage = async function(chat: any, content: any, opts: any = {}) {
            if (opts && opts.media) {
              try { delete opts.media.__x_id; } catch {}
            }
            return origSend.apply(this, arguments);
          };
        }
      }
      return true;
    });
  } catch {}

  let message: any = null;
  try {
    message = await c.sendMessage(registered._serialized, messageContent, options);
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (errMsg.includes('Execution context was destroyed') || errMsg.includes('Target closed') || errMsg.includes('Session closed')) {
      throw new Error(`Account ${owner} session connection dropped: ${errMsg}`);
    }
    // Fallback without waitUntilMsgSent if that option was rejected by the page
    message = await c.sendMessage(registered._serialized, messageContent, { caption: options.caption });
  }

  let wamid: string | null = null;
  if (message?.id?._serialized) {
    wamid = message.id._serialized;
  } else if (typeof message?.id === 'string') {
    wamid = message.id;
  } else {
    // Attempt to extract the newly created message id directly from the chat model
    try {
      if (c.pupPage && !c.pupPage.isClosed()) {
        wamid = await c.pupPage.evaluate((chatId: string) => {
          try {
            const chat = (globalThis as any).WWebJS?.getChat(chatId, { getAsModel: false });
            if (chat && chat.msgs && chat.msgs.last) {
              const last = chat.msgs.last();
              return last?.id?._serialized || (typeof last?.id === 'string' ? last.id : null);
            }
          } catch {}
          return null;
        }, registered._serialized);
      }
    } catch {}
  }

  const finalId = wamid || `wwebjs-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  return { id: finalId };
}

// ---------------------------------------------------------------------------
// Account health test ("Test" button on the dashboard)
// ---------------------------------------------------------------------------

export interface AccountTestStep {
  key: 'session' | 'responds' | 'lookup' | 'duplicate' | 'message';
  ok: boolean;
  detail: string;
  ms: number;
}

export interface AccountTestResult {
  ok: boolean;
  /** One plain-language sentence for the dashboard. */
  verdict: string;
  steps: AccountTestStep[];
  testedAt: string;
  simulated?: boolean;
}

class StepTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new StepTimeout(`no answer in ${Math.round(ms / 1000)}s`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Accounts currently being tested, so a double-click can't stack tests on a struggling browser. */
const testsInProgress = new Set<string>();

export const TEST_TIMEOUTS = { responds: 20_000, lookup: 25_000, message: 90_000 };

/**
 * Checks that an account can really talk to WhatsApp -- not just that it shows READY.
 * Without `sendTo` NOTHING is sent: it asks WhatsApp for the connection state and looks up the account's
 * OWN number (the same lookup every broadcast message does first, which is where frozen accounts hang).
 * With `sendTo` it also sends one short test message to that number.
 */
export async function testAccountConnection(owner: string, opts: { sendTo?: string; label?: string } = {}): Promise<AccountTestResult> {
  const steps: AccountTestStep[] = [];
  const testedAt = new Date().toISOString();
  const finish = (verdict: string, simulated = false): AccountTestResult => ({
    ok: steps.every((s) => s.ok), verdict, steps, testedAt, ...(simulated ? { simulated } : {}),
  });

  if (config.dryRun) {
    // No real WhatsApp in dry-run/demo: report what the dashboard state says, clearly marked as simulated.
    const st = getConnectionState(owner);
    const ready = st.status === 'ready';
    steps.push({ key: 'session', ok: ready, detail: ready ? 'Connected (simulated)' : `Not connected (status: ${st.status})`, ms: 0 });
    if (ready) {
      steps.push({ key: 'responds', ok: true, detail: 'CONNECTED (simulated)', ms: 0 });
      steps.push({ key: 'lookup', ok: true, detail: 'Number lookup OK (simulated)', ms: 0 });
      if (opts.sendTo) steps.push({ key: 'message', ok: true, detail: `Test message to ${opts.sendTo} (simulated, nothing sent)`, ms: 0 });
    }
    return finish(ready ? 'Demo mode: this account would pass. No real WhatsApp was contacted.' : 'Not connected. Press Connect first.', true);
  }

  if (testsInProgress.has(owner)) throw new Error('A test is already running for this account. Please wait.');
  testsInProgress.add(owner);
  try {
    const s = getSession(owner);
    const c = s.client;
    if (s.connectionStatus !== 'ready' || !c || !c.pupPage || c.pupPage.isClosed()) {
      steps.push({ key: 'session', ok: false, detail: `Not connected (status: ${s.connectionStatus})`, ms: 0 });
      return finish('This account is not connected. Press Connect and scan the QR code with the phone.');
    }
    const ownNumber = c.info?.wid?.user;
    steps.push({ key: 'session', ok: true, detail: ownNumber ? `Connected as +${ownNumber}` : 'Connected', ms: 0 });

    // 1) Does the WhatsApp Web page answer at all, and what does WhatsApp say about the connection?
    let t0 = Date.now();
    try {
      const state = await withTimeout(c.getState(), TEST_TIMEOUTS.responds);
      const ms = Date.now() - t0;
      if (state === 'CONNECTED') {
        steps.push({ key: 'responds', ok: true, detail: 'WhatsApp says: CONNECTED', ms });
      } else {
        steps.push({ key: 'responds', ok: false, detail: `WhatsApp says: ${state ?? 'no state'}`, ms });
        const why =
          state === 'CONFLICT' ? 'This number is open somewhere else (another WhatsApp Web or another account card). Close the other one, then test again.'
          : state === 'UNPAIRED' || state === 'UNPAIRED_IDLE' ? 'The phone has logged this device out. Disconnect, then Connect and scan the QR again.'
          : state === 'TIMEOUT' ? 'The phone or the network is not answering. Check the phone has internet, then test again.'
          : 'WhatsApp is not fully connected. Disconnect, then Connect and scan the QR again.';
        return finish(why);
      }
    } catch (err) {
      steps.push({ key: 'responds', ok: false, detail: err instanceof StepTimeout ? `Frozen: ${err.message}` : redactSecrets((err as Error).message), ms: Date.now() - t0 });
      return finish('This account is frozen: the WhatsApp page is not answering. It cannot send. Disconnect, then Connect and scan the QR again.');
    }

    // 2) Same number shown on another ready card? Two automated sessions on one number block each other.
    const twins: string[] = [];
    if (ownNumber) {
      for (const [otherId, other] of sessions) {
        if (otherId !== owner && other.connectionStatus === 'ready' && other.client?.info?.wid?.user === ownNumber) twins.push(otherId);
      }
    }
    steps.push({
      key: 'duplicate', ok: twins.length === 0, ms: 0,
      detail: twins.length === 0 ? 'No other card uses this number' : `Same number is also connected on: ${twins.join(', ')}`,
    });

    // 3) The lookup every broadcast message does first. Frozen/restricted accounts hang here.
    t0 = Date.now();
    try {
      const id = ownNumber ? await withTimeout(c.getNumberId(ownNumber), TEST_TIMEOUTS.lookup) : null;
      const ms = Date.now() - t0;
      if (!ownNumber) {
        steps.push({ key: 'lookup', ok: false, detail: 'Could not read this account\'s own number', ms });
      } else if (id) {
        steps.push({ key: 'lookup', ok: true, detail: `Number lookup answered in ${(ms / 1000).toFixed(1)}s`, ms });
      } else {
        steps.push({ key: 'lookup', ok: false, detail: 'WhatsApp did not recognise this account\'s own number', ms });
      }
    } catch (err) {
      steps.push({ key: 'lookup', ok: false, detail: err instanceof StepTimeout ? `No answer from WhatsApp (${err.message})` : redactSecrets((err as Error).message), ms: Date.now() - t0 });
    }
    const lookup = steps[steps.length - 1];
    if (!lookup.ok) {
      return finish('WhatsApp is not answering this account. It will not be able to send. The number may be restricted by WhatsApp: check the phone for a warning, or Disconnect and scan the QR again.');
    }

    // 4) Optional real message.
    if (opts.sendTo) {
      t0 = Date.now();
      try {
        const text = `Test message from your broadcast system${opts.label ? ` (account: ${opts.label})` : ''}. If you received this, the account can send. You can ignore it.`;
        await withTimeout(sendTextMessage(owner, opts.sendTo, text), TEST_TIMEOUTS.message);
        steps.push({ key: 'message', ok: true, detail: `Test message sent to ${opts.sendTo}`, ms: Date.now() - t0 });
      } catch (err) {
        steps.push({ key: 'message', ok: false, detail: err instanceof StepTimeout ? `Send froze (${err.message})` : redactSecrets((err as Error).message), ms: Date.now() - t0 });
        return finish('The account is connected but could not send the test message. WhatsApp may be restricting this number.');
      }
    }

    if (twins.length > 0) {
      return finish(`Works, but the same number is connected on another card (${twins.join(', ')}). Disconnect one of them, or they will block each other during a broadcast.`);
    }
    return finish(opts.sendTo
      ? `Healthy: the account sent the test message to ${opts.sendTo}. Check that phone to be sure it arrived.`
      : 'Healthy: WhatsApp is answering this account. (No message was sent.)');
  } finally {
    testsInProgress.delete(owner);
  }
}
