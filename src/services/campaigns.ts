import type Database from 'better-sqlite3';
import { config } from '../config';
import { sendCampaignMessage } from '../whatsapp/dispatch';
import { getConnectionState } from '../whatsapp/webjs-client';
import { listOptedInContacts, type Contact } from './contacts';
import { getTemplateById, registerTemplate, type MessageTemplate } from './templates';
import { getCreditBalance, deductCredits, getCostPerMsg } from './credits';
import { updateAccountStatus } from './accounts';
import { assertLicenseActive } from './license';

export interface Campaign {
  id: number;
  owner: string;
  name: string;
  template_id: number;
  variable_values: string | null;
  status: 'draft' | 'sending' | 'completed' | 'failed';
  total_targeted?: number;
  scheduling_mode?: 'round_robin' | 'batch_sync';
  batch_rest_seconds?: number;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface SendSummary {
  campaignId: number;
  totalTargeted: number;
  sent: number;
  failed: number;
  throttledOut: number; // recipients skipped because they'd exceed the 24h tier limit
}

export function createCampaign(
  db: Database.Database,
  owner: string,
  name: string,
  templateId: number,
  variableValues: string[],
  schedulingMode: 'round_robin' | 'batch_sync' = 'round_robin',
  batchRestSeconds: number = 60
): Campaign {
  const template = getTemplateById(db, owner, templateId);
  if (!template) throw new Error(`Template ${templateId} not found`);
  // personalize_name templates get their {{1}} filled per-recipient at send
  // time from contacts.name, so a fixed campaign-wide value isn't required.
  if (!template.personalize_name && variableValues.length !== template.variable_count) {
    throw new Error(
      `Template "${template.name}" expects ${template.variable_count} variable(s), got ${variableValues.length}`
    );
  }
  const info = db
    .prepare(
      `INSERT INTO campaigns (owner, name, template_id, variable_values, scheduling_mode, batch_rest_seconds)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(owner, name, templateId, JSON.stringify(variableValues), schedulingMode, batchRestSeconds);
  return getCampaignById(db, owner, info.lastInsertRowid as number)!;
}

/** One message tab from the dashboard, with its own optional image. */
export interface MessageVariantInput {
  text: string;
  mediaPath?: string;
  mediaMimeType?: string;
}

/**
 * Simplified campaign creation for the dashboard: just a name and a message,
 * no separate template management step. If the message contains {{name}},
 * it's rewritten to the templates.body_text placeholder convention ({{1}})
 * and marked personalize_name so each recipient gets their own name filled
 * in automatically at send time.
 */
export function createQuickCampaign(
  db: Database.Database,
  owner: string,
  name: string,
  message: string,
  mediaPath?: string,
  mediaMimeType?: string,
  schedulingMode: 'round_robin' | 'batch_sync' = 'round_robin',
  batchRestSeconds: number = 60,
  variants?: MessageVariantInput[]
): Campaign {
  const toPlaceholder = (s: string) => s.replace(/\{\{name\}\}/g, '{{1}}');
  const personalizeName = variants && variants.length > 0
    ? variants.some((v) => v.text.includes('{{name}}'))
    : message.includes('{{name}}');
  const bodyText = personalizeName ? toPlaceholder(message) : message;

  const template = registerTemplate(db, owner, {
    name: `${name}-${Date.now()}`,
    bodyText,
    variableCount: personalizeName ? 1 : 0,
    personalizeName,
    mediaPath,
    mediaMimeType,
    variants: variants?.map((v) => ({ body: toPlaceholder(v.text), media_path: v.mediaPath ?? null, media_mime_type: v.mediaMimeType ?? null })),
  });

  return createCampaign(db, owner, name, template.id, [], schedulingMode, batchRestSeconds);
}

function getMalaysiaBroadcastName(): string {
  const d = new Date();
  const formatted = new Intl.DateTimeFormat('en-MY', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(d);
  return `Broadcast ${formatted}`;
}

/** Creates a quick campaign from just a message and sends it immediately -- the one-click flow from the Home page. */
export async function sendNow(
  db: Database.Database,
  owner: string,
  message: string,
  delayMode?: string,
  customDelay?: number,
  mediaPath?: string,
  mediaMimeType?: string,
  accountId?: string,
  rotationBatch?: number,
  schedulingMode: 'round_robin' | 'batch_sync' = 'round_robin',
  batchRestSeconds: number = 60,
  variants?: MessageVariantInput[]
): Promise<Campaign> {
  // Refuse up front (HTTP 403 to the dashboard) if the license is missing/expired
  assertLicenseActive(db);
  // ...and if another broadcast is still running (checked before anything is created, so no stray campaign row is left)
  assertNoBroadcastRunning();

  // Automatically prepend greeting and name if the user didn't include it
  const withGreeting = (m: string) =>
    !m.includes('{{name}}') && !m.includes('{{1}}') ? `{Hello|Hi|Hey|Greetings} {{name}},\n\n${m}` : m;

  // Per-tab images: each tab keeps its own image; the greeting is added per tab.
  const finalVariants = variants && variants.length > 0
    ? variants.map((v) => ({ ...v, text: withGreeting(v.text.trim()).trimEnd() }))
    : undefined;
  const finalMessage = finalVariants
    ? (finalVariants.length === 1 ? finalVariants[0].text : `{${finalVariants.map((v) => v.text).join('|')}}`)
    : withGreeting(message);

  const campaign = createQuickCampaign(
    db,
    owner,
    getMalaysiaBroadcastName(),
    finalMessage,
    mediaPath,
    mediaMimeType,
    schedulingMode,
    batchRestSeconds,
    finalVariants
  );

  if (config.dryRun) {
    const summary = await sendCampaign(
      db,
      owner,
      campaign.id,
      delayMode,
      customDelay,
      accountId,
      rotationBatch,
      schedulingMode,
      batchRestSeconds
    );
    return { ...campaign, ...summary };
  }

  // Kick off campaign dispatch in the background so the UI doesn't hang
  sendCampaign(
    db,
    owner,
    campaign.id,
    delayMode,
    customDelay,
    accountId,
    rotationBatch,
    schedulingMode,
    batchRestSeconds
  ).catch(console.error);

  return campaign;
}

export function getCampaignById(db: Database.Database, owner: string, id: number, isAdmin: boolean = false): Campaign | undefined {
  if (isAdmin) {
    return db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as Campaign | undefined;
  }
  return db.prepare('SELECT * FROM campaigns WHERE id = ? AND owner = ?').get(id, owner) as Campaign | undefined;
}

export interface CampaignWithStats extends Campaign {
  template_name: string;
  totalTargeted: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  /** Recipients a "Retry failed" would re-send (never attempted). 0 while the broadcast is still sending. */
  retryable: number;
}

export function listCampaignsWithStats(db: Database.Database, owner: string): CampaignWithStats[] {
  return db
    .prepare(
      `SELECT c.*, t.name as template_name,
         c.total_targeted as totalTargeted,
         SUM(CASE WHEN cr.status IN ('sent', 'delivered', 'read') THEN 1 ELSE 0 END) as sent,
         SUM(CASE WHEN cr.status = 'delivered' THEN 1 ELSE 0 END) as delivered,
         SUM(CASE WHEN cr.status = 'read' THEN 1 ELSE 0 END) as read,
         SUM(CASE WHEN cr.status = 'failed' THEN 1 ELSE 0 END) as failed,
         SUM(CASE WHEN c.status != 'sending' AND ${retryableWhere} THEN 1 ELSE 0 END) as retryable
       FROM campaigns c
       LEFT JOIN templates t ON t.id = c.template_id
       LEFT JOIN campaign_recipients cr ON cr.campaign_id = c.id
       WHERE c.owner = ?
       GROUP BY c.id
       ORDER BY c.id DESC`
    )
    .all(owner) as CampaignWithStats[];
}

export interface CampaignRecipientDetail {
  id: number;
  contact_id: number;
  phone: string;
  name: string | null;
  status: string;
  wamid: string | null;
  error: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  account_id: string | null;
  account_name: string | null;
  variant: number | null;
}

export function getCampaignRecipients(
  db: Database.Database,
  owner: string,
  campaignId: number,
  isAdmin: boolean = false
): CampaignRecipientDetail[] {
  const whereClause = isAdmin ? 'cr.campaign_id = ?' : 'cr.campaign_id = ? AND c.owner = ?';
  const params = isAdmin ? [campaignId] : [campaignId, owner];
  return db
    .prepare(
      `SELECT cr.id, cr.contact_id, COALESCE(cr.phone, ct.phone, 'Unknown') as phone, COALESCE(cr.name, ct.name) as name, cr.status, cr.wamid, cr.error, cr.sent_at, cr.delivered_at, cr.read_at,
              cr.account_id, COALESCE(cr.account_name, acc.account_name, cr.account_id) as account_name, cr.variant
       FROM campaign_recipients cr
       LEFT JOIN contacts ct ON ct.id = cr.contact_id
       LEFT JOIN accounts acc ON acc.id = cr.account_id
       JOIN campaigns c ON c.id = cr.campaign_id
       WHERE ${whereClause}
       ORDER BY cr.id`
    )
    .all(...params) as CampaignRecipientDetail[];
}

function countRecentlyMessaged(db: Database.Database, owner: string): number {
  // Unique contacts sent a message (any campaign) in the last 24h, for this
  // owner's own WhatsApp session -- proxy for that account's tier usage.
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT cr.contact_id) as n FROM campaign_recipients cr
       JOIN campaigns c ON c.id = cr.campaign_id
       WHERE c.owner = ? AND cr.sent_at IS NOT NULL AND cr.sent_at >= datetime('now', '-1 day')`
    )
    .get(owner) as { n: number };
  return row.n;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Broadcasts currently being dispatched by THIS process. Kept in memory on purpose: a campaign row left as
 * 'sending' after a crash/restart must not block new broadcasts forever, but two live broadcasts must never
 * share the same WhatsApp accounts (that overloads the browsers -> timeouts -> accounts dropped).
 */
const runningCampaigns = new Set<number>();

export class BroadcastBusyError extends Error {
  constructor(public runningCampaignId: number) {
    super(
      `Another broadcast (#${runningCampaignId}) is still sending. Wait for it to finish, or press Stop on it, then try again. ` +
        `Running two at once overloads the WhatsApp accounts and gets them disconnected.`
    );
    this.name = 'BroadcastBusyError';
  }
}

/** True while a broadcast is being dispatched by this process. */
export function isBroadcastRunning(): boolean {
  return runningCampaigns.size > 0;
}

function assertNoBroadcastRunning(): void {
  const first = runningCampaigns.values().next();
  if (!first.done) throw new BroadcastBusyError(first.value);
}

/**
 * Sends a campaign to all of this owner's opted-in contacts not already
 * recorded for it. Stops queuing new sends once the rolling 24h tier limit
 * would be exceeded -- re-running this later resumes with whoever's left
 * (idempotent via the campaign_recipients UNIQUE(campaign_id, contact_id)
 * constraint).
 *
 * Only one broadcast may run at a time (throws BroadcastBusyError otherwise).
 * With retryOnly, only recipients that were never actually attempted are re-sent (see retryableWhere).
 */
export async function sendCampaign(
  db: Database.Database,
  owner: string,
  campaignId: number,
  delayMode: string = 'auto',
  customDelaySec: number = 120,
  accountId?: string,
  rotationBatch: number = 1,
  schedulingMode?: 'round_robin' | 'batch_sync',
  batchRestSeconds?: number,
  retryOnly: boolean = false
): Promise<SendSummary> {
  assertNoBroadcastRunning();
  runningCampaigns.add(campaignId);
  try {
    return await runCampaign(db, owner, campaignId, delayMode, customDelaySec, accountId, rotationBatch, schedulingMode, batchRestSeconds, retryOnly);
  } finally {
    runningCampaigns.delete(campaignId);
  }
}

/**
 * Recipients that were NEVER tried: still queued, or failed only because every account went offline first.
 * Invalid numbers and real delivery errors are not retried (re-sending them would just fail again or double-message).
 */
const RETRYABLE_ERROR_PREFIX = 'All blasting accounts went offline';
const retryableWhere = `(cr.status = 'queued' OR (cr.status = 'failed' AND cr.error LIKE '${RETRYABLE_ERROR_PREFIX}%'))`;

/** How many recipients of this campaign a "Retry failed" would re-send right now. */
export function countRetryable(db: Database.Database, owner: string, campaignId: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM campaign_recipients cr JOIN campaigns c ON c.id = cr.campaign_id
       WHERE cr.campaign_id = ? AND c.owner = ? AND ${retryableWhere}`
    )
    .get(campaignId, owner) as { n: number };
  return row.n;
}

/**
 * Re-sends only the never-attempted recipients of a finished broadcast. Runs in the background like a normal
 * send (awaited in dry-run). Throws if the campaign is unknown, still sending, nothing is retryable, or another
 * broadcast is running.
 */
export async function retryFailedRecipients(
  db: Database.Database,
  owner: string,
  campaignId: number,
  delayMode?: string,
  customDelaySec?: number,
  accountId?: string,
  rotationBatch?: number,
  schedulingMode?: 'round_robin' | 'batch_sync',
  batchRestSeconds?: number
): Promise<{ campaignId: number; retrying: number }> {
  assertLicenseActive(db);
  assertNoBroadcastRunning();
  const campaign = getCampaignById(db, owner, campaignId);
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`);
  if (campaign.status === 'sending') throw new Error('This broadcast is still sending.');
  const retrying = countRetryable(db, owner, campaignId);
  if (retrying === 0) throw new Error('Nothing to retry: no contacts in this broadcast were left unsent.');

  const run = () =>
    sendCampaign(db, owner, campaignId, delayMode, customDelaySec, accountId, rotationBatch, schedulingMode, batchRestSeconds, true);
  if (config.dryRun) {
    await run();
  } else {
    run().catch(console.error);
  }
  return { campaignId, retrying };
}

async function runCampaign(
  db: Database.Database,
  owner: string,
  campaignId: number,
  delayMode: string,
  customDelaySec: number,
  accountId: string | undefined,
  rotationBatch: number,
  schedulingMode: 'round_robin' | 'batch_sync' | undefined,
  batchRestSeconds: number | undefined,
  retryOnly: boolean
): Promise<SendSummary> {
  assertLicenseActive(db);
  const campaign = getCampaignById(db, owner, campaignId);
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`);
  const template = getTemplateById(db, owner, campaign.template_id) as MessageTemplate;
  const fixedVariableValues: string[] = JSON.parse(campaign.variable_values ?? '[]');

  const summary: SendSummary = { campaignId, totalTargeted: 0, sent: 0, failed: 0, throttledOut: 0 };

  try {
    const alreadyDone = new Set(
      (
        db
          .prepare(`SELECT contact_id FROM campaign_recipients WHERE campaign_id = ? AND status IN ('sent', 'delivered', 'read')`)
          .all(campaignId) as { contact_id: number }[]
      ).map((r) => r.contact_id)
    );

    // Retry mode: only recipients that were never attempted (and are still opted in); everyone else stays as recorded.
    const retryIds = retryOnly
      ? new Set(
          (
            db
              .prepare(`SELECT cr.contact_id FROM campaign_recipients cr WHERE cr.campaign_id = ? AND ${retryableWhere}`)
              .all(campaignId) as { contact_id: number }[]
          ).map((r) => r.contact_id)
        )
      : null;
    const candidates: Contact[] = listOptedInContacts(db, owner).filter(
      (c) => !alreadyDone.has(c.id) && (!retryIds || retryIds.has(c.id))
    );
    summary.totalTargeted = candidates.length;

    // Pre-insert all candidate contacts into campaign_recipients with status 'queued'
    const insertRecipient = db.prepare(
      // phone/name are saved on the history row itself so the report survives later contact deletion
      `INSERT INTO campaign_recipients (campaign_id, contact_id, status, phone, name)
       VALUES (?, ?, 'queued', ?, ?)
       ON CONFLICT(campaign_id, contact_id) DO UPDATE SET
         status = CASE WHEN campaign_recipients.status IN ('sent', 'delivered', 'read') THEN campaign_recipients.status ELSE 'queued' END,
         error = NULL,
         phone = COALESCE(campaign_recipients.phone, excluded.phone),
         name = COALESCE(campaign_recipients.name, excluded.name)`
    );
    const insertMany = db.transaction((contacts: Contact[]) => {
      for (const contact of contacts) {
        insertRecipient.run(campaignId, contact.id, contact.phone, contact.name);
      }
    });
    insertMany(candidates);

    // Message tabs rotate by recipient row: 1st contact -> Message 1, 2nd -> Message 2, ... (stable on retry).
    const firstRecipientId =
      (db.prepare('SELECT MIN(id) AS m FROM campaign_recipients WHERE campaign_id = ?').get(campaignId) as { m: number | null }).m ?? 0;
    const variantIndexFor = (recipientId: number) => Math.max(0, recipientId - firstRecipientId);

    if (retryOnly) {
      // Keep the original start time and totals; just reopen the campaign.
      db.prepare(`UPDATE campaigns SET status = 'sending', completed_at = NULL WHERE id = ?`).run(campaignId);
    } else {
      const allTargetedCount = candidates.length + alreadyDone.size;
      db.prepare(`UPDATE campaigns SET status = 'sending', started_at = datetime('now'), total_targeted = ? WHERE id = ?`)
        .run(allTargetedCount, campaignId);
    }

    // Fetch active proxy accounts
    let validAccounts: string[] = [];
    if (config.dryRun) {
      validAccounts = [owner];
    } else {
      let candidateAccounts: string[] = [];
      if (accountId && accountId !== 'all') {
        candidateAccounts = accountId.split(',').map(s => s.trim()).filter(Boolean);
      } else {
        const accounts = db.prepare(`SELECT id FROM accounts WHERE is_active = 1`).all() as { id: string }[];
        candidateAccounts = accounts.map(a => a.id);
      }

      // Filter only accounts whose live in-memory session is ACTUALLY 'ready'
      validAccounts = candidateAccounts.filter(accId => {
        const s = getConnectionState(accId);
        return s.status === 'ready';
      });

      if (validAccounts.length === 0) {
        const s = getConnectionState(owner);
        if (s.status === 'ready') {
          validAccounts = [owner]; // fallback to master ONLY if it is actually ready
        } else {
          throw new Error(`None of the selected WhatsApp accounts are currently connected and ready. Please make sure your accounts show READY before starting a broadcast.`);
        }
      }
    }

    const userRow = db.prepare('SELECT role FROM users WHERE username = ?').get(owner) as { role?: string } | undefined;
    const isAdmin = userRow?.role === 'admin';

    const accountNameMap = new Map<string, string>();
    try {
      const accRows = db.prepare('SELECT id, account_name FROM accounts').all() as { id: string; account_name?: string }[];
      for (const row of accRows) {
        accountNameMap.set(row.id, row.account_name || row.id);
      }
    } catch {}

    // Natural numerical sorting for accounts: Account 1, Account 2, ..., Account 26
    const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    validAccounts.sort((a, b) => {
      const nameA = accountNameMap.get(a) || a;
      const nameB = accountNameMap.get(b) || b;
      return naturalCollator.compare(nameA, nameB);
    });

    // In-memory queue of recipient tasks for thread-safe claiming across rounds
    const recipientTasks = db.prepare(
      `SELECT cr.id, cr.contact_id, ct.phone, ct.name
       FROM campaign_recipients cr
       JOIN contacts ct ON ct.id = cr.contact_id
       WHERE cr.campaign_id = ? AND cr.status = 'queued'
       ORDER BY cr.id ASC`
    ).all(campaignId) as { id: number; contact_id: number; phone: string; name: string | null }[];

    const taskQueue = [...recipientTasks];

    const claimNextContact = (): { id: number; contact_id: number; phone: string; name: string | null } | null => {
      return taskQueue.shift() ?? null;
    };

    const returnContactToQueue = (task: { id: number; contact_id: number; phone: string; name: string | null }) => {
      taskQueue.unshift(task);
    };

    const effectiveMode: 'round_robin' | 'batch_sync' =
      schedulingMode || (campaign as any).scheduling_mode || 'round_robin';
    const effectiveBatchRest =
      batchRestSeconds !== undefined ? Number(batchRestSeconds) : Number((campaign as any).batch_rest_seconds || 60);

    let activePool = [...validAccounts];
    let roundNum = 1;

    // A single browser-automation timeout (common when many accounts fire at once)
    // must NOT permanently kick a healthy account out of the broadcast. Transient
    // errors only drop an account after several consecutive strikes; hard errors
    // (session closed, not ready, ...) still drop it immediately.
    const MAX_TRANSIENT_STRIKES = 3;
    const failStreak = new Map<string, number>();
    const isTransientAccountError = (m: string) => m.includes('timed out') || m.includes('Execution context');
    const isHardAccountError = (m: string) =>
      m.includes('not ready') || m.includes('went offline') || m.includes('Target closed') ||
      m.includes('Session closed') || m.includes('me is undefined');
    /** Records an account-level failure; returns true if the account should be dropped from this broadcast. */
    const registerAccountFailure = (accId: string, errorMsg: string): boolean => {
      const strikes = (failStreak.get(accId) ?? 0) + 1;
      failStreak.set(accId, strikes);
      const transient = isTransientAccountError(errorMsg) && !isHardAccountError(errorMsg);
      if (transient && strikes < MAX_TRANSIENT_STRIKES) {
        console.warn(`[Campaign ${campaignId}] Account ${accId} hit a transient error (strike ${strikes}/${MAX_TRANSIENT_STRIKES}): ${errorMsg.slice(0, 120)}. Keeping it in the broadcast and re-queuing the contact.`);
        return false;
      }
      console.warn(`[Campaign ${campaignId}] Account ${accId} dropped (${errorMsg.slice(0, 120)}).`);
      updateAccountStatus(db, accId, 'DISCONNECTED');
      return true;
    };

    if (effectiveMode === 'batch_sync') {
      // =========================================================================
      // BATCH SYNCHRONIZED DISPATCHER (All accounts send together, then rest)
      // =========================================================================
      const restSec = Math.max(5, Math.min(600, effectiveBatchRest));
      const restMs = restSec * 1000;
      const msgsPerAccountPerBatch = Math.max(1, Math.min(5, Number(rotationBatch || 1)));

      console.log(`[Campaign ${campaignId}] Starting Batch-Synchronized broadcast: ${activePool.length} accounts, ${taskQueue.length} contacts, rest: ${restSec}s, ${msgsPerAccountPerBatch} msg/acc/batch`);

      while (taskQueue.length > 0 && activePool.length > 0) {
        assertLicenseActive(db); // a license that expires mid-broadcast stops it (reason is saved on the unsent recipients)

        // Check if campaign was stopped or paused
        const currentCampaign = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status: string } | undefined;
        if (!currentCampaign || currentCampaign.status !== 'sending') {
          console.log(`[Campaign ${campaignId}] Campaign is no longer 'sending' (status: ${currentCampaign?.status}). Stopping batch broadcast.`);
          break;
        }

        // Verify account readiness in activePool before starting the batch round
        if (!config.dryRun) {
          const verifiedPool: string[] = [];
          for (const accId of activePool) {
            let s = getConnectionState(accId);
            if (s.status !== 'ready') {
              if (s.status === 'connecting' || s.status === 'authenticated') {
                for (let wait = 0; wait < 3; wait++) {
                  await sleep(1500);
                  s = getConnectionState(accId);
                  if (s.status === 'ready') break;
                }
              }
            }
            if (s.status === 'ready') {
              verifiedPool.push(accId);
            } else {
              console.warn(`[Campaign ${campaignId}] Account ${accId} went offline (status: ${s.status}). Dropping from batch.`);
              updateAccountStatus(db, accId, 'DISCONNECTED');
            }
          }
          activePool = verifiedPool;
        }

        if (activePool.length === 0 || taskQueue.length === 0) break;

        console.log(`[Campaign ${campaignId}] --- Starting Batch Round ${roundNum} (${activePool.length} accounts firing, ${taskQueue.length} contacts remaining) ---`);

        // Prepare assignments for this batch
        interface BatchTaskAssignment {
          accId: string;
          accDisplayName: string;
          task: { id: number; contact_id: number; phone: string; name: string | null };
        }

        const batchAssignments: BatchTaskAssignment[] = [];
        for (let turn = 0; turn < msgsPerAccountPerBatch; turn++) {
          for (const accId of activePool) {
            if (taskQueue.length === 0) break;
            const task = claimNextContact();
            if (!task) break;
            batchAssignments.push({
              accId,
              accDisplayName: accountNameMap.get(accId) || accId,
              task
            });
          }
          if (taskQueue.length === 0) break;
        }

        if (batchAssignments.length === 0) break;

        const droppedAccountsThisRound = new Set<string>();

        // Process single assignment with micro-stagger to avoid simultaneous proxy spikes
        const executeBatchSend = async (assignment: BatchTaskAssignment, staggerMs: number) => {
          if (staggerMs > 0 && !config.dryRun) {
            await sleep(staggerMs);
          }

          // Check if campaign was aborted while waiting for stagger
          const checkStatus = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status: string } | undefined;
          if (!checkStatus || checkStatus.status !== 'sending') {
            returnContactToQueue(assignment.task);
            return;
          }

          const { accId, accDisplayName, task } = assignment;

          try {
            if (!isAdmin && !config.dryRun && !config.license.enforce) {
              const balance = getCreditBalance(db, owner);
              const cost = getCostPerMsg(db, owner);
              if (balance < cost) {
                throw new Error('Insufficient credits. Please top up.');
              }
              if (!deductCredits(db, owner, cost)) {
                throw new Error('Failed to deduct credits.');
              }
            }

            const variableValues = template.personalize_name ? [task.name ?? ''] : fixedVariableValues;
            const result = await sendCampaignMessage(accId, task.phone, template, variableValues, variantIndexFor(task.id));

            db.prepare(
              `UPDATE campaign_recipients SET status = 'sent', wamid = ?, error = NULL, sent_at = datetime('now'), account_id = ?, account_name = ?, variant = ? WHERE id = ?`
            ).run(result.id, accId, accDisplayName, result.variant ?? null, task.id);
            summary.sent++;
            failStreak.delete(accId);
          } catch (err: any) {
            const errorMsg = err?.message || String(err);
            const isInvalidNumber = errorMsg.includes('not a registered WhatsApp number') || errorMsg.includes('is unreachable');
            const isAccountIssue = errorMsg.includes('not ready') || errorMsg.includes('went offline') || errorMsg.includes('Target closed') || errorMsg.includes('Session closed') || errorMsg.includes('Execution context') || errorMsg.includes('timed out') || errorMsg.includes('me is undefined');

            if (isInvalidNumber) {
              db.prepare(`UPDATE campaign_recipients SET status = 'failed', error = ?, account_id = ?, account_name = ? WHERE id = ?`).run(errorMsg, accId, accDisplayName, task.id);
              summary.failed++;
            } else if (isAccountIssue) {
              returnContactToQueue(task);
              if (registerAccountFailure(accId, errorMsg)) {
                droppedAccountsThisRound.add(accId);
              }
            } else {
              if (errorMsg.includes('credits')) {
                returnContactToQueue(task);
                console.warn(`[Campaign ${campaignId}] Insufficient credits. Halting account.`);
                droppedAccountsThisRound.add(accId);
              } else {
                db.prepare(`UPDATE campaign_recipients SET status = 'failed', error = ?, account_id = ?, account_name = ? WHERE id = ?`).run(errorMsg, accId, accDisplayName, task.id);
                summary.failed++;
              }
            }
          }
        };

        // Parallel execution with 350ms micro-stagger between account calls
        await Promise.allSettled(
          batchAssignments.map((asgn, index) => executeBatchSend(asgn, index * 350))
        );

        // Update activePool by removing accounts that dropped in this batch
        if (droppedAccountsThisRound.size > 0) {
          activePool = activePool.filter(accId => !droppedAccountsThisRound.has(accId));
          console.warn(`[Campaign ${campaignId}] Dropped ${droppedAccountsThisRound.size} accounts from batch. Remaining accounts in pool: ${activePool.length}`);
        }

        roundNum++;

        // Rest period: All surviving accounts rest together before the next batch
        if (taskQueue.length > 0 && activePool.length > 0) {
          console.log(`[Campaign ${campaignId}] Batch round finished. All ${activePool.length} accounts resting together for ${restSec}s...`);
          if (!config.dryRun) {
            const endRest = Date.now() + restMs;
            while (Date.now() < endRest) {
              await sleep(1000);
              const check = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status: string } | undefined;
              if (!check || check.status !== 'sending') {
                console.log(`[Campaign ${campaignId}] Campaign stopped during batch rest period.`);
                break;
              }
            }
          }
        }
      }
    } else {
      // =========================================================================
      // ROUND-ROBIN DISPATCHER (Sequential 1-by-1 or 2-by-2 rotation)
      // =========================================================================
      const msgsPerTurn = Math.max(1, Math.min(10, Number(rotationBatch || 1)));

      console.log(`[Campaign ${campaignId}] Starting round-robin broadcast: ${activePool.length} accounts, ${taskQueue.length} contacts, rotation: ${msgsPerTurn} msg/account per turn`);

      while (taskQueue.length > 0 && activePool.length > 0) {
        assertLicenseActive(db); // a license that expires mid-broadcast stops it (reason is saved on the unsent recipients)

        // Check if campaign was stopped or paused
        const currentCampaign = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status: string } | undefined;
        if (!currentCampaign || currentCampaign.status !== 'sending') {
          console.log(`[Campaign ${campaignId}] Campaign is no longer 'sending' (status: ${currentCampaign?.status}). Stopping rotation.`);
          break;
        }

        console.log(`[Campaign ${campaignId}] --- Starting Round ${roundNum} (${activePool.length} active accounts, ${taskQueue.length} contacts remaining) ---`);

        const nextRoundPool: string[] = [];

        for (const accId of activePool) {
          // Check if stopped between account turns
          const checkStatus = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status: string } | undefined;
          if (!checkStatus || checkStatus.status !== 'sending') break;

          if (taskQueue.length === 0) break;

          const accDisplayName = accountNameMap.get(accId) || accId;

          // Verify account is still ready in memory/session
          if (!config.dryRun) {
            let s = getConnectionState(accId);
            if (s.status !== 'ready') {
              if (s.status === 'connecting' || s.status === 'authenticated') {
                for (let wait = 0; wait < 3; wait++) {
                  await sleep(2000);
                  s = getConnectionState(accId);
                  if (s.status === 'ready') break;
                }
              }
            }
            if (s.status !== 'ready') {
              console.warn(`[Campaign ${campaignId}] Account ${accId} went offline (status: ${s.status}). Dropping from rotation.`);
              updateAccountStatus(db, accId, 'DISCONNECTED');
              continue; // Dropped from nextRoundPool
            }
          }

          // Healthy account: send up to msgsPerTurn (1 or 2 messages)
          let accountDropped = false;
          for (let turn = 0; turn < msgsPerTurn; turn++) {
            if (taskQueue.length === 0) break;

            const task = claimNextContact();
            if (!task) break;

            try {
              // Verify credit balance
              if (!isAdmin && !config.dryRun && !config.license.enforce) {
                const balance = getCreditBalance(db, owner);
                const cost = getCostPerMsg(db, owner);
                if (balance < cost) {
                  throw new Error('Insufficient credits. Please top up.');
                }
                if (!deductCredits(db, owner, cost)) {
                  throw new Error('Failed to deduct credits.');
                }
              }

              const variableValues = template.personalize_name ? [task.name ?? ''] : fixedVariableValues;
              const result = await sendCampaignMessage(accId, task.phone, template, variableValues, variantIndexFor(task.id));

              db.prepare(
                `UPDATE campaign_recipients SET status = 'sent', wamid = ?, error = NULL, sent_at = datetime('now'), account_id = ?, account_name = ?, variant = ? WHERE id = ?`
              ).run(result.id, accId, accDisplayName, result.variant ?? null, task.id);
              summary.sent++;
              failStreak.delete(accId);
            } catch (err: any) {
              const errorMsg = err?.message || String(err);
              const isInvalidNumber = errorMsg.includes('not a registered WhatsApp number') || errorMsg.includes('is unreachable');
              const isAccountIssue = errorMsg.includes('not ready') || errorMsg.includes('went offline') || errorMsg.includes('Target closed') || errorMsg.includes('Session closed') || errorMsg.includes('Execution context') || errorMsg.includes('timed out') || errorMsg.includes('me is undefined');

              if (isInvalidNumber) {
                // Unregistered number: fail contact permanently, account is good
                db.prepare(`UPDATE campaign_recipients SET status = 'failed', error = ?, account_id = ?, account_name = ? WHERE id = ?`).run(errorMsg, accId, accDisplayName, task.id);
                summary.failed++;
              } else if (isAccountIssue) {
                // Return the contact to the queue; only drop the account if the error is hard or keeps repeating
                returnContactToQueue(task);
                if (registerAccountFailure(accId, errorMsg)) {
                  accountDropped = true;
                }
                break; // End this account's turn (it stays in the rotation unless dropped)
              } else {
                if (errorMsg.includes('credits')) {
                  returnContactToQueue(task);
                  console.warn(`[Campaign ${campaignId}] Insufficient credits. Halting campaign.`);
                  accountDropped = true;
                  break;
                }
                db.prepare(`UPDATE campaign_recipients SET status = 'failed', error = ?, account_id = ?, account_name = ? WHERE id = ?`).run(errorMsg, accId, accDisplayName, task.id);
                summary.failed++;
              }
            }

            // Delay between message sends in the round-robin sequence
            if (!config.dryRun && taskQueue.length > 0) {
              let sleepTimeMs = 15000;
              if (delayMode === 'old_acc') {
                sleepTimeMs = Math.floor(120000 + Math.random() * 180000); // 2 to 5 minutes
              } else if (delayMode === 'moderate') {
                sleepTimeMs = Math.floor(12000 + Math.random() * 18000);   // 12 to 30 seconds
              } else if (delayMode === 'custom') {
                sleepTimeMs = Math.max(1000, customDelaySec * 1000);
              } else {
                // 'auto' mode: 10 to 18 seconds
                sleepTimeMs = Math.floor(10000 + Math.random() * 8000);
              }
              await sleep(sleepTimeMs);
            }
          }

          if (!accountDropped) {
            nextRoundPool.push(accId);
          }
        }

        activePool = nextRoundPool;
        roundNum++;
      }
    }

    // Handle any stray contacts left in 'queued' (e.g. if ALL accounts went offline or stopped)
    const remaining = db.prepare(
      `SELECT count(*) as count FROM campaign_recipients WHERE campaign_id = ? AND status = 'queued'`
    ).get(campaignId) as { count: number };

    if (remaining.count > 0) {
      db.prepare(
        `UPDATE campaign_recipients SET status = 'failed', error = 'All blasting accounts went offline before this message could be sent.'
         WHERE campaign_id = ? AND status = 'queued'`
      ).run(campaignId);
      summary.failed += remaining.count;
    }

    const currentCampaignStatus = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaignId) as { status: string } | undefined;
    if (currentCampaignStatus && currentCampaignStatus.status === 'sending') {
      const finalStatus = summary.failed > 0 && summary.sent === 0 ? 'failed' : 'completed';
      db.prepare(`UPDATE campaigns SET status = ?, completed_at = datetime('now') WHERE id = ?`).run(finalStatus, campaignId);
    }
  } catch (err: any) {
    console.error('Fatal error in sendCampaign:', err);
    const reason = err?.message || String(err);
    // Record the reason on every unsent recipient so it is visible in the dashboard logs/CSV
    try {
      const info = db
        .prepare(`UPDATE campaign_recipients SET status = 'failed', error = ? WHERE campaign_id = ? AND status = 'queued'`)
        .run(reason, campaignId);
      summary.failed += info.changes;
    } catch {}
    db.prepare(`UPDATE campaigns SET status = 'failed', completed_at = datetime('now') WHERE id = ?`).run(campaignId);
  }

  return summary;
}

export function recordDeliveryStatus(
  db: Database.Database,
  wamid: string,
  status: 'sent' | 'delivered' | 'read' | 'failed'
): boolean {
  const column = status === 'delivered' ? 'delivered_at' : status === 'read' ? 'read_at' : null;
  const sql = column
    ? `UPDATE campaign_recipients SET status = ?, ${column} = datetime('now') WHERE wamid = ?`
    : `UPDATE campaign_recipients SET status = ? WHERE wamid = ?`;
  const info = db.prepare(sql).run(status, wamid);
  return info.changes > 0;
}

export function stopCampaign(db: Database.Database, owner: string, id: number, isAdmin: boolean = false): boolean {
  const sql = isAdmin
    ? `UPDATE campaigns SET status = 'failed', completed_at = datetime('now') WHERE id = ? AND status = 'sending'`
    : `UPDATE campaigns SET status = 'failed', completed_at = datetime('now') WHERE id = ? AND owner = ? AND status = 'sending'`;
  const info = isAdmin ? db.prepare(sql).run(id) : db.prepare(sql).run(id, owner);
  return info.changes > 0;
}
