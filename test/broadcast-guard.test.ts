import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db';
import { importContactsFromCsv } from '../src/services/contacts';
import {
  BroadcastBusyError,
  countRetryable,
  listCampaignsWithStats,
  retryFailedRecipients,
  sendNow,
  createQuickCampaign,
  sendCampaign,
} from '../src/services/campaigns';

const OWNER = 'shop';

describe('one broadcast at a time', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = openDb(':memory:');
    importContactsFromCsv(db, OWNER, 'phone,name\n+15551111111,Alice\n+15552222222,Bob');
  });

  it('refuses a second broadcast while the first is still running, and leaves no stray campaign row', async () => {
    const first = sendNow(db, OWNER, 'hello'); // dry run: awaits sendCampaign; it is "running" until it resolves
    await expect(sendNow(db, OWNER, 'hello again')).rejects.toBeInstanceOf(BroadcastBusyError);
    await first;
    expect((db.prepare('SELECT COUNT(*) AS n FROM campaigns').get() as { n: number }).n).toBe(1);
  });

  it('allows the next broadcast once the first has finished', async () => {
    await sendNow(db, OWNER, 'one');
    await expect(sendNow(db, OWNER, 'two')).resolves.toBeDefined();
  });

  it('a campaign row stuck as "sending" after a crash does not block new broadcasts', async () => {
    const stuck = createQuickCampaign(db, OWNER, 'stuck', 'x');
    db.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ?`).run(stuck.id);
    await expect(sendNow(db, OWNER, 'fresh')).resolves.toBeDefined();
  });
});

describe('retry unsent recipients', () => {
  let db: Database.Database;
  let campaignId: number;
  const WENT_OFFLINE = 'All blasting accounts went offline before this message could be sent.';

  beforeEach(async () => {
    db = openDb(':memory:');
    importContactsFromCsv(db, OWNER, 'phone,name\n+15551111111,Alice\n+15552222222,Bob\n+15553333333,Carl\n+15554444444,Dina');
    const c = await sendNow(db, OWNER, 'hello');
    campaignId = c.id;
    // Simulate the real incident: Alice got it, Bob's number is invalid, Carl + Dina were never tried.
    const set = db.prepare(`UPDATE campaign_recipients SET status = ?, error = ? WHERE campaign_id = ? AND phone = ?`);
    set.run('sent', null, campaignId, '+15551111111');
    set.run('failed', '+15552222222 is not a registered WhatsApp number', campaignId, '+15552222222');
    set.run('failed', WENT_OFFLINE, campaignId, '+15553333333');
    set.run('failed', WENT_OFFLINE, campaignId, '+15554444444');
  });

  it('counts only never-attempted recipients (not invalid numbers, not delivered)', () => {
    expect(countRetryable(db, OWNER, campaignId)).toBe(2);
    expect(listCampaignsWithStats(db, OWNER)[0].retryable).toBe(2);
  });

  it('re-sends only those, leaving delivered and invalid recipients untouched', async () => {
    const r = await retryFailedRecipients(db, OWNER, campaignId);
    expect(r.retrying).toBe(2);

    const rows = db.prepare('SELECT phone, status, error FROM campaign_recipients WHERE campaign_id = ?').all(campaignId) as any[];
    const by = (p: string) => rows.find((x) => x.phone === p);
    expect(by('+15551111111').status).toBe('sent');
    expect(by('+15552222222').status).toBe('failed'); // invalid number is NOT retried
    expect(by('+15552222222').error).toMatch(/not a registered/);
    expect(by('+15553333333').status).toBe('sent');
    expect(by('+15554444444').status).toBe('sent');
    expect(countRetryable(db, OWNER, campaignId)).toBe(0);
  });

  it('keeps the original total and start time, and refuses when there is nothing to retry', async () => {
    const before = db.prepare('SELECT total_targeted, started_at FROM campaigns WHERE id = ?').get(campaignId) as any;
    await retryFailedRecipients(db, OWNER, campaignId);
    const after = db.prepare('SELECT total_targeted, started_at, status FROM campaigns WHERE id = ?').get(campaignId) as any;
    expect(after.total_targeted).toBe(before.total_targeted);
    expect(after.started_at).toBe(before.started_at);
    expect(after.status).toBe('completed');
    await expect(retryFailedRecipients(db, OWNER, campaignId)).rejects.toThrow(/Nothing to retry/);
  });

  it('does not re-send to someone who opted out in the meantime', async () => {
    db.prepare(`UPDATE contacts SET opt_in_status = 'opted_out' WHERE phone = '+15553333333'`).run();
    await retryFailedRecipients(db, OWNER, campaignId);
    const carl = db.prepare(`SELECT status FROM campaign_recipients WHERE campaign_id = ? AND phone = '+15553333333'`).get(campaignId) as any;
    expect(carl.status).toBe('failed');
  });

  it('refuses a retry while that broadcast is still sending, and for another owner', async () => {
    db.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ?`).run(campaignId);
    await expect(retryFailedRecipients(db, OWNER, campaignId)).rejects.toThrow(/still sending/);
    db.prepare(`UPDATE campaigns SET status = 'completed' WHERE id = ?`).run(campaignId);
    await expect(retryFailedRecipients(db, 'someone-else', campaignId)).rejects.toThrow(/not found/);
    expect(typeof sendCampaign).toBe('function');
  });
});
