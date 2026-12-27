import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { preSubmitClean } from '../scripts/pre-submit-clean.js';

function createMockPool() {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/^SELECT COUNT/i.test(sql.trim())) {
        return { rows: [{ cnt: 2 }], rowCount: 1 };
      }
      if (/^DELETE FROM/i.test(sql.trim())) {
        return { rows: [], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return {
    queries,
    async connect() {
      return client;
    },
  };
}

describe('preSubmitClean script helper (mocked pool)', () => {
  it('defaults to dry run and issues zero DELETE statements', async () => {
    const pool = createMockPool();
    const res = await preSubmitClean({
      matchId: 'demo',
      apply: false,
      pool,
      logger: () => {},
      cutoff: '2026-12-27T00:00:00.000Z',
      adminEmail: 'owner@test.invalid',
    });

    assert.equal(res.applied, false);
    assert.deepEqual(res.counts, {
      chatMessages: 2,
      predictions: 2,
      summaries: 2,
      testUsers: 2,
    });
    assert.ok(pool.queries.every((q) => !/\bDELETE\b/i.test(q.sql)));
  });

  it('protects ADMIN_EMAIL, judge accounts, balls, matches, and last_seq when apply=true', async () => {
    const pool = createMockPool();
    const res = await preSubmitClean({
      matchId: 'demo',
      apply: true,
      pool,
      logger: () => {},
      cutoff: '2026-12-27T00:00:00.000Z',
      adminEmail: 'Owner@Test.Invalid',
    });

    assert.equal(res.applied, true);
    const deleteQueries = pool.queries.filter((q) => /^DELETE FROM/i.test(q.sql.trim()));
    assert.equal(deleteQueries.length, 4);
    assert.ok(deleteQueries.every((q) => !/DELETE FROM (balls|matches)\b/i.test(q.sql)));
    assert.ok(deleteQueries.every((q) => !/last_seq/i.test(q.sql)));

    const userDelete = deleteQueries.find((q) => /DELETE FROM users/i.test(q.sql));
    assert.ok(userDelete);
    assert.match(userDelete.sql, /%@test\.invalid/);
    assert.deepEqual(userDelete.params[0], [
      'judge-fan@krikbuzz.test',
      'judge-admin@krikbuzz.test',
      'owner@test.invalid',
    ]);
  });
});
