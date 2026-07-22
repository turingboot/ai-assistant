# Repository Guidelines

## Project Structure & Module Organization

Application code lives in `src/`, with `src/index.ts` as the entry point. Responsibilities are split across `brain/` (agent and tools), `channel/` (WhatsApp webhooks), `dispatch/` (scheduling and safeguards), `domain/` (catalog, FAQ, and quotes), `db/` (SQLite), and `admin/` (management UI and imports).

Tests in `test/` mirror source areas; cross-cutting scenarios are in `test/e2e/` and concurrency checks in `test/load/`. Utilities belong in `scripts/`, notes in `docs/`, and container configuration at the root. Keep databases and logs under ignored `data/` paths.

## Build, Test, and Development Commands

- `npm ci`: install locked dependencies (Node.js 22+).
- `npm run dev`: start the service with automatic restart.
- `npm run typecheck` or `npm run build`: validate TypeScript without emitting files.
- `npm test`: run the complete Vitest suite.
- `npm run test:watch`: rerun affected tests during development.
- `npx tsx scripts/seed.ts [database-path]`: seed a local SQLite database.
- `docker compose up -d --build`: build and launch the stack.

## Coding Style & Naming Conventions

Use TypeScript ES modules with two-space indentation, double quotes, semicolons, and trailing commas. NodeNext relative imports must include the emitted `.js` suffix, for example `./config.js`. Use explicit types at module boundaries and preserve strict `tsconfig.json` checks. Use `camelCase` for functions and variables, `PascalCase` for types/interfaces, and descriptive filenames such as `priceLint.ts`. Keep domain calculations deterministic.

## Testing Guidelines

Name Vitest files `*.test.ts` and place them in the matching `test/` area. Cover success, boundary, and failure paths; add regression tests for webhook, dispatch, and agent changes. No numeric coverage threshold is configured. Run `npm test` and `npm run typecheck` before a pull request. Provider-backed adversarial tests require `.env` credentials and do not replace deterministic tests.

## Commit & Pull Request Guidelines

Recent subjects are short and outcome-focused, often prefixed with a scope or task ID: `docs: ...`, `admin: ...`, or `T10: ...`. Keep commits cohesive. Pull requests should explain behavior changes, list verification commands, link the relevant issue/task, and call out schema or environment changes. Include screenshots for `src/admin/` UI changes.

## Security & Configuration

Copy `.env.example` to `.env`. Never commit API keys, WhatsApp tokens, app secrets, customer data, SQLite files, or logs. Preserve webhook signature verification and the documented always-200 response after a valid signature; changing these invariants requires targeted tests and an architecture note.
