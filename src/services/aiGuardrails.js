/**
 * Shared banned words/phrases and out-of-scope Ask patterns for grounded real-name AI output.
 * Any commentary or innings summary containing a banned phrase falls back to its template.
 * Any Ask question matching an out-of-scope pattern returns ASK_REFUSAL directly.
 */
export const BANNED_AI_PHRASES = [
  'legend',
  'legendary',
  'record',
  'world record',
  'career',
  'world-class',
  'world class',
  'greatest',
  'goat',
  'famous',
  'iconic',
  'historic',
  'as usual',
  'once again',
  'as always',
  'typically',
  't20i wickets',
  't20i runs',
  't20i average',
  't20i strike rate',
  'odi',
  'test match',
  'ipl',
  'world cup',
  'champions trophy',
  'asia cup',
  'icc ranking',
  'ranking',
  'hall of fame',
  'all-time',
  'all time',
  'in history',
  'previously won',
  'superstar',
  'veteran',
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BANNED_PHRASE_REGEXES = BANNED_AI_PHRASES.map(
  (phrase) => new RegExp(`\\b${escapeRegex(phrase)}\\b`, 'i')
);

const OUT_OF_SCOPE_QUESTION_REGEXES = [
  // Careers, lifetime totals, other formats/leagues, rankings
  /\b(career|all[-\s]?time|lifetime|overall\s+stats?|t20i\s+(wickets|runs|average|strike\s+rate|centuries|fifties|stats?)|odi|test\s+(match|wickets|runs|cricket|stats?)|ipl|bbl|psl|cpl|world\s+cup|champions\s+trophy|asia\s+cup|rankings?|ranked|icc\s+rank|hall\s+of\s+fame|centuries\s+has|record\s+at)\b/i,
  // Past matches and historical trivia
  /\b(who\s+won\s+the\s+(19|20)\d{2}|in\s+(19|20)\d{2}|last\s+(year|month|series|world\s+cup|tournament)|previous\s+match|other\s+match|head[-\s]?to[-\s]?head|history\s+of|past\s+matches?)\b/i,
  // Player comparisons and subjective opinions
  /\b(better\s+than|worse\s+than|greater\s+than|compare\s+|greatest\s+of|best\s+(batter|batsman|bowler|player)\s+(ever|in\s+the\s+world)|favorite|opinion\s+on|thoughts\s+on|overrated|underrated|legend|world[-\s]?class)\b/i,
  // Future predictions, weather, external info
  /\b(who\s+will\s+win|going\s+to\s+win|will\s+.+\s+win|predict|forecast|chances?\s+of\s+winning|what\s+will\s+(the\s+)?(final\s+)?score|future\s+score|next\s+match|tomorrow|weather|pitch\s+report)\b/i,
];

/**
 * Return true if text contains any banned real-world reputation/career/history phrase.
 */
export function containsBannedAiPhrase(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return BANNED_PHRASE_REGEXES.some((re) => re.test(text));
}

/**
 * Return true if an Ask question requests careers, rankings, past matches,
 * comparisons, opinions, weather, or future predictions outside this match's facts.
 */
export function isOutOfScopeAskQuestion(question) {
  if (typeof question !== 'string' || !question.trim()) return false;
  return OUT_OF_SCOPE_QUESTION_REGEXES.some((re) => re.test(question));
}
