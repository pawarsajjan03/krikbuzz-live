import { ALL_PLAYER_NAMES, ALL_PLAYER_TOKENS } from '../config/matchConfig.js';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { getMatchViewerCount } from '../ws/hub.js';
import { containsBannedAiPhrase } from './aiGuardrails.js';
import { callLlmJson } from './llm.js';
import { canCommentaryUseBudget, recordLlmError } from './llmBudget.js';

export const KNOWN_PLAYERS = ALL_PLAYER_NAMES;

const commentaryCallTimestamps = [];

/**
 * Deterministic one-line template commentary used as fallback or when rate-limited.
 */
export function buildTemplateCommentary(ball) {
  if (ball.isWicket) {
    if (ball.dismissalText) {
      return `OUT! ${ball.batsman} (${ball.dismissalText}) has to walk back!`;
    }
    return `OUT! ${ball.bowler} strikes and ${ball.batsman} has to walk back!`;
  }
  if (!ball.isLegal) {
    const total = Number(ball.runs || 0) + Number(ball.extras || 0);
    if (Number(ball.runs || 0) === 0) {
      return `Wide ball from ${ball.bowler}, ${total} extra run added.`;
    }
    return `No-ball by ${ball.bowler}! ${total} runs added to the total.`;
  }
  if (ball.runs === 6) {
    return `SIX! ${ball.batsman} launches ${ball.bowler} high over the boundary!`;
  }
  if (ball.runs === 4) {
    return `FOUR! ${ball.batsman} finds the boundary off ${ball.bowler}.`;
  }
  if (ball.runs === 0) {
    return `Dot ball, ${ball.batsman} defends ${ball.bowler} solidly.`;
  }
  return `${ball.batsman} takes ${ball.runs} run${ball.runs === 1 ? '' : 's'} off ${ball.bowler}.`;
}

function isPriorityBall(ball) {
  return Boolean(ball.isWicket || (ball.isLegal && (ball.runs === 4 || ball.runs === 6)));
}

/**
 * Check per-minute LLM commentary call budget, prioritizing wickets, fours, and sixes.
 */
export function canUseCommentaryLlm(ball, now = Date.now(), timestamps = commentaryCallTimestamps) {
  const limit = Number(process.env.COMMENTARY_LLM_PER_MIN ?? 4);
  if (!Number.isFinite(limit) || limit <= 0) {
    return false;
  }

  const cutoff = now - 60_000;
  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }

  if (timestamps.length >= limit) {
    return false;
  }

  // Reserve the last 25% of the per-minute budget for wickets, fours, and sixes
  const nonPriorityCap = limit >= 4 ? Math.ceil(limit * 0.75) : limit;
  if (!isPriorityBall(ball) && timestamps.length >= nonPriorityCap) {
    return false;
  }

  timestamps.push(now);
  return true;
}

export const WORD_NUMBERS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  fifty: 50,
  hundred: 100,
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  eleventh: 11,
  twelfth: 12,
  thirteenth: 13,
  fourteenth: 14,
  fifteenth: 15,
  sixteenth: 16,
  seventeenth: 17,
  eighteenth: 18,
  nineteenth: 19,
  twentieth: 20,
};

const WORD_NUMBER_REGEX = new RegExp(
  `\\b(${Object.keys(WORD_NUMBERS).join('|')})\\b`,
  'gi'
);

function parseWordOrDigits(token) {
  const lower = token.toLowerCase();
  if (WORD_NUMBERS[lower] !== undefined) return WORD_NUMBERS[lower];
  const stripped = lower.replace(/(?:st|nd|rd|th)$/, '');
  const num = Number(stripped);
  return Number.isFinite(num) ? num : null;
}

/**
 * Validate LLM commentary: <= 20 words, only allowed numbers/number-words,
 * accurate over references (must equal over + 1), and ball players only.
 */
export function isCommentaryValid(text, ball, score) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const words = trimmed.split(/\s+/);
  if (words.length > 20) return false;
  if (containsBannedAiPhrase(trimmed)) return false;

  const humanOver = Number(ball.over) + 1;

  // Check "<ordinal/digits> over" (e.g. "eighteenth over", "18th over")
  const preOverRegex = /\b([a-z]+|\d+(?:st|nd|rd|th))\s+over\b/gi;
  let preMatch;
  while ((preMatch = preOverRegex.exec(trimmed)) !== null) {
    const val = parseWordOrDigits(preMatch[1]);
    if (val !== null && val !== humanOver) {
      return false;
    }
  }

  // Check "over <number/word>" (e.g. "over 18", "over eighteen")
  const postOverRegex = /\bover\s+([a-z]+|\d+(?:st|nd|rd|th)?)\b/gi;
  let postMatch;
  while ((postMatch = postOverRegex.exec(trimmed)) !== null) {
    const val = parseWordOrDigits(postMatch[1]);
    if (val !== null && val !== humanOver) {
      return false;
    }
  }

  const allowedNumbers = new Set([
    String(ball.runs),
    String(ball.extras),
    String(Number(ball.runs || 0) + Number(ball.extras || 0)),
    String(ball.over),
    String(humanOver),
    String(ball.ball),
    String(ball.seq),
    String(score.runs),
    String(score.wickets),
    String(score.overs),
  ]);

  const foundNumbers = trimmed.match(/\d+(?:\.\d+)?/g) || [];
  for (const num of foundNumbers) {
    if (!allowedNumbers.has(num)) {
      return false;
    }
  }

  const foundWords = trimmed.match(WORD_NUMBER_REGEX) || [];
  for (const word of foundWords) {
    const numericVal = String(WORD_NUMBERS[word.toLowerCase()]);
    if (!allowedNumbers.has(numericVal)) {
      return false;
    }
  }

  const allowedPlayers = new Set();
  const addTokens = (value) => {
    if (!value) return;
    const textVal = String(value).trim();
    if (!textVal) return;
    allowedPlayers.add(textVal.toLowerCase());
    for (const part of textVal.split(/\s+/)) {
      const cleaned = part.replace(/[^a-z]/gi, '').toLowerCase();
      if (cleaned) allowedPlayers.add(cleaned);
    }
  };
  addTokens(ball.batsman);
  addTokens(ball.bowler);
  if (ball.dismissalText) {
    addTokens(ball.dismissalText);
  }

  for (const playerToken of ALL_PLAYER_TOKENS) {
    const escaped = playerToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    if (regex.test(trimmed) && !allowedPlayers.has(playerToken.toLowerCase())) {
      return false;
    }
  }

  // Reject any unexpected two-word capitalized proper name not in this ball or config venues
  const allowedPhrases = new Set([
    'wankhede stadium',
    'india vs',
    'vs australia',
  ]);
  const pairRegex = /\b([A-Z][a-z]{2,})\s+([A-Z][a-z]{2,})\b/g;
  let pairMatch;
  while ((pairMatch = pairRegex.exec(trimmed)) !== null) {
    const full = `${pairMatch[1]} ${pairMatch[2]}`.toLowerCase();
    if (allowedPhrases.has(full)) continue;
    if (allowedPlayers.has(full)) continue;
    if (
      allowedPlayers.has(pairMatch[1].toLowerCase()) &&
      allowedPlayers.has(pairMatch[2].toLowerCase())
    ) {
      continue;
    }
    return false;
  }

  return true;
}

const DEFAULT_COMMENTARY_TIMEOUT_MS = 8000;
const MAX_CONCURRENT_COMMENTARY_LLM = 2;

let inFlightCommentaryCalls = 0;

/**
 * Read the commentary LLM timeout in milliseconds from COMMENTARY_TIMEOUT_MS (default 8000).
 */
export function getCommentaryTimeoutMs() {
  const parsed = Number(process.env.COMMENTARY_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_COMMENTARY_TIMEOUT_MS;
}

/**
 * Generate one line of commentary (LLM with guardrails, or deterministic template).
 */
export async function generateCommentaryLine(
  ball,
  score,
  {
    llmCall = callLlmJson,
    timeoutMs = getCommentaryTimeoutMs(),
    timestamps = commentaryCallTimestamps,
    viewerCount = getMatchViewerCount(ball.matchId),
  } = {}
) {
  if (viewerCount <= 0) {
    return buildTemplateCommentary(ball);
  }

  if (!canCommentaryUseBudget().allowed) {
    return buildTemplateCommentary(ball);
  }

  if (inFlightCommentaryCalls >= MAX_CONCURRENT_COMMENTARY_LLM) {
    return buildTemplateCommentary(ball);
  }

  if (!canUseCommentaryLlm(ball, Date.now(), timestamps)) {
    return buildTemplateCommentary(ball);
  }

  const systemPrompt = [
    'You are a cricket commentator.',
    'Write ONE short, lively line of commentary (max 20 words) using ONLY the JSON ball facts provided.',
    'Never invent player names, numbers, career stats, records, comparisons, or events.',
    'Reply with JSON only: {"commentary": "..."}.',
  ].join(' ');

  const userPrompt = JSON.stringify({
    batsman: ball.batsman,
    bowler: ball.bowler,
    runs: ball.runs,
    extras: ball.extras,
    isLegal: ball.isLegal,
    isWicket: ball.isWicket,
    ...(ball.dismissalText ? { dismissalText: ball.dismissalText } : {}),
    over: ball.over,
    ball: ball.ball,
    score: {
      runs: score.runs,
      wickets: score.wickets,
      overs: score.overs,
    },
  });

  inFlightCommentaryCalls += 1;
  try {
    const result = await llmCall({
      systemPrompt,
      userPrompt,
      timeoutMs,
      category: 'commentary',
    });
    const line = result?.commentary?.trim();
    if (isCommentaryValid(line, ball, score)) {
      return line;
    }
  } catch (err) {
    if (err?.status === 429) {
      recordLlmError(429, 'commentary');
      return buildTemplateCommentary(ball);
    }
    const isTimeout =
      err?.name === 'AbortError' ||
      /abort|timed?\s*out/i.test(String(err?.message || ''));
    if (isTimeout) {
      console.warn(
        `Commentary LLM timeout after ${timeoutMs}ms (seq ${ball.seq}) — using template`
      );
    } else {
      console.warn(
        `Commentary LLM fallback (seq ${ball.seq}): ${err?.message || 'unknown error'}`
      );
    }
  } finally {
    inFlightCommentaryCalls -= 1;
  }

  return buildTemplateCommentary(ball);
}

/**
 * Generate commentary in the background, save to DB, and broadcast via WS.
 */
export async function generateAndSaveCommentary(ball, score, options = {}) {
  const text = await generateCommentaryLine(ball, score, options);

  await getPool().query(
    `UPDATE balls
     SET commentary = $1
     WHERE match_id = $2 AND seq = $3`,
    [text, ball.matchId, ball.seq]
  );

  matchEvents.emit('commentary', {
    matchId: ball.matchId,
    seq: ball.seq,
    text,
  });

  return text;
}
