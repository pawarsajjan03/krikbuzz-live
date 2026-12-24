# Project Rules — Krikbuzz Live

1. **Never rename endpoints or change response shapes**: The API and WebSocket contract in `SPEC.md` is used by automated tests. Always ask the user before changing any endpoint path, method, or JSON response shape.
2. **Never commit `.env` or secrets**: Keep all API keys, database URLs, and JWT secrets in `.env` (gitignored) and provide `.env.example` with placeholder values only.
3. **Run tests after every change**: Verify unit and contract tests pass after every feature or edit before moving on.
4. **Keep the code simple**: Prefer small, readable modules and minimal dependencies over over-engineering.
