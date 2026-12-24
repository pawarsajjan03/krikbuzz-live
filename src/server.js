import 'dotenv/config';
import { createApp } from './app.js';
import { initSchema } from './db/pool.js';

const PORT = process.env.PORT || 3000;

async function start() {
  await initSchema();
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`Krikbuzz Live listening on port ${PORT}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
