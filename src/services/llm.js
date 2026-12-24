const DEFAULT_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const DEFAULT_MODEL = 'gemini-2.5-flash';

/**
 * Read LLM provider settings from environment variables.
 */
export function getLlmConfig() {
  return {
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || DEFAULT_MODEL,
    baseUrl: process.env.LLM_BASE_URL || DEFAULT_BASE_URL,
  };
}

/**
 * Call an OpenAI-compatible chat completions endpoint expecting JSON output.
 * Enforces an AbortController timeout and never logs secrets.
 */
export async function callLlmJson({
  systemPrompt,
  userPrompt,
  timeoutMs = 3000,
  fetchImpl = fetch,
}) {
  const { apiKey, model, baseUrl } = getLlmConfig();
  if (!apiKey) {
    throw new Error('LLM_API_KEY is not configured');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`LLM HTTP ${res.status}`);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new Error('LLM returned empty content');
    }

    return JSON.parse(content);
  } finally {
    clearTimeout(timer);
  }
}
