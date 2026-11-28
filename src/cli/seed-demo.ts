/**
 * Loads realistic FAKE data into a demo copy so the dashboard looks alive for sales demos.
 * Refuses to run unless DEMO_MODE=true and DRY_RUN=true in this folder's .env, so it can never touch a real deployment.
 *
 *   node dist/cli/seed-demo.js --owner demo [--reset]
 *
 * Every phone number, name, proxy host and message here is invented (.example domains, 555 numbers).
 */
import bcrypt from 'bcryptjs';
import { config } from '../config';
import { openDb } from '../db';

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : 'true';
}

if (!config.demoMode || !config.dryRun) {
  console.error('Refusing to run: this only works on a demo copy (DEMO_MODE=true and DRY_RUN=true in .env).');
  process.exit(1);
}

const owner = flag('owner') ?? 'demo';
const db = openDb();

const existing = (db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE owner = ?').get(owner) as { n: number }).n;
if (existing > 0 && !flag('reset')) {
  console.error(`Demo data already exists for "${owner}" (${existing} contacts). Use --reset to wipe and re-create it.`);
  process.exit(1);
}

// Deterministic pseudo-random so the demo looks the same every time it is rebuilt.
let seed = 20260128;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)];

const FIRST = ['Aisyah', 'Daniel', 'Mei Ling', 'Farid', 'Priya', 'Kevin', 'Nur Aina', 'Jason', 'Siti', 'Arjun', 'Wei Jie', 'Hannah',
  'Hafiz', 'Sarah', 'Ravi', 'Chloe', 'Imran', 'Jia Hui', 'Amir', 'Nadia', 'Marcus', 'Shu Fen', 'Zul', 'Lavanya', 'Ethan', 'Balqis'];
const LAST = ['Tan', 'Lim', 'Rahman', 'Kumar', 'Wong', 'Ismail', 'Lee', 'Nair', 'Abdullah', 'Chan', 'Hassan', 'Ong', 'Raj', 'Yusof'];

db.transaction(() => {
  if (flag('reset')) {
    db.exec(`DELETE FROM campaign_recipients; DELETE FROM campaigns; DELETE FROM templates; DELETE FROM contacts; DELETE FROM accounts;`);
  }

  // --- WhatsApp accounts: 16 of 20 licensed slots, each with its own (fake) proxy ---
  const statuses = ['READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'READY', 'CONNECTING', 'QR_READY', 'DISCONNECTED'];
  const insAcc = db.prepare(`INSERT INTO accounts (id, account_name, proxy_url, status, is_active, last_active) VALUES (?, ?, ?, ?, 1, datetime('now', ?))`);
  statuses.forEach((st, i) => {
    const n = String(i + 1).padStart(2, '0');
    insAcc.run(`wa-${n}`, `Sales Line ${n}`, `http://demo_user:demo_pass@my-res-${n}.proxy.example:${8000 + i}`, st, `-${i * 7} minutes`);
  });

  // --- Contacts ---
  const insContact = db.prepare(
    `INSERT INTO contacts (owner, phone, name, opt_in_status, opt_in_source, opt_in_at) VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
  );
  const contactIds: number[] = [];
  for (let i = 0; i < 84; i++) {
    const status = i < 74 ? 'opted_in' : i < 80 ? 'pending' : 'opted_out';
    const phone = `+601255${String(5000 + i * 7).padStart(5, '0').slice(-5)}`;
    const r = insContact.run(owner, phone, `${pick(FIRST)} ${pick(LAST)}`, status, pick(['csv_import', 'in_store', 'website_form']), `-${Math.floor(rnd() * 90)} days`);
    if (status === 'opted_in') contactIds.push(Number(r.lastInsertRowid));
  }

  // --- Message templates ---
  const insTpl = db.prepare(`INSERT INTO templates (owner, name, body_text, variable_count, personalize_name) VALUES (?, ?, ?, 1, 1)`);
  const tpl = [
    ['Weekend Sale', 'Hi {{1}}, enjoy 20% off everything this weekend at our store! Show this message at checkout. Reply STOP to opt out.'],
    ['New Arrivals', 'Hi {{1}}, our new collection just landed. Come take a look before it sells out! Reply STOP to opt out.'],
    ['Loyalty Reminder', 'Hi {{1}}, you have reward points waiting. Visit us this week to use them. Reply STOP to opt out.'],
  ].map(([name, body]) => Number(insTpl.run(owner, name, body).lastInsertRowid));

  // --- Past broadcasts (history) ---
  const readyAccounts = statuses.map((s, i) => ({ s, i })).filter((x) => x.s === 'READY').map((x) => ({ id: `wa-${String(x.i + 1).padStart(2, '0')}`, name: `Sales Line ${String(x.i + 1).padStart(2, '0')}` }));
  const insCamp = db.prepare(
    `INSERT INTO campaigns (owner, name, template_id, status, total_targeted, scheduling_mode, batch_rest_seconds, created_at, started_at, completed_at)
     VALUES (?, ?, ?, 'completed', ?, 'batch_sync', 60, datetime('now', ?), datetime('now', ?), datetime('now', ?))`,
  );
  const insRec = db.prepare(
    `INSERT INTO campaign_recipients (campaign_id, contact_id, status, error, sent_at, delivered_at, read_at, account_id, account_name, phone, name)
     SELECT ?, id, ?, ?, datetime('now', ?), ?, ?, ?, ?, phone, name FROM contacts WHERE id = ?`,
  );
  const campaigns: Array<[string, number, number, number]> = [
    ['Weekend Sale - Week 1', tpl[0], 74, 6],
    ['New Arrivals - March drop', tpl[1], 74, 5],
    ['Loyalty Reminder', tpl[2], 74, 3],
    ['Weekend Sale - Week 2', tpl[0], 74, 2],
    ['New Arrivals - VIP preview', tpl[1], 52, 1],
  ];
  for (const [name, tplId, count, daysAgo] of campaigns) {
    const when = `-${daysAgo} days`;
    const c = insCamp.run(owner, name, tplId, count, when, when, when);
    const cid = Number(c.lastInsertRowid);
    contactIds.slice(0, count).forEach((contactId, k) => {
      const acc = readyAccounts[k % readyAccounts.length];
      const roll = rnd();
      const failed = roll < 0.03;
      const status = failed ? 'failed' : roll < 0.12 ? 'sent' : roll < 0.55 ? 'delivered' : 'read';
      const mins = `-${daysAgo * 1440 - k} minutes`;
      insRec.run(
        cid, status, failed ? 'Number is not registered on WhatsApp' : null, mins,
        status === 'delivered' || status === 'read' ? `${new Date().toISOString().slice(0, 19).replace('T', ' ')}` : null,
        status === 'read' ? `${new Date().toISOString().slice(0, 19).replace('T', ' ')}` : null,
        acc.id, acc.name, contactId,
      );
    });
  }

  // --- A couple of extra dashboard users so the Admin Panel has something to show ---
  const insUser = db.prepare(`INSERT OR IGNORE INTO users (username, password_hash, role) VALUES (?, ?, 'customer')`);
  const hash = bcrypt.hashSync('demo-customer', 10);
  insUser.run('glow-beauty', hash);
  insUser.run('acme-trading', hash);
})();

const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
console.log(`Demo data loaded: ${count('accounts')} accounts, ${count('contacts')} contacts, ${count('templates')} templates, ${count('campaigns')} campaigns, ${count('campaign_recipients')} recipient rows.`);
