import { Router } from 'express';
import { getDb } from '../db';
import {
  createCampaign,
  createQuickCampaign,
  getCampaignById,
  sendCampaign,
  sendNow,
  listCampaignsWithStats,
  getCampaignRecipients,
  stopCampaign,
  retryFailedRecipients,
  BroadcastBusyError,
  type MessageVariantInput,
} from '../services/campaigns';
import { requireAuth } from '../auth';

export const campaignsRouter = Router();
campaignsRouter.use(requireAuth);

function isUserAdmin(req: any): boolean {
  if (req.session?.role === 'admin') return true;
  if (!req.session?.username) return false;
  const user = getDb().prepare('SELECT role FROM users WHERE username = ?').get(req.session.username) as { role?: string } | undefined;
  if (user?.role === 'admin') {
    req.session.role = 'admin';
    return true;
  }
  return false;
}

campaignsRouter.get('/campaigns', (req, res) => {
  res.json(listCampaignsWithStats(getDb(), req.session.username!));
});

campaignsRouter.get('/campaigns/:id', (req, res) => {
  const campaign = getCampaignById(getDb(), req.session.username!, Number(req.params.id), isUserAdmin(req));
  if (!campaign) return res.sendStatus(404);
  res.json(campaign);
});

campaignsRouter.get('/campaigns/:id/recipients', (req, res) => {
  res.json(getCampaignRecipients(getDb(), req.session.username!, Number(req.params.id), isUserAdmin(req)));
});

campaignsRouter.get('/campaigns/:id/export.csv', (req, res) => {
  const db = getDb();
  const isAdmin = isUserAdmin(req);
  const campaignId = Number(req.params.id);
  const campaign = getCampaignById(db, req.session.username!, campaignId, isAdmin);
  if (!campaign) {
    return res.status(404).send('Campaign not found');
  }

  const recipients = getCampaignRecipients(db, req.session.username!, campaignId, isAdmin);

  function toMalaysiaTime(dateStr: string | null | undefined): string {
    if (!dateStr) return '';
    let str = String(dateStr).trim();
    let iso = str.includes('T') ? (str.endsWith('Z') || str.includes('+') ? str : str + 'Z') : str.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return dateStr;
    return new Intl.DateTimeFormat('en-MY', {
      timeZone: 'Asia/Kuala_Lumpur',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).format(d);
  }

  const escapeCSV = (str: any) => {
    if (str === null || str === undefined) return '""';
    return '"' + String(str).replace(/"/g, '""') + '"';
  };

  // "Message #" only when the broadcast had several message tabs with their own images
  const hasVariants = recipients.some((r) => r.variant != null);
  let csv = 'Phone,Name,WhatsApp Account,' + (hasVariants ? 'Message #,' : '') + 'Status,Reason/Error,Sent At,Delivered At,Read At\r\n';
  for (const r of recipients) {
    const errorMsg = r.error || (r.status !== 'failed' ? 'Success' : 'Unknown');
    csv += [
      escapeCSV(r.phone),
      escapeCSV(r.name || ''),
      escapeCSV(r.account_name || r.account_id || ''),
      ...(hasVariants ? [escapeCSV(r.variant != null ? `Message ${r.variant}` : '')] : []),
      escapeCSV(r.status ? r.status.toUpperCase() : ''),
      escapeCSV(errorMsg),
      escapeCSV(toMalaysiaTime(r.sent_at)),
      escapeCSV(toMalaysiaTime(r.delivered_at)),
      escapeCSV(toMalaysiaTime(r.read_at))
    ].join(',') + '\r\n';
  }

  const safeName = (campaign.name || `campaign_${campaign.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}_report.csv"`);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  return res.send(csv);
});

campaignsRouter.post('/campaigns/:id/stop', (req, res) => {
  const stopped = stopCampaign(getDb(), req.session.username!, Number(req.params.id), isUserAdmin(req));
  if (stopped) {
    res.json({ stopped: true });
  } else {
    res.status(400).json({ error: 'Campaign is not currently sending or does not exist.' });
  }
});

campaignsRouter.post('/campaigns', (req, res) => {
  const { name, templateId, variableValues } = req.body ?? {};
  if (!name || !templateId) {
    return res.status(400).json({ error: 'name and templateId are required' });
  }
  try {
    const campaign = createCampaign(getDb(), req.session.username!, name, templateId, variableValues ?? []);
    res.status(201).json(campaign);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// Simplified creation for the dashboard: just a name + message, no separate
// template step. Use {{name}} in the message to auto-personalize per contact.
campaignsRouter.post('/campaigns/quick', (req, res) => {
  const { name, message } = req.body ?? {};
  if (!name || !message) {
    return res.status(400).json({ error: 'name and message are required' });
  }
  try {
    const campaign = createQuickCampaign(getDb(), req.session.username!, name, message);
    res.status(201).json(campaign);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

import multer from 'multer';
import path from 'path';
import fs from 'fs';

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(process.cwd(), 'data', 'media');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const originalExt = path.extname(file.originalname);
    const mimeExt = file.mimetype.includes('png') ? '.png' : file.mimetype.includes('webp') ? '.webp' : '.jpg';
    const ext = originalExt || mimeExt;
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit
});

// One-click flow from the Home page: type a message, send to everyone
// opted-in right now, no separate draft/review step.
// Up to 5 message tabs, each with its own optional image (media_0..media_4), plus the shared image ("media").
const MAX_VARIANTS = 5;
const sendNowUpload = upload.fields([
  { name: 'media', maxCount: 1 },
  ...Array.from({ length: MAX_VARIANTS }, (_, i) => ({ name: `media_${i}`, maxCount: 1 })),
]);

/**
 * Parses the optional `variants` field: JSON [{text}] in tab order, where tab k's image arrives as file media_k.
 * Returns undefined when no tab has its own image, so the classic single-image path is used unchanged.
 */
function parseVariants(raw: unknown, files: Record<string, Express.Multer.File[]>): MessageVariantInput[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let list: unknown;
  try {
    list = JSON.parse(String(raw));
  } catch {
    throw new Error('variants must be valid JSON');
  }
  if (!Array.isArray(list) || list.length === 0) return undefined;
  if (list.length > MAX_VARIANTS) throw new Error(`At most ${MAX_VARIANTS} message variations are allowed`);
  const variants = list.map((item, i) => {
    const text = typeof (item as any)?.text === 'string' ? (item as any).text : '';
    const file = files[`media_${i}`]?.[0];
    if (!text.trim() && !file) throw new Error(`Message ${i + 1} is empty: add text or an image`);
    return { text, mediaPath: file?.path, mediaMimeType: file?.mimetype };
  });
  if (!variants.some((v) => v.mediaPath)) return undefined;
  // A message without its own image/video uses Message 1's (if Message 1 has one).
  const first = variants[0];
  if (first.mediaPath) {
    for (const v of variants) {
      if (!v.mediaPath) {
        v.mediaPath = first.mediaPath;
        v.mediaMimeType = first.mediaMimeType;
      }
    }
  }
  return variants;
}

campaignsRouter.post('/campaigns/send-now', sendNowUpload, async (req, res) => {
  const { message, delayMode, customDelay, accountId, accountIds, rotationBatch, schedulingMode, batchRestSeconds } = req.body ?? {};
  const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  let variants: MessageVariantInput[] | undefined;
  try {
    variants = parseVariants(req.body?.variants, files);
  } catch (err) {
    return res.status(400).json({ error: (err as Error).message });
  }
  if (!message && !variants) {
    return res.status(400).json({ error: 'message is required' });
  }

  const mediaPath = files.media?.[0]?.path;
  const mimeType = files.media?.[0]?.mimetype;

  try {
    const delayNum = customDelay ? Number(customDelay) : undefined;
    const targetAccounts = accountIds || accountId;
    const rotationNum = rotationBatch ? Number(rotationBatch) : 1;
    const mode = (schedulingMode === 'batch_sync') ? 'batch_sync' : 'round_robin';
    const restSec = batchRestSeconds ? Number(batchRestSeconds) : 60;
    const campaign = await sendNow(
      getDb(),
      req.session.username!,
      message,
      delayMode,
      delayNum,
      mediaPath,
      mimeType,
      targetAccounts,
      rotationNum,
      mode,
      restSec,
      variants
    );
    res.json({ started: true, campaign, ...campaign });
  } catch (err) {
    res.status(err instanceof BroadcastBusyError ? 409 : 400).json({ error: (err as Error).message });
  }
});

// Re-send only the contacts a finished broadcast never got to (e.g. all accounts went offline). Nobody who
// already received the message, and no invalid number, is sent to again.
campaignsRouter.post('/campaigns/:id/retry-failed', async (req, res) => {
  const { delayMode, customDelay, accountId, accountIds, rotationBatch, schedulingMode, batchRestSeconds } = req.body ?? {};
  try {
    const result = await retryFailedRecipients(
      getDb(),
      req.session.username!,
      Number(req.params.id),
      delayMode,
      customDelay ? Number(customDelay) : undefined,
      accountIds || accountId,
      rotationBatch ? Number(rotationBatch) : undefined,
      schedulingMode === 'batch_sync' ? 'batch_sync' : schedulingMode === 'round_robin' ? 'round_robin' : undefined,
      batchRestSeconds ? Number(batchRestSeconds) : undefined
    );
    res.json({ started: true, ...result });
  } catch (err) {
    res.status(err instanceof BroadcastBusyError ? 409 : 400).json({ error: (err as Error).message });
  }
});

campaignsRouter.post('/campaigns/:id/send', async (req, res) => {
  try {
    const summary = await sendCampaign(getDb(), req.session.username!, Number(req.params.id));
    res.json(summary);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});
