import 'dotenv/config';
import { createApp } from './app.js';
import { initSchema } from './db/pool.js';

const PORT = process.env.PORT || 3000;

async function start() {
  await initSchema();
  const app = createApp();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Krikbuzz Live listening on http://0.0.0.0:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
