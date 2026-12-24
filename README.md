# Krikbuzz Live

A real-time mobile-first cricket match centre with live ball-by-ball WebSocket streaming, reconnect replay, over predictions, moderated fan chat, and AI commentary & Q&A.

- **Live URL**: `https://<your-render-service>.onrender.com` *(placeholder — update after Render deploy)*

## Setup & Run

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your values (`DATABASE_URL`, `JWT_SECRET`, `PORT`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`).
3. Create or update the admin user from `.env`:
   ```bash
   npm run seed:admin
   ```
4. Start the server:
   ```bash
   npm start
   ```
5. Run the tests:
   ```bash
   npm test
   ```

## Test Logins

- **Admin**: Configured via `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` after running `npm run seed:admin`. Log in via `POST /api/auth/login`.
- **Fan**: Sign up via `POST /api/auth/signup` with `{ "email": "...", "password": "...", "name": "..." }` (minimum 6-character password), then log in via `POST /api/auth/login`.

## Security Notes

- **Safe chat rendering**: Always render user-submitted chat text using `textContent` (or framework-escaped bindings) — never `innerHTML` — to prevent XSS.

## Documents

- [PROBLEM.md](./PROBLEM.md) — Original problem statement and evaluation checklist
- [SPEC.md](./SPEC.md) — Exact API/WebSocket contract, requirements (M1–M7, G1–G2), and scoring table
- [RULES.md](./RULES.md) — Engineering and repository rules
