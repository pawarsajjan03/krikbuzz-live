# Krikbuzz Live — Architecture

## 1. System Overview

```mermaid
flowchart LR
  Browser["Browser / Mobile Web UI (public/)"]
  API["Express REST API (src/app.js)"]
  WS["WebSocket Hub (/ws, src/ws/hub.js)"]
  Bus["matchEvents (EventEmitter)"]
  Sim["Demo Simulator (2.5s loop, src/services/simulator.js)"]
  Cleanup["Cleanup Job (10m loop, src/services/cleanup.js)"]
  DB[("PostgreSQL (Neon)")]
  LLM["Gemini API (generateContent)"]

  Browser -->|"REST (auth, matches, balls, scorecard, analysis, predictions, chat, ask)"| API
  Browser <-->|"WS: hello, ball, score, commentary, leaderboard, chat, summary"| WS
  API --> DB
  API -->|"Moderation & Ask fallback"| LLM
  API -->|"chat / ball events"| Bus
  Sim -->|"FOR UPDATE tx (ball + last_seq)"| DB
  Sim -->|"ball, score, commentary, leaderboard, summary"| Bus
  Sim -->|"Async commentary (max 2 in-flight) & summary"| LLM
  Cleanup -->|"Prune old demo balls & chat"| DB
  WS -->|"Batched replay (500/batch)"| DB
  Bus -->|"In-process fan-out"| WS
```

Plain-text fallback:

```text
+------------------------------+
| Browser / Mobile UI (public) |
+--------------+---------------+
               |  REST /api/*         ^  WS /ws (hello, ball, score, commentary,
               v                      |  leaderboard, chat, summary)
+--------------+----------------------+---------------+
|        Node.js HTTP Server (src/server.js)          |
|  +---------------+  +------------+  +------------+  |
|  |  Express API  |  |  WS Hub    |  | Demo Sim   |  |
|  | (auth, match, |  | (replay +  |  | (2.5s loop,|  |
|  | pred, chat,   |  |  live fan- |  |  1/process)|  |
|  | ask)          |  |  out)      |  +-----+------+  |
|  +-------+-------+  +-----+------+        |         |
|          |                ^               |         |
|          +---> matchEvents (EventEmitter)-+         |
|          |                                          |
|          |        Cleanup job (every 10m)           |
+----------+-------------------+----------------------+
           |                   |
           v                   v
  +----------------+   +-------------------+
  | PostgreSQL     |   | Gemini API        |
  | (Neon, SSL)    |   | (generateContent) |
  +----------------+   +-------------------+
```

---

## 2. Data Model & Uniqueness Rules

Schema lives in [src/db/schema.sql](./src/db/schema.sql) and runs idempotently on server startup under a transaction-scoped advisory lock (`pg_advisory_xact_lock(918273)` — safe with Neon's PgBouncer transaction pooler).

- **`users`**: `id` (UUID PK), `email` (`UNIQUE NOT NULL`), `password_hash`, `name`, `role` (`'fan'` | `'admin'`), `created_at`.
  - *Why unique email:* prevents duplicate accounts and maps cleanly to `409 Conflict` on signup.
- **`matches`**: `id` (TEXT PK, e.g. `'demo'`), `title`, `status`, `venue`, `team_a`, `team_b`, `format`, `current_cycle`, `current_innings`, `current_over`, `last_seq`, `created_at`.
  - *Why `last_seq`:* stores the highest ever assigned sequence number per match so `seq` keeps rising even after the cleanup job deletes old balls.
- **`balls`**: `id` (BIGSERIAL PK), `match_id` (FK -> `matches`), `seq`, `cycle`, `innings`, `over`, `ball_in_over`, `batsman`, `non_striker`, `bowler`, `batting_team`, `runs`, `extras`, `is_legal`, `is_wicket`, `dismissed_batsman`, `dismissal_text`, `commentary`, `created_at`.
  - **`UNIQUE (match_id, seq)`**: guarantees strictly ordered, duplicate-free ball history and deterministic `seq > since` replay.
- **`predictions`**: `id` (UUID PK), `user_id` (FK -> `users`), `match_id` (FK -> `matches`), `cycle`, `innings`, `over`, `bucket` (`'0-5'` | `'6-10'` | `'11+'`), `points_awarded` (nullable INT), `created_at`.
  - **`UNIQUE (user_id, match_id, cycle, innings, over)`**: enforces one prediction per fan per over across infinite demo loops (`cycle` increments after innings 2 finishes, while `seq` keeps climbing).
- **`chat_messages`**: `id` (UUID PK), `match_id` (FK -> `matches`), `user_id` (FK -> `users`), `text`, `created_at`, indexed on `(match_id, created_at DESC)`.
- **`innings_summaries`**: `id` (UUID PK), `match_id` (FK -> `matches`), `cycle`, `innings`, `text` (JSON string of 3 highlight lines), `created_at`, **`UNIQUE (match_id, cycle, innings)`** so each completed innings gets exactly one summary.
- **`llm_usage`**: `day` (DATE PK), `total_calls`, `commentary_calls`, `updated_at`. Persists daily UTC LLM counters across restarts so background commentary preserves quota for moderation, Ask, and summaries.

**Single source of truth (`src/services/matchState.js`, `src/services/inningsEngine.js`, & `src/services/scoreboard.js`):** `getCurrentState(matchId)` derives `cycle`, `innings`, `over`, and the scoreboard from the **newest ball** in `balls` (falling back to `matches` only when no balls exist). The pure restart-safe function `deriveInningsState(balls, teams, { target })` rebuilds striker, non-striker, bowler, partnership, dismissed batters, bowler over counts, and innings 2 chase fields (`target`, `requiredRunRate`, `ballsRemaining`, `chaseStatus`) strictly from the ordered balls of the innings — zero match state lives only in memory. Dismissals cover `bowled`, `caught` (including `c & b`), `lbw`, and `run out` (excluded from bowler wickets). Real T20I teams (`India`, `Australia`), venue (`Wankhede Stadium, Mumbai`), and 11-player squads live in `src/config/matchConfig.js` (scores and events are simulated). `isLegacyBall()` treats any ball with `batting_team` null or unconfigured, or with `batsman`, `bowler`, or non-empty `non_striker` outside the current squads, as legacy; legacy innings are closed cleanly into a fresh cycle while `seq` keeps rising. `GET /api/matches`, `GET /api/matches/:id/scorecard`, `GET /api/matches/:id/analysis`, predictions, and `/ask` all share this logic.

---

## 3. Sequence Numbers (`seq`) & Reconnect Replay

### Monotonic, Self-Healing `seq`
Every ball insert locks its `matches` row with `SELECT ... FOR UPDATE` inside a database transaction and computes:

```sql
SELECT GREATEST($2::int, COALESCE(MAX(seq), 0)::int) + 1 AS next_seq
FROM balls
WHERE match_id = $1
```

It saves `next_seq` back to `matches.last_seq` in the same transaction. Two concurrent writers (for example, the demo simulator and an admin calling `/simulate`) serialize on the row lock, so `seq` never repeats, never goes backward, and survives both restarts and cleanup deletions. On startup, `schema.sql` also heals `matches.last_seq` to `GREATEST(last_seq, MAX(balls.seq))`.

### Replay-Then-Live Without Gaps or Duplicates
When a client connects to `/ws?matchId=<id>&since=<seq>`:
1. The server validates `matchId` (closing with `4004` if missing/unknown) and normalizes invalid `since` to `0`.
2. The client is registered immediately in `clientsByMatch` with `replaying = true`, `buffer = []`, and `lastSentSeq = since`.
3. `{"type":"hello","matchId":...}` is sent first.
4. Missed balls (`seq > since`) are read from Postgres in batches of `500` and sent in ascending `seq` order.
5. Any live `'ball'` events arriving during replay are pushed into `client.buffer`.
6. After the final DB batch, `client.buffer` is sorted by `seq` and drained; `sendBall()` drops any `seq <= client.lastSentSeq`, guaranteeing no gaps and no duplicates before `replaying` becomes `false`.
7. Live fan-out serializes each message once per ball and skips clients whose `bufferedAmount` exceeds `1 MB`. A 30s ping/pong heartbeat removes dead sockets.

The UI loads initial context with `GET /api/matches/demo/balls?last=100` (never `?since=0`), opens `/ws` with `since=<highest seq>`, reconnects with exponential backoff (`1s, 2s, 4s, 8s, 10s`), deduplicates by `seq`, and re-fetches `GET /api/matches` on every reconnect.

---

## 4. Prediction Locking & Idempotent Scoring

- **Locking (`POST /api/matches/:id/predictions`):** Inside a `FOR UPDATE` transaction on `matches`, the server calls `getCurrentState()` and `getNextPredictableOver()`. Only the next unstarted over is accepted; past or already-started overs return `400`. During the 20th over (`over` index `19`, `MAX_OVERS = 20`), `POST` returns `409` (`"No more overs in this innings"`) and `GET /predictions/next` returns `{"available": false, "reason": "innings_ending"}`. Duplicate predictions hit the unique index (`23505`) and return `409`.
- **Scoring (`src/services/predictions.js`):** When a 6th legal ball completes an over, `scoreCompletedOver()` runs asynchronously inside a transaction. It sums `runs + extras` (including wides and no-balls), maps to `'0-5'`, `'6-10'`, or `'11+'`, awards `10` (exact), `3` (adjacent neighbour), or `0` otherwise, and updates **only** `WHERE points_awarded IS NULL`. Running it twice is a no-op.
- **Restart recovery:** On startup, `scoreMissedOvers()` finds any complete over (`>= 6` legal balls) that still has unscored predictions and runs `scoreCompletedOver()`.
- **Leaderboard:** Aggregates total points across the match (`SUM(COALESCE(points_awarded, 0))`), sorted by `points DESC` then earliest `created_at ASC` as tie-break, and broadcasts `{"type":"leaderboard", ...}` over WebSockets (never exposing emails or password hashes).

---

## 5. AI Grounding & Guardrails

### Ball Commentary (M6a — `src/services/commentary.js`)
- Runs asynchronously **after** the `"ball"` and `"score"` events are emitted, so it never delays the live feed.
- **Viewer gating & quota (`src/services/llmBudget.js`):** calls the LLM only when at least 1 WebSocket client is connected to that match (`getMatchViewerCount() > 0`). Limits: `COMMENTARY_LLM_PER_MIN` (default `4`, reserving the last 25% for wickets/fours/sixes when `>= 4`), `COMMENTARY_LLM_PER_DAY` (default `300`, persisted in `llm_usage`), and a 70% cap on `LLM_DAILY_SOFT_LIMIT` (default `1000`) to preserve quota for moderation, Ask, and summaries. On HTTP `429`, a 60-second circuit breaker pauses commentary LLM calls with one short log line.
- Timeout: `COMMENTARY_TIMEOUT_MS` (default `8000` ms). Concurrency cap: max `2` in-flight LLM calls at once.
- Prompt contains only that ball's data and the score at that moment; max 20 words; JSON output `{"commentary": "..."}`.
- Guardrails (`commentary.js` + `src/services/aiGuardrails.js`) reject any LLM reply that:
  - is empty or over 20 words,
  - contains any banned real-world reputation/career/history phrase (e.g. `legend`, `record`, `career`, `world-class`, `greatest`, `famous`, `as usual`, `once again`, `T20I wickets`),
  - contains any digit or number/ordinal word (`one`–`twenty`, `fifty`, `hundred`, `first`–`twentieth`) not present in the ball data/score,
  - references `"<ordinal/num> over"` or `"over <num>"` that does not equal `ball.over + 1`,
  - mentions a roster player not involved in that ball or an unexpected two-word proper name.
- On timeout, error, no viewers, breaker open, rate/concurrency cap, or guardrail rejection, the deterministic template (`buildTemplateCommentary`) is saved and broadcast as `{"type":"commentary","seq":N,"text":"..."}`.

### Innings Summary (G2 — `src/services/summary.js`)
- Triggered asynchronously in `simulator.js` when `wickets >= 10`, `legalBalls >= 120` (`MAX_LEGAL_BALLS`), or the innings-2 chase target is reached (`targetReached`).
- Computes facts from Postgres (`runs`, `wickets`, `overs`, `runRate`, `topScorer`, `bestBowler`, `fours`, `sixes`, `highestOver`, `biggestPartnership`).
- Requests exactly 3 short JSON highlights from Gemini (`8000` ms timeout), validates numbers, word-numbers, player names, two-word proper names, and banned phrases (`aiGuardrails.js`) against `facts`, falls back to 3 deterministic template highlights on any failure, inserts with `ON CONFLICT (match_id, cycle, innings) DO NOTHING` (so it is generated and broadcast only once), and emits `{"type":"summary","innings":N,"cycle":C,"highlights":[...]}`.

### Ask the Match (M6b — `src/services/ask.js`)
- Rate limited to 5 questions / 10s per user ID (or IP if anonymous). Works with or without login.
- **Step 0 (out-of-scope refusal via `aiGuardrails.js`):** Questions about careers, rankings, other formats/leagues (`IPL`, `ODI`, `Test`, `World Cup`), past matches, comparisons, opinions, weather, or future predictions return `"I can't answer that from the match data."` immediately without calling the LLM.
- Builds a SQL-backed `facts` object for the current cycle and innings (or explicitly requested innings 1/2).
- **Step 1 (rules first):** Answers common questions (`top scorer`, `most wickets`, `score`, `run rate`, `last ball`, `target`, `who is batting`, `who is bowling`, `fours`, `sixes`) directly from `facts` with zero LLM call.
- **Step 2 (grounded LLM fallback):** Wraps the untrusted question inside `<QUESTION>...</QUESTION>` (stripping closing tags to prevent prompt injection), sends `facts` JSON with a `3000` ms timeout, and checks that every number in the reply appears in `facts`. Any invented number, empty reply, or LLM failure returns `"I can't answer that from the match data."` (`200`).

### SQL-Computed Analysis Charts (`src/services/analysis.js`)
- All charts in `#analysis` (runs per over, worm, run rate / RRR, partnerships, powerplay, milestones) are **computed strictly from SQL rows and pure code** via `GET /api/matches/:id/analysis` (1s in-memory cache), **never by the AI**.
- Extras (wides and no-balls) count once inside the active over and active partnership. Legacy balls (`isLegacyBall()`) are filtered out safely so charts never crash on mixed data.

---

## 6. Rate Limiting & Chat Moderation

- Sliding-window in-memory limiters (`src/services/rateLimit.js`):
  - **Chat:** **5 messages per 10 seconds** per `(userId, matchId)`. Checked **before** moderation so spam never triggers LLM calls. Returns `429` with `Retry-After`.
  - **Ask:** **5 questions per 10 seconds** per user ID (or IP if anonymous). Returns `429` with `Retry-After`.
  - **Auth:** **10 attempts per 15 minutes** per IP and per email (signup counts all attempts; login counts failures only). Returns `429` with `Retry-After`.
  - **WebSocket caps:** `WS_MAX_PER_IP` (default `100`) and `WS_MAX_TOTAL` (default `500`), closing excess sockets with code `1013`.
- Two-layer moderation (`src/services/moderation.js`):
  1. **Local check (`moderationList.js`):** fast word/pattern check for profanity, threats, links, and repeated-character spam.
  2. **LLM check (`3000` ms timeout):** untrusted text placed inside `<CHAT_TEXT>...</CHAT_TEXT>` (closing tags stripped); must return `{"allowed": true|false, "reason": "..."}`. If the LLM fails or times out, allows the message only because layer 1 passed.
- Blocked messages return `422 {"error":"message blocked","reason":"..."}` and are neither saved nor broadcast.
- Frontend renders all chat text with `textContent` / `createTextNode` (never `innerHTML`).

---

## 7. What Breaks First at 100,000 Fans

| Bottleneck | Why It Breaks First | How I Would Fix It |
|---|---|---|
| **Single-process WebSocket fan-out** | One Node.js event loop and OS socket limits cannot hold 100k concurrent TCP/TLS connections or serialize broadcasts without latency spikes and high RAM usage. | Horizontally scale multiple WS gateway instances behind a load balancer and publish match events (`ball`, `score`, `commentary`, `leaderboard`, `chat`) over **Redis pub/sub** (G1). |
| **In-memory state (rate limits & commentary caps)** | Per-process `Map` rate limits and counters stop being global once multiple server instances run. | Move sliding-window rate limits and commentary budget/concurrency locks to **Redis** (`INCR`/Lua scripts). |
| **Database reads on reconnect storms** | If 100k fans reconnect simultaneously after a blip, 100k `LIMIT 500` replay queries will saturate Postgres connections and CPU. | Cache recent balls (e.g. latest 200–500 per match) in **Redis** or CDN/edge cache, add **Postgres read replicas** for historical replay and `/leaderboard`, and keep PgBouncer tuned. |
| **Chat & prediction write spikes** | A wicket or the last second before an over locks triggers massive concurrent `INSERT`s on `predictions` and `chat_messages`. | Buffer chat/prediction writes through a **message queue** (or micro-batch inserts), add per-room chat sharding/slow-mode, and separate write DB connections from read paths. |
| **Single simulator loop & free-tier limits** | One Render free instance sleeps, has limited CPU/RAM, and Gemini free-tier rate limits (`429`/`503`) cannot serve uncached Q&A or chat moderation at scale. | Run the simulator as a **dedicated worker** with leader election, use paid/higher-quota LLM endpoints with caching for repeated `/ask` questions, and upgrade hosting tiers with autoscaling. |

---

## 8. Trade-offs

- **Plain HTML/CSS/JS vs. React/Next.js:** Zero build step and ~120.5 KB raw (~26.7 KB gzipped) CSS+JS kept deployment simple and fast, at the cost of manual DOM wiring (`public/app.js`).
- **In-memory `EventEmitter` vs. Redis pub/sub:** Much simpler to run and test on one free-tier Render service, at the cost of single-instance scaling (G1 not implemented).
- **Native Gemini REST API via `fetch` vs. SDK:** Zero extra dependencies and direct timeout/error control, at the cost of manually keeping the endpoint URL and JSON payload matched to the provider.
- **Fail-open on LLM timeout for chat (after local check):** Keeps chat usable during Gemini `429`/`503` spikes while still blocking obvious abuse and links locally; trade-off is subtle abuse could slip through while the LLM is down.
- **Rule-based `/ask` + strict banned-phrase & number checks:** Guarantees zero hallucinated stats on common questions and blocks career/history claims about real players, at the cost of refusing some creatively phrased questions.
- **Periodic cleanup (newest 3000 demo balls):** Keeps Neon free-tier storage small while keeping `seq` monotonic via `matches.last_seq`, at the cost of losing very old demo ball history.
