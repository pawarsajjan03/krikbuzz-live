import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { closePool, getPool } from '../src/db/pool.js';

const baseUrl = (process.argv[2] || 'http://localhost:3000').replace(/\/+$/, '');
const wsBase = baseUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
const testEmail = `contract-${Date.now()}-${randomBytes(4).toString('hex')}@test.invalid`;
const testPassword = `Tmp-${randomBytes(8).toString('hex')}`;
const testName = 'Contract Check Fan';

let failures = 0;

function check(label, ok, detail = '') {
  if (ok) {
    console.log(`PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function req(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function checkWebSocketReplay(sinceSeq, expectedMinLiveSeq) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=${sinceSeq}`);
    const seqs = [];
    const seen = new Set();
    let duplicate = false;
    let badType = false;
    let settled = false;

    const finish = (ok, detail = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve({ ok, detail, seqs });
    };

    const timer = setTimeout(() => {
      finish(false, `timed out waiting for live ball > ${expectedMinLiveSeq} (got ${seqs.length} balls)`);
    }, 15_000);

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'ball') {
        if (typeof msg.seq !== 'number' || !Number.isInteger(msg.seq) || msg.seq <= sinceSeq) {
          badType = true;
        }
        if (seen.has(msg.seq)) {
          duplicate = true;
        }
        seen.add(msg.seq);
        seqs.push(msg.seq);

        if (msg.seq > expectedMinLiveSeq) {
          const ordered = seqs.every((s, idx) => idx === 0 || s > seqs[idx - 1]);
          const ok = !badType && !duplicate && ordered && seqs.length >= 4;
          const detail = ok
            ? ''
            : `ordered=${ordered}, duplicate=${duplicate}, badType=${badType}, count=${seqs.length}`;
          finish(ok, detail);
        }
      }
    });

    ws.on('error', (err) => {
      finish(false, err.message);
    });
  });
}

async function run() {
  console.log(`Checking contract at ${baseUrl} ...`);
  let fanToken = null;
  let userCreated = false;

  try {
    // 1. Health
    const health = await req('/api/health');
    check(
      'GET /api/health returns 200 {"status":"ok"}',
      health.status === 200 &&
        health.body &&
        Object.keys(health.body).length === 1 &&
        health.body.status === 'ok',
      `got ${health.status} ${JSON.stringify(health.body)}`
    );

    // 2. Auth
    const signup = await req('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email: testEmail, password: testPassword, name: testName }),
    });
    userCreated = signup.status === 201 || signup.status === 200;
    fanToken = signup.body?.token || null;
    check(
      'POST /api/auth/signup returns token and user',
      userCreated && Boolean(fanToken) && Boolean(signup.body?.user?.id),
      `got ${signup.status}`
    );

    const login = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: testEmail, password: testPassword }),
    });
    check(
      'POST /api/auth/login returns token',
      login.status === 200 && Boolean(login.body?.token),
      `got ${login.status}`
    );

    const wrongLogin = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: testEmail, password: 'WrongPassword1!' }),
    });
    check(
      'POST /api/auth/login with wrong password returns 401',
      wrongLogin.status === 401,
      `got ${wrongLogin.status}`
    );

    const dupSignup = await req('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email: testEmail, password: testPassword, name: 'Dup' }),
    });
    check(
      'POST /api/auth/signup duplicate email returns 409',
      dupSignup.status === 409,
      `got ${dupSignup.status}`
    );

    const authHeaders = fanToken ? { Authorization: `Bearer ${fanToken}` } : {};

    // 3. Matches
    const matches = await req('/api/matches');
    const hasDemo = Array.isArray(matches.body?.matches) && matches.body.matches.some((m) => m.id === 'demo');
    check(
      'GET /api/matches includes id "demo"',
      matches.status === 200 && hasDemo,
      `got ${matches.status}`
    );

    // 4. Balls?since=<seq>
    const recent = await req('/api/matches/demo/balls?last=10');
    const recentBalls = Array.isArray(recent.body?.balls) ? recent.body.balls : [];
    const latestSeq = recentBalls.length > 0 ? recentBalls[recentBalls.length - 1].seq : 0;
    const sinceSeq = Math.max(0, latestSeq - 3);

    const sinceRes = await req(`/api/matches/demo/balls?since=${sinceSeq}`);
    const sinceBalls = Array.isArray(sinceRes.body?.balls) ? sinceRes.body.balls : [];
    const ballsValid =
      sinceRes.status === 200 &&
      sinceBalls.length > 0 &&
      sinceBalls.every(
        (b, i) =>
          Number.isInteger(b.seq) &&
          b.seq > sinceSeq &&
          (i === 0 || b.seq > sinceBalls[i - 1].seq)
      );
    check(
      `GET /api/matches/demo/balls?since=${sinceSeq} returns ordered balls`,
      ballsValid,
      `got ${sinceRes.status}, count=${sinceBalls.length}`
    );

    // 5. WebSocket replay + live
    const wsResult = await checkWebSocketReplay(sinceSeq, latestSeq);
    check(
      `WS /ws?matchId=demo&since=${sinceSeq} replays missed balls then live ball without duplicates`,
      wsResult.ok,
      wsResult.detail
    );

    // 6. Predictions
    const predNoAuth = await req('/api/matches/demo/predictions', {
      method: 'POST',
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    check(
      'POST /api/matches/demo/predictions without token returns 401',
      predNoAuth.status === 401,
      `got ${predNoAuth.status}`
    );

    const predBadBucket = await req('/api/matches/demo/predictions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ innings: 1, over: 0, bucket: 'invalid' }),
    });
    check(
      'POST /api/matches/demo/predictions bad bucket returns 400',
      predBadBucket.status === 400,
      `got ${predBadBucket.status}`
    );

    // Wait briefly if demo happens to be in the final 20th over
    let nextPred = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const nRes = await req('/api/matches/demo/predictions/next', { headers: authHeaders });
      if (nRes.status === 200 && nRes.body?.available !== false) {
        nextPred = nRes.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (nextPred) {
      const p1 = await req('/api/matches/demo/predictions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ innings: nextPred.innings, over: nextPred.over, bucket: '6-10' }),
      });
      check(
        'POST /api/matches/demo/predictions valid next over returns 201',
        p1.status === 201,
        `got ${p1.status} ${JSON.stringify(p1.body)}`
      );

      const p2 = await req('/api/matches/demo/predictions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ innings: nextPred.innings, over: nextPred.over, bucket: '0-5' }),
      });
      check(
        'POST /api/matches/demo/predictions duplicate returns 409',
        p2.status === 409,
        `got ${p2.status}`
      );
    } else {
      check('POST /api/matches/demo/predictions valid next over returns 201', false, 'no open over available');
    }

    // 7. Leaderboard
    const lb = await req('/api/matches/demo/leaderboard');
    check(
      'GET /api/matches/demo/leaderboard returns 200',
      lb.status === 200 && Array.isArray(lb.body?.leaderboard),
      `got ${lb.status}`
    );

    // 8. Chat
    const chatNoAuth = await req('/api/matches/demo/chat', {
      method: 'POST',
      body: JSON.stringify({ text: 'hello' }),
    });
    check(
      'POST /api/matches/demo/chat without token returns 401',
      chatNoAuth.status === 401,
      `got ${chatNoAuth.status}`
    );

    const chatClean = await req('/api/matches/demo/chat', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Great match!' }),
    });
    check(
      'POST /api/matches/demo/chat clean message returns 201',
      chatClean.status === 201,
      `got ${chatClean.status}`
    );

    const chatAbuse = await req('/api/matches/demo/chat', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'spam link https://bad.invalid' }),
    });
    check(
      'POST /api/matches/demo/chat abusive message returns 422',
      chatAbuse.status === 422,
      `got ${chatAbuse.status}`
    );

    // Messages 3, 4, 5 within the same 10s window
    for (let i = 3; i <= 5; i += 1) {
      await req('/api/matches/demo/chat', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: `Cheer ${i}!` }),
      });
    }
    const chatSixth = await req('/api/matches/demo/chat', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'One too many' }),
    });
    check(
      'POST /api/matches/demo/chat 6th message in 10s returns 429',
      chatSixth.status === 429,
      `got ${chatSixth.status}`
    );

    // 9. Ask the match
    const ask = await req('/api/matches/demo/ask', {
      method: 'POST',
      body: JSON.stringify({ question: 'what is the weather' }),
    });
    const answerText = ask.body?.answer;
    check(
      'POST /api/matches/demo/ask returns answer without invented numbers for weather',
      ask.status === 200 && typeof answerText === 'string' && !/\d/.test(answerText),
      `got ${ask.status} ${JSON.stringify(ask.body)}`
    );

    // 10. Simulate (admin only)
    const simNoAuth = await req('/api/matches/demo/simulate', { method: 'POST' });
    check(
      'POST /api/matches/demo/simulate without token returns 401',
      simNoAuth.status === 401,
      `got ${simNoAuth.status}`
    );

    const simFan = await req('/api/matches/demo/simulate', {
      method: 'POST',
      headers: authHeaders,
    });
    check(
      'POST /api/matches/demo/simulate as fan returns 403',
      simFan.status === 403,
      `got ${simFan.status}`
    );
  } finally {
    if (userCreated && process.env.DATABASE_URL) {
      try {
        await getPool().query('DELETE FROM users WHERE email = $1', [testEmail]);
        console.log('Cleanup: deleted temporary @test.invalid user');
      } catch (err) {
        console.warn(`Cleanup warning: ${err.message}`);
      } finally {
        await closePool();
      }
    }
  }

  console.log(`\nSummary: ${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
  if (failures > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error('Contract check crashed:', err.message);
  process.exit(1);
});
