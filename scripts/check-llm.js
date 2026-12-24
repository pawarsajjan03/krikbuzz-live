import 'dotenv/config';

const apiKey = process.env.LLM_API_KEY;
if (!apiKey) {
  console.error('LLM_API_KEY is missing in .env');
  process.exit(1);
}

const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
  headers: { 'x-goog-api-key': apiKey },
});

if (!res.ok) {
  const errText = await res.text();
  console.error(`List models failed: HTTP ${res.status} - ${errText.slice(0, 200)}`);
  process.exit(1);
}

const data = await res.json();
const models = (data.models || [])
  .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
  .map((m) => m.name.replace(/^models\//, ''));

console.log('Available generateContent models:');
for (const name of models) {
  console.log(`- ${name}`);
}
