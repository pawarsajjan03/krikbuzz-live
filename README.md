> **Draft status:** To be reviewed by the author before final submission.

# Krikbuzz Live

Krikbuzz Live is a mobile-first, real-time cricket match centre. An always-live simulated T20 match (**Bhopal Blazers vs Jaipur Thunder**, match id `demo`) delivers a ball every 2.5 seconds over WebSockets with reconnect replay, server-authoritative scoring, realistic batting and bowling rules, over-by-over predictions with a live leaderboard, rate-limited AI-moderated fan chat, non-blocking AI commentary, and grounded "Ask the match" Q&A.

- **Live link:** https://krikbuzz-live-psdl.onrender.com
- **Repository:** https://github.com/pawarsajjan03/krikbuzz-live

---

## Tech Stack

- **Runtime & HTTP:** Node.js (`>=22.0.0`, ES modules), Express 4
- **Realtime:** `ws` WebSocket hub attached to the same HTTP server at `/ws`
- **Database:** PostgreSQL (Neon) via `pg` with SSL (`sslmode=verify-full`)
- **Auth:** `jsonwebtoken` (Bearer JWT) and `bcryptjs`
- **AI Provider:** Google AI Studio / Gemini REST API (`generateContent`, JSON output) via native `fetch`
- **Frontend:** Plain HTML, CSS, and vanilla JavaScript in `public/` (no build step, no external CDN, inline SVG icons)
- **Tests:** Node built-in `node:test` + `node:assert` (`77` tests across `21` suites)

---

## Run Locally

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your values (never commit `.env`):
   ```bash
   cp .env.example .env
   ```
3. *(Optional)* Seed the throwaway judge accounts or your own admin user:
   ```bash
   npm run seed:judges
   npm run seed:admin
   ```
4. Start the server (auto-runs `src/db/schema.sql`, seeds `demo`, scores missed overs, starts cleanup and the single simulator loop):
   ```bash
   npm start
   ```
5. Run the automated test suite:
   ```bash
   npm test
   ```
6. *(Optional)* Run the 50-client WebSocket load test against a running server:
   ```bash
   node scripts/load-test.js ws://localhost:3000
   ```
   Local run result recorded during build step 4: 50 clients, 20 live balls, fan-out spread `min=2ms, avg=3.15ms, max=5ms`, `0` missed, `0` duplicates.

---

## Verify the Live Link

Run the required-contract check against localhost or the deployed Render URL:

```bash
npm run check:live
npm run check:live -- https://krikbuzz-live-psdl.onrender.com
```

The script checks health, auth, matches, ball replay (`GET` and `WS`), predictions, leaderboard, chat rate limit/moderation, Ask the match, and admin-only `/simulate`, prints `PASS` or `FAIL` for each item, never prints tokens or passwords, and deletes its temporary `@test.invalid` user afterward.

---

## Test Logins

These are throwaway demo accounts created by `npm run seed:judges` (not personal accounts). Run `npm run seed:judges` against your database before using them:

| Role | Email | Password | Notes |
|---|---|---|---|
| Fan | `judge-fan@krikbuzz.test` | `JudgeFan123!` | Can predict, chat, and receives `403` on `/simulate` |
| Admin | `judge-admin@krikbuzz.test` | `JudgeAdmin123!` | Can call `POST /api/matches/demo/simulate` |

*(You can override these passwords with `JUDGE_FAN_PASSWORD` and `JUDGE_ADMIN_PASSWORD` when running the seed script. Anyone can also register a new fan via the UI or `POST /api/auth/signup`.)*

---

## Environment Variables

Copy from [`.env.example`](./.env.example). No real values are stored in the repository.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (Neon pooler URL with SSL). |
| `JWT_SECRET` | Secret key used to sign and verify Bearer JWT tokens. |
| `PORT` | HTTP/WebSocket port (defaults to `3000`; set automatically on Render). |
| `ADMIN_EMAIL` | Email used by `npm run seed:admin` to create/promote an admin account. |
| `ADMIN_PASSWORD` | Password used by `npm run seed:admin` (min 6 chars). |
| `LLM_API_KEY` | API key for the Gemini `generateContent` endpoint. |
| `LLM_MODEL` | Gemini model name (defaults to `gemini-3.5-flash-lite`). |
| `LLM_BASE_URL` | Optional base URL override for the Gemini models API. |
| `COMMENTARY_LLM_PER_MIN` | Max AI commentary LLM calls per minute (defaults to `4`). |
| `COMMENTARY_LLM_PER_DAY` | Max AI commentary LLM calls per UTC day, persisted in Postgres (defaults to `300`). |
| `LLM_DAILY_SOFT_LIMIT` | Total daily LLM soft cap; commentary stops at 70% to reserve quota for moderation, Ask, and summaries (defaults to `1000`). |
| `COMMENTARY_TIMEOUT_MS` | Timeout in ms for background commentary LLM calls (defaults to `8000`). |
| `WS_MAX_PER_IP` | Max concurrent WebSocket connections per IP (defaults to `100`). |
| `WS_MAX_TOTAL` | Max total concurrent WebSocket connections (defaults to `500`). |

---

## API & WebSocket Contract

All authenticated routes expect `Authorization: Bearer <token>`.

### REST Endpoints

| Method & Path | Auth | Request / Query | Response |
|---|---|---|---|
| `GET /api/health` | Public | — | `200 { "status": "ok" }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` | `201 { token, user }` (`400` invalid, `409` duplicate) |
| `POST /api/auth/login` | Public | `{ email, password }` | `200 { token, user }` (`400` invalid, `401` wrong login) |
| `GET /api/matches` | Public | — | `200 { matches: [{ id, title, venue, format, toss, status, currentCycle, currentInnings, currentOver, battingTeam, bowlingTeam, striker, nonStriker, bowler, partnership, target, requiredRunRate, ballsRemaining, chaseStatus, lastResult, score }] }` |
| `GET /api/matches/:id/balls` | Public | `?since=<seq>` (default `0`), optional `&last=<N>` (max `200`) | `200 { balls: [...] }` in ascending `seq` order (`404` unknown match) |
| `GET /api/matches/:id/scorecard` | Public | optional `?innings=<1\|2>&cycle=<N>` | `200 { matchId, cycle, innings, complete, total, batting, yetToBat, bowling, extras, fallOfWickets, currentOver }` (1s cache) |
| `GET /api/matches/:id/analysis` | Public | optional `?cycle=<N>&innings=<1\|2>` | `200 { matchId, cycle, innings, battingTeam, otherTeam, target, complete, total, overs, worm, rates, partnerships, powerplay, milestones }` (1s cache; charts are computed from SQL, never by the AI) |
| `GET /api/matches/:id/summaries` | Public | `?limit=3` (max `20`) | `200 { summaries: [{ cycle, innings, highlights, createdAt }] }` (`404` unknown match) |
| `GET /api/admin/llm-status` | Admin | — | `200 { day, callsToday, limits, breakerOpen, breakerUntil, lastErrorStatus }` (no secrets) |
| `POST /api/matches/:id/simulate` | Admin | — | `200 { status: "ok", ball }` (`401` no token, `403` fan, `404` unknown match) |
| `POST /api/matches/:id/predictions` | User | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`) | `201 { prediction }` (`400` locked/invalid, `409` duplicate or no more overs) |
| `GET /api/matches/:id/predictions/next` | User | — | `200 { innings, over, cycle, locked: false, prediction }` or `{ available: false, reason: "innings_ending" }` |
| `GET /api/matches/:id/predictions/mine` | User | — | `200 { predictions: [...] }` (latest 20) |
| `GET /api/matches/:id/leaderboard` | Public | — | `200 { leaderboard: [{ rank, name, points, predictions }] }` (`404` unknown match) |
| `GET /api/matches/:id/chat` | Public | `?limit=50` (max `100`) | `200 { messages: [{ id, name, text, createdAt }] }` oldest first |
| `POST /api/matches/:id/chat` | User | `{ text }` (1–300 chars) | `201 { message }` (`422` blocked, `429` rate limit with `Retry-After`) |
| `POST /api/matches/:id/ask` | Optional | `{ question }` (1–300 chars) | `200 { answer }` (`429` rate limit, `404` unknown match) |

### WebSocket Messages (`/ws?matchId=<id>&since=<seq>`)

Unknown `matchId` closes with code `4004`. Invalid or missing `since` defaults to `0`.

| `type` | Payload Fields | Purpose |
|---|---|---|
| `hello` | `type, matchId` | Sent immediately after connection is validated. |
| `ball` | `type, seq, matchId, cycle, innings, over, ball, batsman, nonStriker, bowler, battingTeam, runs, extras, isLegal, isWicket, dismissedBatsman, dismissalText, commentary, createdAt` | Replayed missed balls (`seq > since`) and live deliveries. |
| `score` | `type, matchId, cycle, innings, over, runs, wickets, overs, runRate, legalBalls, title, venue, format, battingTeam, bowlingTeam, striker, nonStriker, bowler, partnership, target, requiredRunRate, ballsRemaining, chaseStatus, lastResult` | Server-authoritative scoreboard, crease, and innings-2 chase update broadcast right after each `ball`. |
| `commentary` | `type, seq, text` | Background AI or template commentary line attached to a ball by `seq`. |
| `leaderboard` | `type, matchId, leaderboard` | Updated standings broadcast after an over finishes and is scored. |
| `chat` | `type, id, name, text, createdAt` | Approved fan chat message broadcast (never includes email). |
| `summary` | `type, innings, cycle, highlights` | 3-highlight AI (or template fallback) summary when an innings ends. |

---

## Feature Status

| Area | Status | Honest Summary |
|---|---|---|
| **M1** Auth & roles | Done | Signup/login with `bcryptjs` + JWT Bearer tokens; `fan`/`admin` enforced server-side (`401`/`403`). |
| **M2** Live feed & simulator | Done | Always-live `demo` match (2.5s tick, `MAX_OVERS = 20`, infinite cycles), monotonic `last_seq` with `GREATEST(...) + 1` self-healing, legal-ball scoreboard, and full batting/bowling `/scorecard`. |
| **M3** Realtime & replay | Done | `/ws` hub with batched replay (`500` rows/batch), live-event buffering during replay, dedupe, ping/pong heartbeat, and 50-client load test script. |
| **M4** Predictions & leaderboard | Done | Cycle-aware unique rule, `FOR UPDATE` lock check, last-over `409` guard, idempotent `10`/`3`/`0` scoring (including wides/no-balls), startup `scoreMissedOvers()`, live WS leaderboard. |
| **M5** Fan chat | Done | Realtime WS chat, 5 msgs / 10s sliding-window rate limit (`429`), two-layer local + Gemini moderation (`422`), `textContent`-only UI rendering. |
| **M6** AI features | Done | Non-blocking commentary (8s timeout, max 2 concurrent, budget/priority, digit + word-number + over guardrails, template fallback) and grounded `/ask` (rules first, facts JSON, number check, refusal). |
| **M7** Product quality | Done | Mobile-first dark/light UI in `public/`, bottom mobile tabs, desktop 2-column grid, `<dialog>` auth modal, skeletons, empty/error states, `aria-live`, keyboard focus, reduced motion, 47.9 KB CSS+JS. |
| **G1** Redis / 2 WS instances | Not done | Single-process in-memory `EventEmitter` and WS client map only; no Redis pub/sub or multi-instance setup. |
| **G2** AI innings summary | Done | Generates 3 grounded highlights in background (`innings_summaries`, unique per cycle/innings, 8s timeout, guardrails + template fallback), served at `/summaries` and broadcast via WS `type: "summary"`. |
| **Bonus** Push notifications | Partial | Client-only **Wicket alerts** toggle in the account menu notifies while the app stays open in the background (`registration.showNotification`, silent by default, optional vibrate on mobile); real server-side Web Push is not done. |
| **Bonus** Offline PWA | Done | Installable `manifest.webmanifest` + `/sw.js` (versioned static shell cache, network-first HTML, never caches `/api` or `/ws`) and offline scorecard from `localStorage`. |
| **Bonus** Voice "Ask the match" | Done | Built-in Web Speech API microphone button (shown only if supported), listening state, error handling, and optional `speechSynthesis` read-aloud toggle (off by default). |

---

## Known Limits

- **Single server instance:** WebSocket fan-out, rate-limit windows, and commentary concurrency/budget counters live in process memory.
- **Render free tier cold starts:** The free web service can sleep when idle, delaying the first request and temporarily pausing the `demo` simulator (it resumes from the last saved ball on restart and scores any missed overs).
- **Gemini free-tier quota / spikes:** Under `429` or `503` responses from Gemini, commentary falls back to deterministic templates, chat moderation falls back to the local word/pattern list, and `/ask` falls back to rule-based answers or the standard refusal.
- **Simulated feed:** Fictional teams, players, venue, and deliveries are generated from `src/config/matchConfig.js` and `src/services/inningsEngine.js` (match id remains `demo`); real live match feeds are not connected.
- **Cleanup retention:** Every 10 minutes, old `demo` balls beyond the newest `3000` (excluding overs with unscored predictions) and chat messages beyond `500` per match are deleted; very old reconnecting clients receive all remaining kept balls.

---

## Security Notes

- **Safe chat rendering:** Always render user-submitted chat text using `textContent` or `createTextNode` (never `innerHTML`) to prevent XSS.
- **Secrets hygiene:** `.env` is gitignored and never committed; `.env.example` contains placeholders only.

---

## AI Usage Log

| Area | How AI Was Used | Human Review Needed |
|---|---|---|
| Planning & spec review | Breaking `PROBLEM.md` into build steps, drafting `SPEC.md`, `RULES.md`, and `ARCHITECTURE.md` | Verify all contract paths and scoring notes match the evaluation page. |
| Code & test generation | Scaffolding Express routes, SQL schema, `ws` hub, services, `public/` UI, and `node:test` suites via Antigravity | Review auth, transaction locking, and UI accessibility on a real phone. |
| Runtime: Commentary (M6a) | Gemini (`gemini-3.5-flash-lite`) generates one line from ball JSON only when at least 1 WS viewer is connected; capped at 4/min, 300/day, 70% of daily soft limit, with a 60s HTTP 429 circuit breaker and template fallback | Check prompt wording and template variety if you switch models. |
| Runtime: Moderation (M5) | Gemini classifies `<CHAT_TEXT>` JSON after local word/pattern checks | Review the local word list in `src/services/moderationList.js` for your audience. |
| Runtime: Ask the match (M6b) | Gemini answers unmatched questions strictly from SQL-built `facts` JSON | Spot-check edge-case phrasings that should hit rules vs. refusal. |

---

## Documents

- [PROBLEM.md](./PROBLEM.md) — Original problem statement and evaluation checklist
- [SPEC.md](./SPEC.md) — Exact API/WebSocket contract, requirements (M1–M7, G1–G2), and scoring table
- [ARCHITECTURE.md](./ARCHITECTURE.md) — System diagram, data model, replay/locking/AI design, scaling analysis, and trade-offs
- [RULES.md](./RULES.md) — Engineering and repository rules
