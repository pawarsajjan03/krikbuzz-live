# Submission Evidence Log

Fill in each table after running the checks against your live Render URL (`https://krikbuzz-live-psdl.onrender.com`) or final release commit.

---

## 1. WebSocket Load Test (50 clients, 20 live balls)

Command: `node scripts/load-test.js wss://krikbuzz-live-psdl.onrender.com`

| Run | Date (UTC) | Commit Hash | Min (ms) | Avg (ms) | Max (ms) | Missed Balls | Duplicates | Notes |
|---|---|---|---|---|---|---|---|---|
| 1 | | | | | | | | |
| 2 | | | | | | | | |
| 3 | | | | | | | | |

*Earlier local reference run (build step 4, localhost): min 2 ms, avg 3.15 ms, max 5 ms, 0 missed, 0 duplicates.*

---

## 2. Contract Check

Command: `npm run check:live -- https://krikbuzz-live-psdl.onrender.com`

| Date (UTC) | Commit Hash | Target URL | Result (`ALL PASSED` / `N FAILED`) | Notes |
|---|---|---|---|---|
| | | https://krikbuzz-live-psdl.onrender.com | | |

---

## 3. AI Evals (20 cases: 8 answerable, 6 unanswerable, 4 injections, 2 chat)

Command: `node scripts/ai-evals.js https://krikbuzz-live-psdl.onrender.com`

| Date (UTC) | Commit Hash | Target URL | Passed / Total | Notes (any 429/503 fallbacks) |
|---|---|---|---|---|
| | | https://krikbuzz-live-psdl.onrender.com | /20 | |

---

## 4. Lighthouse Mobile Audit

Target: Performance >= 90, Accessibility >= 95, Best Practices >= 95 (run in Chrome DevTools -> Lighthouse -> Mobile -> Navigation on the live link or localhost).

| Date (UTC) | Commit Hash | Target URL | Performance | Accessibility | Best Practices | Notes |
|---|---|---|---|---|---|---|
| | | https://krikbuzz-live-psdl.onrender.com | | | | |
