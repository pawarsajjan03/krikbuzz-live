# Krikbuzz Live — Specification

## 1. Ground Rules & Submission Constraints

- **Public repository**: All code lives in a public GitHub repository (`https://github.com/pawarsajjan03/krikbuzz-live.git`).
- **No secrets**: Never commit `.env`, API keys, database credentials, or JWT secrets.
- **Live link**: The deployed application must remain live and accessible until **31 January**.
- **Contract stability**: Do not rename endpoints or change required response shapes without explicit approval.

---

## 2. Required API & WebSocket Contract

All authenticated endpoints use `Authorization: Bearer <token>`.

### Health
- `GET /api/health`
  - **Response (`200`)**:
    ```json
    { "status": "ok" }
    ```

### Auth
- `POST /api/auth/signup`
  - **Body**: `{ "email": "...", "password": "...", "name": "..." }`
  - **Response (`201` / `200`)**:
    ```json
    {
      "token": "...",
      "user": { "id": "...", "email": "...", "name": "...", "role": "fan" }
    }
    ```
- `POST /api/auth/login`
  - **Body**: `{ "email": "...", "password": "..." }`
  - **Response (`200`)**:
    ```json
    {
      "token": "...",
      "user": { "id": "...", "email": "...", "name": "...", "role": "fan" }
    }
    ```

### Matches & Live Feed
- `GET /api/matches`
  - **Response (`200`)**:
    ```json
    {
      "matches": [
        {
          "id": "demo",
          "title": "India vs Australia",
          "venue": "Wankhede Stadium, Mumbai",
          "format": "T20I",
          "toss": "India won the toss and chose to bat",
          "status": "live",
          "battingTeam": "India",
          "bowlingTeam": "Australia",
          "striker": { "name": "Abhishek Sharma", "runs": 12, "balls": 8 },
          "nonStriker": { "name": "Sanju Samson", "runs": 5, "balls": 6 },
          "bowler": { "name": "Mitchell Starc", "overs": "1.2", "runs": 10, "wickets": 0 },
          "partnership": { "runs": 17, "balls": 14 },
          "target": null,
          "requiredRunRate": null,
          "ballsRemaining": null,
          "chaseStatus": null,
          "score": {...}
        }
      ]
    }
    ```
- `GET /api/matches/:id/balls?since=<seq>` (optional `&last=<N>`, max `200`)
  - Returns every ball strictly after `seq` in ascending `seq` order. If `last=<N>` is provided, returns only the most recent `N` balls (capped at `200`) in ascending `seq` order.
  - **Response (`200`)**:
    ```json
    { "balls": [ { "seq": 1, "matchId": "demo", "cycle": 1, "innings": 1, "over": 0, "ball": 1, "batsman": "...", "nonStriker": "...", "bowler": "...", "battingTeam": "India", "runs": 0, "extras": 0, "isLegal": true, "isWicket": false, "dismissedBatsman": null, "dismissalText": null, "commentary": "...", "createdAt": "..." } ] }
    ```
- `GET /api/matches/:id/scorecard?innings=<n>&cycle=<c>`
  - Defaults to current `cycle` and `innings` from `getCurrentState`. Returns `{ matchId, cycle, innings, complete, total, batting, yetToBat, bowling, extras, fallOfWickets, currentOver }` (`404` unknown match, `400` invalid params).
- `GET /api/matches/:id/analysis?cycle=<c>&innings=<n>`
  - Defaults to current `cycle` and `innings` from `getCurrentState`; 1 s in-memory cache; `404` unknown match, `400` invalid params. Charts are computed from SQL and code, never by the AI.
  - Returns `{ matchId, cycle, innings, battingTeam, otherTeam, target, complete, total, overs, worm: { selected, other }, rates, partnerships, powerplay, milestones }`. Extras (wides and no-balls) count once inside the active over and active partnership; legacy balls (`batting_team` null/unconfigured or non-squad players) are ignored safely.
- `GET /api/matches/:id/summaries?limit=3`
  - Returns the latest innings summaries (`{ "summaries": [ { "cycle": 1, "innings": 1, "highlights": ["...", "...", "..."], "createdAt": "..." } ] }`, `404` for unknown match).
- `POST /api/matches/:id/simulate` (**Admin only**)
  - Triggers/controls ball simulation for match `:id` (returns `403` for non-admin users).
  - **Response (`200`)**:
    ```json
    { "status": "ok", "ball": { "seq": 1, ... } }
    ```

### WebSocket
- `WS /ws?matchId=<id>&since=<seq>`
  - On connect, replays all stored balls with `seq > since` in order before streaming live balls.
  - Every ball message is JSON with `"type": "ball"` and an increasing integer `"seq"`:
    ```json
    {
      "type": "ball",
      "seq": 12,
      "matchId": "demo",
      "cycle": 1,
      "innings": 1,
      "over": 2,
      "ball": 1,
      "runs": 4,
      "isWicket": false,
      "isLegal": true,
      "commentary": "..."
    }
    ```
  - Server-authoritative scoreboard updates are broadcast after each ball as (existing fields preserved, crease fields added):
    ```json
    {
      "type": "score",
      "matchId": "demo",
      "cycle": 1,
      "innings": 1,
      "over": 2,
      "runs": 24,
      "wickets": 1,
      "overs": "2.1",
      "runRate": 11.08,
      "legalBalls": 13,
      "title": "India vs Australia",
      "venue": "Wankhede Stadium, Mumbai",
      "format": "T20I",
      "battingTeam": "India",
      "bowlingTeam": "Australia",
      "striker": { "name": "Abhishek Sharma", "runs": 12, "balls": 7 },
      "nonStriker": { "name": "Tilak Varma", "runs": 6, "balls": 4 },
      "bowler": { "name": "Pat Cummins", "overs": "0.1", "runs": 4, "wickets": 0 },
      "partnership": { "runs": 10, "balls": 5 },
      "target": null,
      "requiredRunRate": null,
      "ballsRemaining": null,
      "chaseStatus": null
    }
    ```
  - Other server-emitted WebSocket message types (additive, do not change `"ball"` or its `seq`):
    - `{"type":"hello","matchId":"demo"}`
    - `{"type":"commentary","seq":12,"text":"..."}`
    - `{"type":"leaderboard","matchId":"demo","leaderboard":[...]}`
    - `{"type":"chat","id":"...","name":"...","text":"...","createdAt":"..."}`
  - When an innings ends, an AI innings summary with 3 grounded highlights is broadcast as:
    ```json
    {
      "type": "summary",
      "innings": 1,
      "cycle": 1,
      "highlights": ["...", "...", "..."]
    }
    ```

### Predictions & Leaderboard
- `POST /api/matches/:id/predictions` (Authenticated)
  - **Body**: `{ "innings": 1, "over": 3, "bucket": "0-5" | "6-10" | "11+" }`
  - Locked once the target over starts; max one prediction per fan per match/innings/over.
  - **Response (`201` / `200`)**:
    ```json
    { "prediction": { "id": "...", "innings": 1, "over": 3, "bucket": "6-10" } }
    ```
- `GET /api/matches/:id/predictions/next` (Authenticated)
  - Returns the next unstarted over `{ "innings": 1, "over": 3, "cycle": 1, "locked": false, "prediction": null | { "id": "...", "bucket": "...", "innings": 1, "over": 3, "cycle": 1 } }`, or `{ "available": false, "reason": "innings_ending" }` during the 20th over.
- `GET /api/matches/:id/predictions/mine` (Authenticated)
  - Returns `{ "predictions": [ { "id": "...", "cycle": 1, "innings": 1, "over": 2, "bucket": "6-10", "points_awarded": 10, "createdAt": "..." } ] }`.
- `GET /api/matches/:id/leaderboard`
  - **Response (`200`)**:
    ```json
    { "leaderboard": [ { "rank": 1, "name": "...", "points": 13, "predictions": 2 } ] }
    ```

### Fan Chat & AI Q&A
- `GET /api/matches/:id/chat?limit=50` (max `100`)
  - **Response (`200`)**:
    ```json
    { "messages": [ { "id": "...", "name": "...", "text": "...", "createdAt": "..." } ] }
    ```
- `POST /api/matches/:id/chat` (Authenticated)
  - **Body**: `{ "text": "..." }`
  - Rate limited to **5 messages per 10 seconds** per user.
  - AI moderation blocks abusive content with **HTTP `422`**.
  - **Response (`201` / `200`)**:
    ```json
    { "message": { "id": "...", "userId": "...", "name": "...", "text": "...", "createdAt": "..." } }
    ```
- `POST /api/matches/:id/ask`
  - **Body**: `{ "question": "..." }`
  - Grounded strictly in stored match data; refuses what the data cannot answer.
  - **Response (`200`)**:
    ```json
    { "answer": "..." }
    ```

---

## 3. Core Requirements

### Mandatory (M1–M7)
- **M1 Auth and roles**: Sign up and log in; `fan` and `admin` roles enforced on the server.
- **M2 Live feed**: Every delivery stored with a sequence number; scoreboard with runs, wickets, overs (legal balls only), and run rate, accurate to the ball. Always-live `demo` match (at least 1 ball every 3 seconds, looping forever).
- **M3 Realtime**: WebSocket fan-out to every fan of a match within 1 second; a reconnecting client sends its last `seq` and receives every missed ball in order before live ones.
- **M4 Predictions**: Before each over, fans predict the runs bucket (`0-5`, `6-10`, `11+`) for the next over. Locked when the over starts, one prediction per fan per over, scored after the over (**10 points** for exact bucket, **3 points** for adjacent bucket), live leaderboard.
- **M5 Fan chat**: Realtime chat per match, rate limit (5 messages per 10 seconds), and AI moderation that blocks abuse (HTTP `422`).
- **M6 AI**:
  - **(a)** One line of AI commentary per ball, generated from ball data only, never blocking the live feed.
  - **(b)** "Ask the match" answers questions (e.g. "who is the top scorer?") from stored data only, never inventing numbers, and refusing what the data cannot answer.
- **M7 Product quality**: Responsive mobile-first UI, loading/empty/error states, keyboard and screen-reader basics.

### Good to Have (G1–G2)
- **G1**: Scale the WebSocket hub across 2 instances with Redis pub/sub.
- **G2**: AI innings summary with 3 highlights when an innings ends.

### Bonus
- Push notifications for wickets.
- PWA that works offline for the scorecard.
- Voice "Ask the match".

---

## 4. Evaluation & Scoring Table

| Area | What is evaluated | Points |
|---|---|---|
| Auth and roles | Secure auth, roles on the server | 10 |
| Live feed and data model | Sequenced balls, replay, correct scorecard | 12 |
| Realtime | 50 clients on live link, every ball to every client within 1 s; reconnect replay | 20 |
| Predictions and leaderboard | Locking, scoring, no double predictions | 15 |
| Fan chat | Realtime, rate limit, AI moderation | 10 |
| AI features | Grounded commentary and answers, guardrails | 18 |
| Engineering | Contract tests, unit tests, docs, commits, UX | 15 |
| Bonus | Any bonus feature, working live | +30 |
