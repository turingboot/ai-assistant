# Repository Guidelines

## Project Structure & Module Organization

Application code lives in `src/`, with `src/index.ts` as the entry point. Responsibilities are split across `brain/` (agent and tools), `channel/` (WhatsApp webhooks), `dispatch/` (scheduling and safeguards), `domain/` (catalog, FAQ, and quotes), `db/` (SQLite), and `admin/` (management UI and imports).

Tests in `test/` mirror source areas; cross-cutting scenarios are in `test/e2e/` and concurrency checks in `test/load/`. Utilities belong in `scripts/`, notes in `docs/`, and container configuration at the root. Keep databases and logs under ignored `data/` paths.

## Agent Implementation Principle

**Build agent behavior out of what pi-agent-core (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`) already provides, plus its extension points. Do not hand-roll what pi ships.**

Before writing anything under `src/brain/` — or any cross-cutting logic around a turn — check pi's exports first. In particular:

- **Session and turn loop**: `createAgentSession`, `AgentSession`, `SessionManager`, `SettingsManager`, `ModelRuntime`. Retry and thinking level are settings, not code to write.
- **History**: `SessionManager.appendMessage()` / `buildSessionContext()`. Do not assemble message arrays by hand.
- **Tools**: type them as pi's `ToolDefinition` and declare them with `defineTool` for parameter and detail inference.
- **Skills**: `loadSkillsFromDir`, `stripFrontmatter`, `formatSkillsForPrompt`. Discovery and frontmatter parsing are pi's job.
- **Extensions (the "peripheral plugin" path)**: `InlineExtension`, `createExtensionRuntime`, `wrapRegisteredTool`, and the turn/tool/provider events (`TurnStartEvent`, `ToolCallEvent`, `ToolResultEvent`, `AgentEndEvent`, `BeforeProviderRequestEvent`). Prefer an extension over bespoke wiring when adding cross-cutting behavior.
- **Context sizing**: `estimateTokens`, `calculateContextTokens`, `findCutPoint`, `serializeConversation` are pure functions and are usable without enabling pi's model-calling compaction.

Deviating is allowed when pi's mechanism genuinely does not fit this channel, but the deviation must be commented at the site with what pi does and why it does not apply. The existing example to follow is `src/brain/skills/loader.ts`: discovery uses pi, while delivery goes through the `load_skill` tool because pi hands a skill over as a file path for the model to `read`, and the customer session has no `read` under `noTools: "all"`.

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
