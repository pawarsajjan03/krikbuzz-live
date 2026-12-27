import 'dotenv/config';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { requireAdmin, requireAuth } from '../src/middleware/auth.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-only';

describe('Health, database, and auth', () => {
  let server;
  let baseUrl;
  const testEmail = `fan-${Date.now()}@test.invalid`;
  const testPassword = 'password123';
  let fanToken;

  before(async () => {
    await initSchema();
    const app = createApp();
    app.get('/api/test-admin-only', requireAuth, requireAdmin, (_req, res) => {
      res.status(200).json({ ok: true });
    });

    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await getPool().query('DELETE FROM users WHERE email = $1', [testEmail]);
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  });

  it('GET /api/health returns 200 and { status: "ok" }', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  it('POST /api/auth/signup rejects invalid email or short password with 400', async () => {
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: '123', name: 'Fan' }),
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/auth/signup creates a fan and returns { token, user }', async () => {
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testEmail, password: testPassword, name: 'Test Fan' }),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.ok(data.token);
    assert.equal(data.user.email, testEmail);
    assert.equal(data.user.name, 'Test Fan');
    assert.equal(data.user.role, 'fan');
    assert.equal(data.user.password_hash, undefined);
    fanToken = data.token;
  });

  it('POST /api/auth/signup returns 409 when email is already used', async () => {
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testEmail, password: testPassword, name: 'Duplicate' }),
    });
    assert.equal(res.status, 409);
  });

  it('POST /api/auth/login returns 401 for wrong password', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testEmail, password: 'wrongpassword' }),
    });
    assert.equal(res.status, 401);
  });

  it('POST /api/auth/login returns { token, user } for valid credentials', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testEmail, password: testPassword }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.token);
    assert.equal(data.user.email, testEmail);
    assert.equal(data.user.role, 'fan');
  });

  it('returns 403 when a fan calls an admin-only route', async () => {
    const res = await fetch(`${baseUrl}/api/test-admin-only`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(res.status, 403);
  });
});
