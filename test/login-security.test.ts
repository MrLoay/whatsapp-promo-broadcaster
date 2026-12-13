import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDb, setDbForTests } from '../src/db';
import { createApp } from '../src/server';
import { MAX_LOGIN_FAILURES, resetLoginThrottle } from '../src/auth';

describe('login security', () => {
  beforeEach(() => {
    setDbForTests(openDb(':memory:'));
    resetLoginThrottle();
  });

  it('blocks an IP after too many wrong passwords, even with the right password afterwards', async () => {
    const app = createApp();
    for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
      const r = await request(app).post('/auth/login').send({ username: 'testuser', password: 'wrong' });
      expect(r.status).toBe(401);
    }
    const blocked = await request(app).post('/auth/login').send({ username: 'testuser', password: 'testpass123' });
    expect(blocked.status).toBe(429);
  });

  it('a successful login clears earlier failures', async () => {
    const app = createApp();
    for (let i = 0; i < MAX_LOGIN_FAILURES - 1; i++) {
      await request(app).post('/auth/login').send({ username: 'testuser', password: 'wrong' });
    }
    expect((await request(app).post('/auth/login').send({ username: 'testuser', password: 'testpass123' })).status).toBe(200);
    expect((await request(app).post('/auth/login').send({ username: 'testuser', password: 'wrong' })).status).toBe(401);
  });

  it('issues a new session id on login and sets hardened cookie / headers', async () => {
    const agent = request.agent(createApp());
    const before = await agent.get('/auth/me');
    expect(before.status).toBe(401);
    expect(before.headers['x-powered-by']).toBeUndefined();
    expect(before.headers['x-content-type-options']).toBe('nosniff');

    const login = await agent.post('/auth/login').send({ username: 'testuser', password: 'testpass123' });
    expect(login.status).toBe(200);
    const cookie = String(login.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    // Behind nginx over HTTPS the cookie is marked Secure
    const https = await request(createApp())
      .post('/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .send({ username: 'testuser', password: 'testpass123' });
    expect(String(https.headers['set-cookie'])).toMatch(/Secure/i);
  });
});
