import { WebSocket, WebSocketServer } from 'ws';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { formatBall } from '../services/simulator.js';

const REPLAY_BATCH_SIZE = 500;
const HEARTBEAT_INTERVAL_MS = 30000;
const MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MB backpressure limit

function getPositiveIntEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function parseSince(rawSince) {
  if (typeof rawSince !== 'string' || !/^\d+$/.test(rawSince)) {
    return 0;
  }
  const value = Number(rawSince);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const activeHubs = new Set();

/**
 * Return the total number of WebSocket clients currently watching a match.
 */
export function getMatchViewerCount(matchId) {
  let count = 0;
  for (const hub of activeHubs) {
    count += hub.getViewerCount(matchId);
  }
  return count;
}

/**
 * Attach the WebSocket hub at /ws to an existing Node HTTP server.
 */
export function attachWebSocketHub(httpServer, options = {}) {
  const maxPerIp = options.maxPerIp ?? getPositiveIntEnv('WS_MAX_PER_IP', 100);
  const maxTotal = options.maxTotal ?? getPositiveIntEnv('WS_MAX_TOTAL', 500);

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  const clientsByMatch = new Map();
  const connectionsByIp = new Map();
  let totalConnections = 0;

  function releaseSlot(ip) {
    totalConnections = Math.max(0, totalConnections - 1);
    const count = (connectionsByIp.get(ip) || 0) - 1;
    if (count <= 0) connectionsByIp.delete(ip);
    else connectionsByIp.set(ip, count);
  }

  function addClient(client) {
    let set = clientsByMatch.get(client.matchId);
    if (!set) {
      set = new Set();
      clientsByMatch.set(client.matchId, set);
    }
    set.add(client);
  }

  function removeClient(client) {
    if (client.removed) return;
    client.removed = true;
    releaseSlot(client.ip);

    const set = clientsByMatch.get(client.matchId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) {
      clientsByMatch.delete(client.matchId);
    }
  }

  function sendBall(client, payload, seq) {
    if (seq <= client.lastSentSeq) return;
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (client.ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    client.ws.send(payload);
    client.lastSentSeq = seq;
  }

  const onBall = (ball) => {
    const clients = clientsByMatch.get(ball.matchId);
    if (!clients || clients.size === 0) return;

    const payload = JSON.stringify({ type: 'ball', ...ball });
    for (const client of clients) {
      if (client.replaying) {
        client.buffer.push(ball);
      } else {
        sendBall(client, payload, ball.seq);
      }
    }
  };

  const onLeaderboard = ({ matchId, leaderboard }) => {
    const clients = clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) return;

    const payload = JSON.stringify({ type: 'leaderboard', matchId, leaderboard });
    for (const client of clients) {
      if (
        !client.replaying &&
        client.ws.readyState === WebSocket.OPEN &&
        client.ws.bufferedAmount <= MAX_BUFFERED_BYTES
      ) {
        client.ws.send(payload);
      }
    }
  };

  const onChat = ({ id, matchId, name, text, createdAt }) => {
    const clients = clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) return;

    const payload = JSON.stringify({ type: 'chat', id, name, text, createdAt });
    for (const client of clients) {
      if (
        !client.replaying &&
        client.ws.readyState === WebSocket.OPEN &&
        client.ws.bufferedAmount <= MAX_BUFFERED_BYTES
      ) {
        client.ws.send(payload);
      }
    }
  };

  const onCommentary = ({ matchId, seq, text }) => {
    const clients = clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) return;

    const payload = JSON.stringify({ type: 'commentary', seq, text });
    for (const client of clients) {
      if (
        !client.replaying &&
        client.ws.readyState === WebSocket.OPEN &&
        client.ws.bufferedAmount <= MAX_BUFFERED_BYTES
      ) {
        client.ws.send(payload);
      }
    }
  };

  const onScore = (score) => {
    const clients = clientsByMatch.get(score.matchId);
    if (!clients || clients.size === 0) return;

    const payload = JSON.stringify({ type: 'score', ...score });
    for (const client of clients) {
      if (
        !client.replaying &&
        client.ws.readyState === WebSocket.OPEN &&
        client.ws.bufferedAmount <= MAX_BUFFERED_BYTES
      ) {
        client.ws.send(payload);
      }
    }
  };

  const onSummary = ({ matchId, cycle, innings, highlights }) => {
    const clients = clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) return;

    const payload = JSON.stringify({ type: 'summary', innings, cycle, highlights });
    for (const client of clients) {
      if (
        !client.replaying &&
        client.ws.readyState === WebSocket.OPEN &&
        client.ws.bufferedAmount <= MAX_BUFFERED_BYTES
      ) {
        client.ws.send(payload);
      }
    }
  };

  matchEvents.on('ball', onBall);
  matchEvents.on('score', onScore);
  matchEvents.on('leaderboard', onLeaderboard);
  matchEvents.on('chat', onChat);
  matchEvents.on('commentary', onCommentary);
  matchEvents.on('summary', onSummary);

  const heartbeat = setInterval(() => {
    for (const clients of clientsByMatch.values()) {
      for (const client of clients) {
        if (!client.isAlive) {
          removeClient(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  wss.on('connection', async (ws, req) => {
    const ip = getClientIp(req);
    const ipCount = connectionsByIp.get(ip) || 0;

    if (totalConnections >= maxTotal) {
      ws.close(1013, 'Server at connection limit');
      return;
    }
    if (ipCount >= maxPerIp) {
      ws.close(1013, 'Too many connections from this IP');
      return;
    }

    // Reserve slot immediately before async DB check
    totalConnections += 1;
    connectionsByIp.set(ip, ipCount + 1);
    let slotClaimedByClient = false;

    const releaseReserved = () => {
      if (!slotClaimedByClient) {
        slotClaimedByClient = true;
        releaseSlot(ip);
      }
    };

    const url = new URL(req.url || '/ws', 'http://localhost');
    const matchId = (url.searchParams.get('matchId') || '').trim();
    const since = parseSince(url.searchParams.get('since'));

    if (!matchId) {
      releaseReserved();
      ws.close(4004, 'Unknown matchId');
      return;
    }

    try {
      const matchRes = await getPool().query(
        'SELECT id FROM matches WHERE id = $1',
        [matchId]
      );
      if (matchRes.rowCount === 0) {
        releaseReserved();
        ws.close(4004, 'Unknown matchId');
        return;
      }
    } catch {
      releaseReserved();
      ws.close(1011, 'Failed to validate matchId');
      return;
    }

    if (ws.readyState !== WebSocket.OPEN) {
      releaseReserved();
      return;
    }

    slotClaimedByClient = true;
    const client = {
      ws,
      ip,
      matchId,
      removed: false,
      replaying: true,
      buffer: [],
      lastSentSeq: since,
      isAlive: true,
    };

    addClient(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });
    ws.on('close', () => removeClient(client));
    ws.on('error', () => removeClient(client));

    ws.send(JSON.stringify({ type: 'hello', matchId }));

    try {
      let cursor = since;
      while (ws.readyState === WebSocket.OPEN) {
        const res = await getPool().query(
          `SELECT * FROM balls
           WHERE match_id = $1 AND seq > $2
           ORDER BY seq ASC
           LIMIT $3`,
          [matchId, cursor, REPLAY_BATCH_SIZE]
        );

        if (res.rowCount === 0) break;

        for (const row of res.rows) {
          if (ws.readyState !== WebSocket.OPEN) break;
          const ball = formatBall(row);
          sendBall(client, JSON.stringify({ type: 'ball', ...ball }), ball.seq);
          cursor = ball.seq;
        }

        if (res.rowCount < REPLAY_BATCH_SIZE) break;
      }

      if (ws.readyState === WebSocket.OPEN && client.buffer.length > 0) {
        client.buffer.sort((a, b) => a.seq - b.seq);
        for (const ball of client.buffer) {
          sendBall(client, JSON.stringify({ type: 'ball', ...ball }), ball.seq);
        }
      }
      client.buffer = [];
      client.replaying = false;
    } catch {
      removeClient(client);
      ws.close(1011, 'Replay failed');
    }
  });

  const hubApi = {
    wss,
    getViewerCount(matchId) {
      return clientsByMatch.get(matchId)?.size || 0;
    },
    close() {
      activeHubs.delete(hubApi);
      clearInterval(heartbeat);
      matchEvents.off('ball', onBall);
      matchEvents.off('score', onScore);
      matchEvents.off('leaderboard', onLeaderboard);
      matchEvents.off('chat', onChat);
      matchEvents.off('commentary', onCommentary);
      matchEvents.off('summary', onSummary);
      return new Promise((resolve) => wss.close(resolve));
    },
  };

  activeHubs.add(hubApi);
  return hubApi;
}
