import { recordLlmCall, recordLlmError } from './llmBudget.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/**
 * Read LLM provider settings from environment variables.
 */
export function getLlmConfig() {
  return {
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || DEFAULT_MODEL,
    baseUrl: (process.env.LLM_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
  };
}

/**
 * Call the Google AI Studio / Gemini generateContent API expecting JSON output.
 * Enforces an AbortController timeout and never logs secrets.
 */
export async function callLlmJson({
  systemPrompt,
  userPrompt,
  timeoutMs = 3000,
  category = 'other',
  fetchImpl = fetch,
}) {
  const { apiKey, model, baseUrl } = getLlmConfig();
  if (!apiKey) {
    throw new Error('LLM_API_KEY is not configured');
  }

  recordLlmCall(category);

  const endpoint = `${baseUrl}/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPrompt }],
          },
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
        },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      let shortMsg = res.statusText || 'Request failed';
      try {
        const rawErr = await res.text();
        const parsed = JSON.parse(rawErr);
        shortMsg = parsed?.error?.message || rawErr;
      } catch {
        // keep fallback shortMsg
      }
      recordLlmError(res.status, category);
      const err = new Error(`LLM HTTP ${res.status}: ${String(shortMsg).slice(0, 160)}`);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    const content = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof content !== 'string') {
      throw new Error('LLM returned empty content');
    }

    return JSON.parse(content);
  } finally {
    clearTimeout(timer);
  }
}
