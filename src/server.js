import 'dotenv/config';
import http from 'node:http';
import { createApp } from './app.js';
import { initSchema } from './db/pool.js';
import { ensureDemoMatch, startSimulator } from './services/simulator.js';
import { attachWebSocketHub } from './ws/hub.js';

const PORT = process.env.PORT || 3000;

async function start() {
  await initSchema();
  await ensureDemoMatch();
  startSimulator();
  const app = createApp();
  const server = http.createServer(app);
  attachWebSocketHub(server);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Krikbuzz Live listening on http://0.0.0.0:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
