import 'dotenv/config';
import http from 'node:http';
import { createApp } from './app.js';
import { closePool, initSchema } from './db/pool.js';
import { startCleanup, stopCleanup } from './services/cleanup.js';
import { loadTodayLlmUsage } from './services/llmBudget.js';
import { scoreMissedOvers } from './services/predictions.js';
import {
  ensureDemoMatch,
  getSimulatorCount,
  startSimulator,
  stopSimulator,
} from './services/simulator.js';
import { attachWebSocketHub } from './ws/hub.js';

const PORT = process.env.PORT || 3000;

async function start() {
  await initSchema();
  await ensureDemoMatch();
  await loadTodayLlmUsage();

  const missedScored = await scoreMissedOvers();
  if (missedScored > 0) {
    console.log(`Scored ${missedScored} missed prediction(s) on startup`);
  }

  startCleanup();
  startSimulator();
  console.log(`Simulators running: ${getSimulatorCount()}`);

  const app = createApp();
  const server = http.createServer(app);
  const hub = attachWebSocketHub(server);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Krikbuzz Live listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = async () => {
    console.log('SIGTERM received: shutting down cleanly...');
    stopSimulator();
    stopCleanup();
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
    await closePool();
    process.exit(0);
  };

  process.once('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
