import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { closePool, initSchema } from '../src/db/pool.js';
import { signToken } from '../src/middleware/auth.js';
import {
  buildTemplateCommentary,
  generateCommentaryLine,
} from '../src/services/commentary.js';
import {
  canCommentaryUseBudget,
  resetLlmBudgetForTests,
} from '../src/services/llmBudget.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-only';

describe('AI quota protection', () => {
  let server;
  let baseUrl;
  const fanToken = signToken({
    id: '00000000-0000-0000-0000-000000000011',
    email: 'fan@test.invalid',
    name: 'Fan',
    role: 'fan',
  });
  const adminToken = signToken({
    id: '00000000-0000-0000-0000-000000000012',
    email: 'admin@test.invalid',
    name: 'Admin',
    role: 'admin',
  });

  const sampleBall = {
    seq: 1,
    matchId: 'demo',
    batsman: 'Abhishek Sharma',
    bowler: 'Josh Hazlewood',
    runs: 4,
    extras: 0,
    isLegal: true,
    isWicket: false,
    over: 0,
    ball: 1,
  };
  const sampleScore = { runs: 4, wickets: 0, overs: '0.1' };

  before(async () => {
    await initSchema();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    resetLlmBudgetForTests();
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  });

  it('skips LLM commentary when no WebSocket viewers are connected', async () => {
    resetLlmBudgetForTests();
    let called = false;
    const line = await generateCommentaryLine(sampleBall, sampleScore, {
      viewerCount: 0,
      timestamps: [],
      llmCall: async () => {
        called = true;
        return { commentary: 'FOUR! Abhishek Sharma hits Josh Hazlewood.' };
      },
    });
    assert.equal(called, false);
    assert.equal(line, buildTemplateCommentary(sampleBall));
  });

  it('stops commentary calls when daily commentary budget or 70% reserve rule is reached', () => {
    const prevDay = process.env.COMMENTARY_LLM_PER_DAY;
    const prevSoft = process.env.LLM_DAILY_SOFT_LIMIT;
    process.env.COMMENTARY_LLM_PER_DAY = '10';
    process.env.LLM_DAILY_SOFT_LIMIT = '100';

    try {
      const now = Date.now();
      assert.equal(canCommentaryUseBudget(now, { total: 5, commentary: 5, breakerUntil: 0 }).allowed, true);

      // Daily commentary budget hit (10/10)
      const daily = canCommentaryUseBudget(now, { total: 10, commentary: 10, breakerUntil: 0 });
      assert.equal(daily.allowed, false);
      assert.equal(daily.reason, 'daily_commentary_limit');

      // 70% reserve rule hit (70 / 100 total soft limit)
      const reserved = canCommentaryUseBudget(now, { total: 70, commentary: 5, breakerUntil: 0 });
      assert.equal(reserved.allowed, false);
      assert.equal(reserved.reason, 'reserved_quota');
    } finally {
      if (prevDay === undefined) delete process.env.COMMENTARY_LLM_PER_DAY;
      else process.env.COMMENTARY_LLM_PER_DAY = prevDay;
      if (prevSoft === undefined) delete process.env.LLM_DAILY_SOFT_LIMIT;
      else process.env.LLM_DAILY_SOFT_LIMIT = prevSoft;
    }
  });

  it('opens a 60-second circuit breaker on HTTP 429 and stops calling LLM', async () => {
    resetLlmBudgetForTests();
    let calls = 0;

    const line1 = await generateCommentaryLine(sampleBall, sampleScore, {
      viewerCount: 1,
      timestamps: [],
      llmCall: async () => {
        calls += 1;
        const err = new Error('LLM HTTP 429: quota exceeded');
        err.status = 429;
        throw err;
      },
    });
    assert.equal(calls, 1);
    assert.equal(line1, buildTemplateCommentary(sampleBall));

    // Second call must skip the LLM because breaker is open
    const line2 = await generateCommentaryLine({ ...sampleBall, seq: 2 }, sampleScore, {
      viewerCount: 1,
      timestamps: [],
      llmCall: async () => {
        calls += 1;
        return { commentary: 'FOUR! Abhishek Sharma hits Josh Hazlewood.' };
      },
    });
    assert.equal(calls, 1);
    assert.equal(line2, buildTemplateCommentary({ ...sampleBall, seq: 2 }));
  });

  it('GET /api/admin/llm-status is admin-only and exposes no secrets', async () => {
    const noAuth = await fetch(`${baseUrl}/api/admin/llm-status`);
    assert.equal(noAuth.status, 401);

    const asFan = await fetch(`${baseUrl}/api/admin/llm-status`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(asFan.status, 403);

    const asAdmin = await fetch(`${baseUrl}/api/admin/llm-status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(asAdmin.status, 200);
    const data = await asAdmin.json();
    assert.ok(data.day);
    assert.equal(typeof data.callsToday.total, 'number');
    assert.equal(typeof data.limits.commentaryPerDay, 'number');
    assert.equal(data.breakerOpen, true);
    assert.equal(data.lastErrorStatus, 429);
    assert.equal(data.apiKey, undefined);
  });
});
