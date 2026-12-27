import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import {
  areHighlightsValid,
  buildTemplateHighlights,
  computeInningsSummaryFacts,
  generateAndSaveInningsSummary,
} from '../src/services/summary.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('AI innings summary (G2)', () => {
  let httpServer;
  let hub;
  let baseUrl;
  let wsBaseUrl;
  const matchId = `summary-match-${Date.now()}`;

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over, last_seq)
       VALUES ($1, 'Summary Match', 'live', 1, 1, 0, 4)`,
      [matchId]
    );

    // Seed 4 balls in cycle 1, innings 1
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket)
       VALUES
         ($1, 1, 1, 1, 0, 1, 'Tilak Varma', 'Josh Hazlewood', 4, 0, true, false),
         ($1, 2, 1, 1, 0, 2, 'Tilak Varma', 'Josh Hazlewood', 6, 0, true, false),
         ($1, 3, 1, 1, 0, 3, 'Tilak Varma', 'Josh Hazlewood', 0, 0, true, true),
         ($1, 4, 1, 1, 0, 4, 'Sanju Samson', 'Josh Hazlewood', 2, 0, true, false)`,
      [matchId]
    );

    const app = createApp();
    httpServer = http.createServer(app);
    hub = attachWebSocketHub(httpServer);

    await new Promise((resolve) => {
      httpServer.listen(0, () => {
        const { port } = httpServer.address();
        baseUrl = `http://127.0.0.1:${port}`;
        wsBaseUrl = `ws://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await hub.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await getPool().query('DELETE FROM matches WHERE id = $1', [matchId]);
    await closePool();
  });

  it('replaces invented numbers from LLM with 3 template highlights', async () => {
    const facts = await computeInningsSummaryFacts(matchId, 1, 1);
    const expectedTemplate = buildTemplateHighlights(facts);
    assert.equal(expectedTemplate.length, 3);

    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=${matchId}&since=4`);
    const wsMessages = [];
    await new Promise((resolve) => {
      ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));
      ws.once('open', resolve);
    });

    const created = await generateAndSaveInningsSummary(matchId, 1, 1, {
      llmCall: async () => ({
        highlights: [
          'Tilak Varma smashed 999 runs in an unforgettable knock.',
          'Josh Hazlewood took 1 wicket.',
          'Sanju Samson scored 2 runs.',
        ],
      }),
    });

    assert.ok(created);
    assert.equal(created.highlights.length, 3);
    assert.deepEqual(created.highlights, expectedTemplate);

    await new Promise((r) => setTimeout(r, 80));
    ws.close();

    const summaryMsg = wsMessages.find((m) => m.type === 'summary');
    assert.ok(summaryMsg);
    assert.equal(summaryMsg.cycle, 1);
    assert.equal(summaryMsg.innings, 1);
    assert.deepEqual(summaryMsg.highlights, expectedTemplate);
  });

  it('creates summary only once even if called twice or concurrently', async () => {
    const second = await generateAndSaveInningsSummary(matchId, 1, 1, {
      llmCall: async () => {
        throw new Error('Should not call LLM when summary already exists');
      },
    });
    assert.equal(second, null);

    // Seed innings 2 and call twice concurrently
    await getPool().query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket)
       VALUES ($1, 5, 1, 2, 0, 1, 'Travis Head', 'Jasprit Bumrah', 4, 0, true, false)`,
      [matchId]
    );

    const [a, b] = await Promise.all([
      generateAndSaveInningsSummary(matchId, 1, 2, {
        llmCall: async () => ({
          highlights: [
            'Travis Head hit 4 runs off Jasprit Bumrah.',
            'Total finished at 4/0 in 0.1 overs.',
            'Highest over was Over 1 with 4 runs.',
          ],
        }),
      }),
      generateAndSaveInningsSummary(matchId, 1, 2, {
        llmCall: async () => ({
          highlights: [
            'Travis Head hit 4 runs off Jasprit Bumrah.',
            'Total finished at 4/0 in 0.1 overs.',
            'Highest over was Over 1 with 4 runs.',
          ],
        }),
      }),
    ]);

    const createdCount = [a, b].filter(Boolean).length;
    assert.equal(createdCount, 1);
  });

  it('GET /api/matches/:id/summaries returns latest summaries and 404 for unknown match', async () => {
    const res = await fetch(`${baseUrl}/api/matches/${matchId}/summaries?limit=3`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.summaries.length, 2);
    assert.equal(data.summaries[0].highlights.length, 3);

    const missing = await fetch(`${baseUrl}/api/matches/does-not-exist/summaries`);
    assert.equal(missing.status, 404);
  });

  it('uses singular and plural wording for fours and sixes (0, 1, many)', () => {
    const base = {
      runs: 100,
      wickets: 2,
      overs: '10.0',
      runRate: 10,
      topScorer: { name: 'Tilak Varma', runs: 50, balls: 30 },
      bestBowler: { name: 'Josh Hazlewood', wickets: 2, runsConceded: 20 },
      highestOver: { humanOver: 5, runs: 18 },
      biggestPartnership: 60,
    };

    assert.match(buildTemplateHighlights({ ...base, fours: 0, sixes: 0 })[0], /0 fours and 0 sixes/);
    assert.match(buildTemplateHighlights({ ...base, fours: 1, sixes: 1 })[0], /1 four and 1 six\./);
    assert.match(buildTemplateHighlights({ ...base, fours: 19, sixes: 4 })[0], /19 fours and 4 sixes/);
  });

  it('rejects banned career/reputation words in innings summaries', () => {
    const facts = {
      runs: 10,
      wickets: 1,
      overs: '1.0',
      runRate: 10,
      fours: 1,
      sixes: 0,
      topScorer: { name: 'Tilak Varma', runs: 10, balls: 6 },
      bestBowler: { name: 'Josh Hazlewood', wickets: 1, runsConceded: 10, overs: '1.0' },
      highestOver: { over: 0, humanOver: 1, runs: 10 },
      biggestPartnership: 10,
      players: ['Tilak Varma', 'Josh Hazlewood'],
    };

    assert.equal(
      areHighlightsValid([
        'A legendary career knock by Tilak Varma.',
        'Josh Hazlewood took 1 wicket.',
        'Scored 10 runs in 1.0 overs.',
      ], facts),
      false
    );
    assert.equal(
      areHighlightsValid([
        'Tilak Varma scored 10 runs off 6 balls.',
        'Josh Hazlewood took 1 wicket for 10 runs.',
        'Over 1 finished at 10/1.',
      ], facts),
      true
    );
  });
});
