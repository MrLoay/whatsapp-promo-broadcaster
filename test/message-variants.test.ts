import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { openDb, setDbForTests } from '../src/db';
import { createApp } from '../src/server';
import * as webjs from '../src/whatsapp/webjs-client';
import { sendCampaignMessage } from '../src/whatsapp/dispatch';
import { getTemplateVariants, type MessageTemplate } from '../src/services/templates';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // tiny fake PNG header

describe('message tabs with their own image (send-now)', () => {
  let db: Database.Database;
  let agent: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    db = openDb(':memory:');
    setDbForTests(db);
    agent = request.agent(createApp());
    await agent.post('/auth/login').send({ username: 'testuser', password: 'testpass123' });
    db.prepare(`INSERT INTO contacts (owner, phone, name, opt_in_status) VALUES ('testuser', '+15551111111', 'Alice', 'opted_in')`).run();
  });

  it('stores each tab with its own image; tabs without an image keep none (they fall back to the shared one)', async () => {
    const res = await agent
      .post('/campaigns/send-now')
      .field('variants', JSON.stringify([{ text: 'Sale A' }, { text: 'Hi {{name}}, sale B' }, { text: '' }]))
      .attach('media_1', PNG, { filename: 'b.png', contentType: 'image/png' })
      .attach('media_2', PNG, { filename: 'c.png', contentType: 'image/png' });
    expect(res.status).toBe(200);

    const tpl = db.prepare('SELECT * FROM templates ORDER BY id DESC LIMIT 1').get() as MessageTemplate;
    const v = getTemplateVariants(tpl);
    expect(v).toHaveLength(3);
    expect(v[0].media_path).toBeNull();
    expect(v[0].body).toMatch(/^\{Hello\|Hi\|Hey\|Greetings\} \{\{1\}\},\n\nSale A$/); // greeting added per tab
    expect(v[1].body).toBe('Hi {{1}}, sale B'); // has its own name placeholder: no greeting added
    expect(v[1].media_path).toMatch(/\.png$/);
    expect(v[1].media_mime_type).toBe('image/png');
    expect(v[2].media_path).toMatch(/\.png$/); // image-only tab is allowed
    expect(tpl.personalize_name).toBe(1);

    const sent = db.prepare(`SELECT status FROM campaign_recipients`).all() as any[];
    expect(sent.map((r) => r.status)).toEqual(['sent']);
  });

  it('a tab without its own image uses Message 1\'s image; its own image always wins', async () => {
    const res = await agent
      .post('/campaigns/send-now')
      .field('variants', JSON.stringify([{ text: 'One' }, { text: 'Two' }, { text: 'Three' }]))
      .attach('media_0', PNG, { filename: 'a.png', contentType: 'image/png' })
      .attach('media_2', PNG, { filename: 'c.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    const v = getTemplateVariants(db.prepare('SELECT * FROM templates ORDER BY id DESC LIMIT 1').get() as MessageTemplate);
    expect(v[1].media_path).toBe(v[0].media_path); // falls back to Message 1
    expect(v[1].media_mime_type).toBe('image/png');
    expect(v[2].media_path).not.toBe(v[0].media_path); // keeps its own
  });

  it('rotates the messages across contacts (1, 2, 3, 1...) and records which one each contact got', async () => {
    for (let i = 2; i <= 4; i++) {
      db.prepare(`INSERT INTO contacts (owner, phone, name, opt_in_status) VALUES ('testuser', ?, ?, 'opted_in')`).run(`+1555111111${i}`, `C${i}`);
    }
    const res = await agent
      .post('/campaigns/send-now')
      .field('variants', JSON.stringify([{ text: 'One' }, { text: 'Two' }, { text: 'Three' }]))
      .attach('media_0', PNG, { filename: 'a.png', contentType: 'image/png' })
      .attach('media_1', PNG, { filename: 'b.png', contentType: 'image/png' })
      .attach('media_2', PNG, { filename: 'c.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    const rows = db.prepare(`SELECT variant FROM campaign_recipients ORDER BY id`).all() as any[];
    expect(rows.map((r) => r.variant)).toEqual([1, 2, 3, 1]);

    const campaignId = (db.prepare('SELECT id FROM campaigns ORDER BY id DESC LIMIT 1').get() as any).id;
    const csv = await agent.get(`/campaigns/${campaignId}/export.csv`);
    expect(csv.text).toContain('Message #');
    expect(csv.text).toContain('"Message 3"');
  });

  it('rejects a tab with neither text nor image, and more than 5 tabs', async () => {
    const empty = await agent
      .post('/campaigns/send-now')
      .field('variants', JSON.stringify([{ text: 'ok' }, { text: '  ' }]))
      .attach('media_0', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toMatch(/Message 2 is empty/);

    const tooMany = await agent
      .post('/campaigns/send-now')
      .field('variants', JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ text: `m${i}` }))))
      .attach('media_0', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(tooMany.status).toBe(400);
  });

  it('without any per-tab image the classic single-message path is used (no variants stored)', async () => {
    const res = await agent.post('/campaigns/send-now').field('message', '{A|B}').field('variants', JSON.stringify([{ text: 'A' }, { text: 'B' }]));
    expect(res.status).toBe(200);
    const tpl = db.prepare('SELECT * FROM templates ORDER BY id DESC LIMIT 1').get() as MessageTemplate;
    expect(tpl.variants).toBeNull();
  });
});

describe('dispatch picks ONE variant per recipient, with that variant\'s image', () => {
  afterEach(() => vi.restoreAllMocks());

  const template = {
    id: 1, owner: 'o', name: 't', body_text: '{x|y}', language: 'en_US', variable_count: 1, personalize_name: 1,
    media_path: '/shared.jpg', media_mime_type: 'image/jpeg',
    variants: JSON.stringify([
      { body: 'Hi {{1}}, first', media_path: '/one.png', media_mime_type: 'image/png' },
      { body: 'Hi {{1}}, second', media_path: null, media_mime_type: null },
    ]),
  } as unknown as MessageTemplate;

  it('with a variant index, picks that message (rotation) and reports it', async () => {
    const spy = vi.spyOn(webjs, 'sendTextMessage').mockResolvedValue({ id: 'x' });
    const r = await sendCampaignMessage('acc', '+15550000000', template, ['Cara'], 3); // 3 % 2 -> variant 1
    expect(spy).toHaveBeenCalledWith('acc', '+15550000000', 'Hi Cara, second', '/shared.jpg', 'image/jpeg');
    expect(r.variant).toBe(2);
  });

  it('sends the chosen variant text with its own image', async () => {
    const spy = vi.spyOn(webjs, 'sendTextMessage').mockResolvedValue({ id: 'x' });
    vi.spyOn(Math, 'random').mockReturnValue(0.1); // -> variant 0
    await sendCampaignMessage('acc', '+15550000000', template, ['Alice']);
    expect(spy).toHaveBeenCalledWith('acc', '+15550000000', 'Hi Alice, first', '/one.png', 'image/png');
  });

  it('a variant without its own image uses the shared image', async () => {
    const spy = vi.spyOn(webjs, 'sendTextMessage').mockResolvedValue({ id: 'x' });
    vi.spyOn(Math, 'random').mockReturnValue(0.9); // -> variant 1
    await sendCampaignMessage('acc', '+15550000000', template, ['Bob']);
    expect(spy).toHaveBeenCalledWith('acc', '+15550000000', 'Hi Bob, second', '/shared.jpg', 'image/jpeg');
  });
});
