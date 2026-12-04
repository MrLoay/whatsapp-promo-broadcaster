import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { openDb, setDbForTests } from '../src/db';
import { createApp } from '../src/server';
import { config } from '../src/config';
import { upsertAccount } from '../src/services/accounts';

describe('POST /whatsapp/test (account "Test" button, DRY_RUN)', () => {
  let db: Database.Database;
  let agent: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    db = openDb(':memory:');
    setDbForTests(db);
    agent = request.agent(createApp());
    await agent.post('/auth/login').send({ username: 'testuser', password: 'testpass123' });
    upsertAccount(db, 'acc-1', { account_name: 'Line 1', status: 'READY' });
  });
  afterEach(() => {
    config.demoMode = false;
  });

  it('rejects a missing or unknown account', async () => {
    expect((await agent.post('/whatsapp/test').send({})).status).toBe(400);
    expect((await agent.post('/whatsapp/test').send({ id: 'nope' })).status).toBe(404);
  });

  it('rejects a test number that is not a phone number', async () => {
    const res = await agent.post('/whatsapp/test').send({ id: 'acc-1', sendTo: 'hello' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/country code/);
  });

  it('reports "not connected" (and sends nothing) when the account has no live session', async () => {
    const res = await agent.post('/whatsapp/test').send({ id: 'acc-1' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.simulated).toBe(true);
    expect(res.body.steps[0]).toMatchObject({ key: 'session', ok: false });
    expect(res.body.verdict).toMatch(/Connect/);
  });

  it('in demo mode a READY account passes every step, including a (simulated) test message', async () => {
    config.demoMode = true;
    const res = await agent.post('/whatsapp/test').send({ id: 'acc-1', sendTo: '+60 12-345 6789' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.steps.map((s: any) => s.key)).toEqual(['session', 'responds', 'lookup', 'message']);
    expect(res.body.steps[3].detail).toMatch(/\+60123456789/); // number normalised
    expect(res.body.steps[3].detail).toMatch(/nothing sent/);
  });
});
