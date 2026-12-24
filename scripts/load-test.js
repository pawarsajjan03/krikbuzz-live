import { WebSocket } from 'ws';

const BASE_WS_URL = process.argv[2] || 'ws://localhost:3000';
const CLIENT_COUNT = 50;
const TARGET_BALLS = 20;
const MAX_ALLOWED_MS = 1000;

function toHttpUrl(wsUrl) {
  return wsUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/+$/, '');
}

function toWsEndpoint(wsUrl, since) {
  const base = wsUrl.replace(/\/+$/, '');
  return `${base}/ws?matchId=demo&since=${since}`;
}

async function main() {
  const httpBase = toHttpUrl(BASE_WS_URL);
  const res = await fetch(`${httpBase}/api/matches/demo/balls?since=0`);
  if (!res.ok) {
    throw new Error(`Failed to fetch latest ball seq: HTTP ${res.status}`);
  }
  const { balls } = await res.json();
  const startSince = balls.length > 0 ? balls[balls.length - 1].seq : 0;

  console.log(`Opening ${CLIENT_COUNT} WebSocket clients on ${BASE_WS_URL} (since=${startSince})...`);

  const endpoint = toWsEndpoint(BASE_WS_URL, startSince);
  const clients = [];
  const perBallTimes = new Map(); // seq -> number[]
  const seenPerClient = Array.from({ length: CLIENT_COUNT }, () => []);
  let duplicates = 0;
  let completed = false;

  await new Promise((resolve, reject) => {
    let connected = 0;

    const checkDone = () => {
      if (completed) return;
      if (perBallTimes.size < TARGET_BALLS) return;

      const sortedSeqs = [...perBallTimes.keys()].sort((a, b) => a - b).slice(0, TARGET_BALLS);
      const allReached = sortedSeqs.every((seq) => perBallTimes.get(seq).length === CLIENT_COUNT);
      if (allReached) {
        completed = true;
        resolve(sortedSeqs);
      }
    };

    for (let i = 0; i < CLIENT_COUNT; i += 1) {
      const ws = new WebSocket(endpoint);
      clients.push(ws);

      ws.on('open', () => {
        connected += 1;
        if (connected === CLIENT_COUNT) {
          console.log(`All ${CLIENT_COUNT} clients connected. Waiting for ${TARGET_BALLS} balls...`);
        }
      });

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== 'ball') return;

        const now = Date.now();
        if (seenPerClient[i].includes(msg.seq)) {
          duplicates += 1;
        }
        seenPerClient[i].push(msg.seq);

        if (perBallTimes.size < TARGET_BALLS || perBallTimes.has(msg.seq)) {
          let times = perBallTimes.get(msg.seq);
          if (!times) {
            times = [];
            perBallTimes.set(msg.seq, times);
          }
          times.push(now);
        }

        checkDone();
      });

      ws.on('error', (err) => {
        if (!completed) reject(err);
      });
    }
  }).then((targetSeqs) => {
    for (const ws of clients) {
      ws.close();
    }

    const fanOutDurations = [];
    let missed = 0;

    for (const seq of targetSeqs) {
      const times = perBallTimes.get(seq);
      const minT = Math.min(...times);
      const maxT = Math.max(...times);
      const spread = maxT - minT;
      fanOutDurations.push(spread);

      for (let i = 0; i < CLIENT_COUNT; i += 1) {
        if (!seenPerClient[i].includes(seq)) {
          missed += 1;
        }
      }
    }

    const minMs = Math.min(...fanOutDurations);
    const maxMs = Math.max(...fanOutDurations);
    const avgMs = Number(
      (fanOutDurations.reduce((a, b) => a + b, 0) / fanOutDurations.length).toFixed(2)
    );

    console.log('\n--- Load Test Results (50 clients, 20 balls) ---');
    console.log(`Per-ball fan-out spread (ms): min=${minMs}, avg=${avgMs}, max=${maxMs}`);
    console.log(`Missed deliveries: ${missed}`);
    console.log(`Duplicate deliveries: ${duplicates}`);

    if (maxMs > MAX_ALLOWED_MS || missed > 0 || duplicates > 0) {
      process.exitCode = 1;
    }
  });
}

main().catch((err) => {
  console.error('Load test failed:', err.message);
  process.exit(1);
});
