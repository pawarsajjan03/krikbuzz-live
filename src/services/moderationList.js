const BLOCKED_WORDS = [
  'fuck',
  'shit',
  'bitch',
  'asshole',
  'bastard',
  'dick',
  'cunt',
  'slut',
  'whore',
  'faggot',
  'nigger',
  'retard',
  'chutiya',
  'madarchod',
  'behenchod',
  'bhosdike',
  'kamina',
  'harami',
  'kill yourself',
  'kys',
];

const BLOCKED_PATTERNS = [
  { regex: /https?:\/\/\S+|www\.\S+/i, reason: 'Links are not allowed in chat' },
  { regex: /(.)\1{9,}/, reason: 'Repeated character spam is not allowed' },
];

/**
 * Fast local moderation check for obvious abuse, slurs, threats, and spam.
 */
export function checkLocalModeration(text) {
  const lower = text.toLowerCase();

  for (const word of BLOCKED_WORDS) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    if (regex.test(lower)) {
      return { allowed: false, reason: 'Abusive or offensive language' };
    }
  }

  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.regex.test(text)) {
      return { allowed: false, reason: pattern.reason };
    }
  }

  return { allowed: true };
}
