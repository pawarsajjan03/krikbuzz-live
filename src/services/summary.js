import { ALL_PLAYER_TOKENS } from '../config/matchConfig.js';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { containsBannedAiPhrase } from './aiGuardrails.js';
import { WORD_NUMBERS } from './commentary.js';
import { isRunOutBall } from './inningsEngine.js';
import { callLlmJson } from './llm.js';
import { computeScoreboard } from './scoreboard.js';

const SUMMARY_TIMEOUT_MS = 8000;
let wordNumberRegex = null;

function getWordNumberRegex() {
  if (!wordNumberRegex) {
    wordNumberRegex = new RegExp(
      `\\b(${Object.keys(WORD_NUMBERS).join('|')})\\b`,
      'gi'
    );
  }
  return wordNumberRegex;
}

/**
 * Compute grounded innings summary facts strictly from stored database balls.
 */
export async function computeInningsSummaryFacts(matchId, cycle, innings) {
  const res = await getPool().query(
    `SELECT seq, cycle, innings, over, ball_in_over, batsman, non_striker, bowler,
            batting_team, runs, extras, is_legal, is_wicket, dismissed_batsman, dismissal_text
     FROM balls
     WHERE match_id = $1 AND cycle = $2 AND innings = $3
     ORDER BY seq ASC`,
    [matchId, cycle, innings]
  );

  const balls = res.rows;
  if (balls.length === 0) return null;

  const score = computeScoreboard(balls);
  const batsmanMap = new Map();
  const bowlerMap = new Map();
  const overRuns = new Map();
  const players = new Set();

  let fours = 0;
  let sixes = 0;
  let currentPartnership = 0;
  let biggestPartnership = 0;

  for (const b of balls) {
    players.add(b.batsman);
    players.add(b.bowler);
    if (b.non_striker) players.add(b.non_striker);
    if (b.dismissed_batsman) players.add(b.dismissed_batsman);
    if (b.dismissal_text) {
      const cleanedText = String(b.dismissal_text);
      for (const token of ALL_PLAYER_TOKENS) {
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`\\b${escaped}\\b`, 'i').test(cleanedText)) {
          players.add(token);
        }
      }
    }

    const ballTotal = Number(b.runs || 0) + Number(b.extras || 0);
    overRuns.set(b.over, (overRuns.get(b.over) || 0) + ballTotal);

    currentPartnership += ballTotal;
    if (b.is_wicket) {
      if (currentPartnership > biggestPartnership) biggestPartnership = currentPartnership;
      currentPartnership = 0;
    }

    if (b.is_legal && b.runs === 4) fours += 1;
    if (b.is_legal && b.runs === 6) sixes += 1;

    let bat = batsmanMap.get(b.batsman);
    if (!bat) {
      bat = { name: b.batsman, runs: 0, balls: 0 };
      batsmanMap.set(b.batsman, bat);
    }
    bat.runs += Number(b.runs || 0);
    if (b.is_legal) bat.balls += 1;

    let bowl = bowlerMap.get(b.bowler);
    if (!bowl) {
      bowl = { name: b.bowler, wickets: 0, runsConceded: 0, legalBalls: 0 };
      bowlerMap.set(b.bowler, bowl);
    }
    bowl.runsConceded += ballTotal;
    if (b.is_legal) bowl.legalBalls += 1;
    if (b.is_wicket && !isRunOutBall(b)) bowl.wickets += 1;
  }

  if (currentPartnership > biggestPartnership) biggestPartnership = currentPartnership;

  const topScorer = [...batsmanMap.values()].sort(
    (a, b) => b.runs - a.runs || a.balls - b.balls
  )[0];

  const bestBowlerRaw = [...bowlerMap.values()].sort(
    (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded
  )[0];
  const bestBowler = {
    name: bestBowlerRaw.name,
    wickets: bestBowlerRaw.wickets,
    runsConceded: bestBowlerRaw.runsConceded,
    overs: `${Math.floor(bestBowlerRaw.legalBalls / 6)}.${bestBowlerRaw.legalBalls % 6}`,
  };

  let highestOver = { over: 0, humanOver: 1, runs: 0 };
  for (const [over, runs] of overRuns.entries()) {
    if (runs > highestOver.runs) {
      highestOver = { over, humanOver: over + 1, runs };
    }
  }

  return {
    cycle,
    innings,
    runs: score.runs,
    wickets: score.wickets,
    overs: score.overs,
    runRate: score.runRate,
    fours,
    sixes,
    topScorer,
    bestBowler,
    highestOver,
    biggestPartnership,
    players: [...players],
  };
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * Deterministic fallback returning exactly 3 grounded highlights from facts.
 */
export function buildTemplateHighlights(facts) {
  return [
    `Finished at ${facts.runs}/${facts.wickets} in ${facts.overs} overs (RR ${facts.runRate}) with ${plural(facts.fours, 'four')} and ${plural(facts.sixes, 'six', 'sixes')}.`,
    `Top scorer: ${facts.topScorer.name} made ${facts.topScorer.runs} off ${facts.topScorer.balls} balls; best partnership was ${facts.biggestPartnership} runs.`,
    `Best bowler: ${facts.bestBowler.name} took ${facts.bestBowler.wickets}/${facts.bestBowler.runsConceded}; top over was Over ${facts.highestOver.humanOver} (${facts.highestOver.runs} runs).`,
  ];
}

function collectAllowedNumbers(value, set = new Set()) {
  if (typeof value === 'number') {
    set.add(String(value));
    return set;
  }
  if (typeof value === 'string') {
    const matches = value.match(/\d+(?:\.\d+)?/g) || [];
    for (const m of matches) set.add(m);
    return set;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllowedNumbers(item, set);
    return set;
  }
  if (value && typeof value === 'object') {
    for (const val of Object.values(value)) collectAllowedNumbers(val, set);
  }
  return set;
}

/**
 * Validate exactly 3 short highlights against facts numbers, number-words, and players.
 */
export function areHighlightsValid(highlights, facts) {
  if (!Array.isArray(highlights) || highlights.length !== 3) return false;

  const allowedNumbers = collectAllowedNumbers(facts);
  const allowedPlayers = new Set();
  for (const p of facts.players || []) {
    if (!p) continue;
    const textVal = String(p).trim();
    allowedPlayers.add(textVal.toLowerCase());
    for (const part of textVal.split(/\s+/)) {
      const cleaned = part.replace(/[^a-z]/gi, '').toLowerCase();
      if (cleaned) allowedPlayers.add(cleaned);
    }
  }

  for (const raw of highlights) {
    if (typeof raw !== 'string') return false;
    const text = raw.trim();
    if (!text || text.length > 220) return false;
    if (containsBannedAiPhrase(text)) return false;

    const digits = text.match(/\d+(?:\.\d+)?/g) || [];
    for (const n of digits) {
      if (!allowedNumbers.has(n)) return false;
    }

    const words = text.match(getWordNumberRegex()) || [];
    for (const w of words) {
      const numeric = String(WORD_NUMBERS[w.toLowerCase()]);
      if (!allowedNumbers.has(numeric)) return false;
    }

    for (const playerToken of ALL_PLAYER_TOKENS) {
      const escaped = playerToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escaped}\\b`, 'i');
      if (regex.test(text) && !allowedPlayers.has(playerToken.toLowerCase())) {
        return false;
      }
    }

    const allowedPhrases = new Set([
      'wankhede stadium',
      'india vs',
      'vs australia',
    ]);
    const pairRegex = /\b([A-Z][a-z]{2,})\s+([A-Z][a-z]{2,})\b/g;
    let pairMatch;
    while ((pairMatch = pairRegex.exec(text)) !== null) {
      const full = `${pairMatch[1]} ${pairMatch[2]}`.toLowerCase();
      if (allowedPhrases.has(full) || allowedPlayers.has(full)) continue;
      if (
        allowedPlayers.has(pairMatch[1].toLowerCase()) &&
        allowedPlayers.has(pairMatch[2].toLowerCase())
      ) {
        continue;
      }
      return false;
    }
  }

  return true;
}

/**
 * Generate and store an innings summary ONCE per (match_id, cycle, innings),
 * then emit 'summary' on matchEvents if newly created.
 */
export async function generateAndSaveInningsSummary(
  matchId,
  cycle,
  innings,
  { llmCall = callLlmJson, timeoutMs = SUMMARY_TIMEOUT_MS } = {}
) {
  const existing = await getPool().query(
    `SELECT 1 FROM innings_summaries
     WHERE match_id = $1 AND cycle = $2 AND innings = $3`,
    [matchId, cycle, innings]
  );
  if (existing.rowCount > 0) return null;

  const facts = await computeInningsSummaryFacts(matchId, cycle, innings);
  if (!facts) return null;

  const systemPrompt = [
    'You are a cricket analyst summarizing a completed innings.',
    'Return JSON ONLY: {"highlights": ["...", "...", "..."]}.',
    'Provide EXACTLY 3 short highlights using ONLY the JSON facts provided.',
    'Never invent numbers, overs, partnerships, career stats, records, or player names.',
  ].join(' ');

  let highlights = buildTemplateHighlights(facts);
  try {
    const result = await llmCall({
      systemPrompt,
      userPrompt: JSON.stringify(facts),
      timeoutMs,
      category: 'summary',
    });
    const candidate = result?.highlights?.map((h) =>
      typeof h === 'string' ? h.trim() : h
    );
    if (areHighlightsValid(candidate, facts)) {
      highlights = candidate;
    }
  } catch (err) {
    const isTimeout =
      err?.name === 'AbortError' ||
      /abort|timed?\s*out/i.test(String(err?.message || ''));
    if (isTimeout) {
      console.warn(
        `Summary LLM timeout after ${timeoutMs}ms (cycle ${cycle}, innings ${innings}) — using template`
      );
    } else {
      console.warn(
        `Summary LLM fallback (cycle ${cycle}, innings ${innings}): ${err?.message || 'unknown error'}`
      );
    }
  }

  const insertRes = await getPool().query(
    `INSERT INTO innings_summaries (match_id, cycle, innings, text)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (match_id, cycle, innings) DO NOTHING
     RETURNING created_at`,
    [matchId, cycle, innings, JSON.stringify(highlights)]
  );

  if (insertRes.rowCount === 0) return null;

  matchEvents.emit('summary', {
    matchId,
    cycle,
    innings,
    highlights,
  });

  return {
    matchId,
    cycle,
    innings,
    highlights,
    createdAt: insertRes.rows[0].created_at,
  };
}

/**
 * Fetch the latest innings summaries for a match.
 */
export async function getLatestSummaries(matchId, limit = 3) {
  const res = await getPool().query(
    `SELECT cycle, innings, text, created_at
     FROM innings_summaries
     WHERE match_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [matchId, limit]
  );

  return res.rows.map((row) => ({
    cycle: row.cycle,
    innings: row.innings,
    highlights: JSON.parse(row.text),
    createdAt: row.created_at,
  }));
}
