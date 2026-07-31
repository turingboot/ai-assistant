# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

WhatsApp e-commerce sales/support agent. Single TypeScript service: Hono HTTP server + pi-agent-core brain + PostgreSQL/pgvector. Requirements live in `docs/SPEC.md` (the single source of FR/AC numbering); coding style, commit, and PR conventions live in `AGENTS.md`.

## Commands

```bash
npm ci                      # Node.js 22+
npm run dev                 # watch mode (tsx)
npm run typecheck           # tsc --noEmit; `npm run build` is the same command
npm test                    # full Vitest suite
npx vitest run test/dispatch/dispatcher.test.ts       # single file
npx vitest run test/dispatch -t "零串线"               # single case by name
npm run db:seed             # load db/seed-data.sql (idempotent; FORCE_SEED=1 to re-import)
npx tsx scripts/chat-cli.ts # talk to the brain without WhatsApp
npx tsx scripts/fake-webhook.ts                       # POST a signed webhook payload locally
npm run deploy:local        # docker compose: postgres(pgvector) + assistant
```

`scripts/deploy-local.sh` is the Docker entry point (`--reset`, `--force-seed`, `--logs`, `--status`, `--down`, `--edge`); the `deploy:local:*` npm scripts wrap its flags. Configuration has one source: the repo-root `.env`, read both by compose interpolation and by the container's `env_file`. (`npm run db:dump` is broken — it points at a `scripts/dump-seed.ts` that does not exist.)

**Tests need a live PostgreSQL.** `test/helpers/postgres.ts` reads `DATABASE_URL` and creates a private schema per test file, applying `db/migrations/*.sql` into it. Brain tests do not need a model credential — `test/helpers/fauxModel.ts` scripts deterministic turns on pi-ai's `fauxProvider`.

**The suite is not green, and that predates any change you make.** ~147 tests across 14 files fail, and `npm run typecheck` reports ~181 errors of which only one (`src/domain/documentFacts.ts:289`) is in `src/`. Nearly all of it is one unfinished piece of the PostgreSQL migration: tests still call the now-`async` repositories synchronously, so they assert against a `Promise` (`expected Promise{…} to have property 'length'`). Get a baseline before and after your edit rather than reading a red suite as your regression — and note the suite hits a real database, so the failing-file count drifts run to run. These files are currently green and cover the brain, dispatch, and channel layers: `test/brain/{agent,skills,history,context-window}`, `test/dispatch/*`, `test/channel/sender`, `test/config`.

`MODEL` is **required** and written `provider/model-id`, split on the first slash only; a bare `qwen3-32b` is read as belonging to the configured OpenAI-compatible endpoint. There is deliberately no default — the model id on a self-hosted endpoint cannot be guessed. Model tier matters and is not enforced in code: a small/flash-tier model measurably stops following language switches after Chinese history where a larger one does not. See `docs/SKILLS-TOOLS-ROUTING.md` and the Model providers section below.

## Request path

One inbound message crosses five layers, in this order:

1. **`src/app.ts`** — size cap → `app_secret` presence → signature verification (before parsing) → parse → wamid dedup → async dispatch → `200`. **After a valid signature this handler always returns 200**, swallowing downstream errors: a non-200 makes Meta retry for up to 7 days. Dedup is two-layer — in-memory `channel/dedup.ts` plus a `UNIQUE` wamid in the `messages` table that survives restarts.
2. **`src/dispatch/dispatcher.ts`** — per-customer debounce and message merging (2.5 s), a global `PQueue` (`maxConcurrentTurns`, default 5), and an LRU of live `AgentSession`s keyed by `wa_id` (200 entries, 2-hour idle eviction). A customer whose turn is already running gets `session.followUp()` instead of a second turn. Discipline mirrors hermes' `gateway/platforms/base.py`; hermes is a **correctness reference only**, no vendored code.
3. **`src/brain/`** — the pi `AgentSession`. See below.
4. **`src/dispatch/priceLint.ts`** — scans the generated reply and blocks any currency-tagged amount that did not come from this turn's `get_quote` output (plus shipping-policy amounts authorized by other tool output). A block is **not** silent: `recoverBlockedPriceReply` in `runtime.ts` asks the model to rewrite twice, and only if both rewrites still fail the lint does the customer get a deterministic, fact-free clarification and a human escalation get raised. False positives therefore cost a real turn, and false negatives leak an unverified price — both are severe.
5. **`src/channel/sender.ts`** — 23.5-hour customer-service window guard, then length chunking. Read receipt and typing indicator ride along in one request.

`src/runtime.ts` wires all of it together and owns `brainFor(waId)`; `src/index.ts` only loads config, resolves the model, and serves.

## The brain

`src/brain/agent.ts` builds one pi `AgentSession` per `wa_id`, deliberately stripped down:

- `noTools: "all"` kills every built-in tool, then an explicit whitelist re-admits only the 7 custom tools in `src/brain/tools/index.ts` (`load_skill`, `search_products`, `get_product_details`, `lookup_verified_fact`, `retrieve_knowledge`, `escalate_to_human`, `get_quote`).
- `DefaultResourceLoader` is given empty `skillsOverride` / `promptsOverride` / `agentsFilesOverride` so the machine's own `AGENTS.md` and `~/.pi` skills never leak into a customer session. The system prompt is supplied wholesale by `src/brain/prompt.ts`.
- `SessionManager.inMemory()` — pi writes nothing to disk. The durable record is the PostgreSQL `messages` table, replayed into a fresh session via `initialHistory`.
- `compaction: { enabled: false }` — instead, `runtime.ts` rebuilds the session from durable history once `conversationMessageCount` crosses `CONTEXT_MESSAGE_LIMIT`, so the rolling boundary is always original customer/assistant text and never a model summary.
- Retry is configuration, not code: `SettingsManager.inMemory({ retry: { maxRetries: 2 } })`.

**Reply strategy is not code.** Playbooks live in `src/brain/skills/*/SKILL.md` and reach the model through the `load_skill` tool. Changing how the bot sells, phrases, or paces a reply should touch a `SKILL.md` or `prompt.ts` — not `runtime.ts`.

`src/brain/skills/loader.ts` is the reference example of the implementation principle in `AGENTS.md`: discovery and frontmatter parsing come from pi (`loadSkillsFromDir`, `stripFrontmatter`), while delivery is local because pi hands a skill over as a file path for the model to `read`, and this session has no `read`.

## Model providers

There is no hand-rolled provider layer, and there must not be one. `src/brain/model.ts` is the single entry point: `resolveModel()` calls `ModelRuntime.create()`, registers a configured endpoint if there is one, resolves `provider/model-id` through `getModel()`, and raises an error listing `getProviders()` when it misses. Use it from scripts too, so debug tooling and the server agree on model spelling and credential source.

**Two ways to name a model, and the first is preferred.**

1. **A provider pi already ships** (~36 of them: `openrouter`, `openai`, `deepseek`, `google`, `groq`, …). Set `MODEL=<provider>/<model-id>` and the provider's key env var — pi already knows the base URL, context window, output cap and pricing, and they track pi upgrades. The key env var comes from pi's own `env-api-keys` map and is not always guessable (`google` → `GEMINI_API_KEY`, `huggingface` → `HF_TOKEN`, `vercel-ai-gateway` → `AI_GATEWAY_API_KEY`); read that map rather than inferring. Note `MODEL` splits on the **first** slash only, so `openrouter/openai/gpt-5.5` is provider `openrouter` + model `openai/gpt-5.5`.
2. **An endpoint pi does not ship** — self-hosted vLLM/Ollama, an in-house gateway, any vendor speaking `/v1/chat/completions`. Add it by **declaring it to pi**, never by writing a client: `OPENAI_COMPAT_BASE_URL` (the on/off switch) plus optional key, limits and provider id, which `resolveModel` hands to `ModelRuntime.registerProvider()` under pi's built-in `openai-completions` dialect. Here `OPENAI_COMPAT_CONTEXT_WINDOW` / `_MAX_TOKENS` matter: pi cannot know a self-hosted endpoint's limits, so a wrong value silently mis-sizes context.

Either way the turn loop, tool calling, retries and streaming stay pi's. Three details are load-bearing:

- Registration fires **only when the configured `providerId` matches the provider named in `MODEL`**, so a configured endpoint can never shadow a built-in one.
- **A missing key becomes an inert placeholder.** Measured: pi reports a key-less provider as unauthenticated and then refuses to open the session — which is exactly the common case for a local model.
- **`compat` is left unset on purpose.** pi auto-detects OpenAI dialect quirks (`max_tokens` vs `max_completion_tokens`, developer-vs-system role) from the base URL; hardcoding a guess would override a better answer.

The one deliberate exception is embeddings: `src/domain/embeddings.ts` calls an OpenAI-compatible `/v1/embeddings` over plain `fetch` with its own `EMBEDDING_*` settings, because `ModelRuntime` is a chat runtime with no embedding surface. Semantic search stays optional — when `EMBEDDING_*` is unset the system runs lexical-only, and every indexing call site already degrades that way.

## Invariants

Breaking any of these is a correctness or compliance regression, not a refactor:

- **Prices have three independent lines of defense** — tool whitelist, the rule engine in `src/domain/quote.ts`, and the outbound lint. The model must never compute or restate a price that a tool did not produce in the current turn, including totals it could multiply itself.
- **Customer identity is closure-injected.** Tools are constructed per `wa_id` in `runtime.ts`; nothing the customer says in conversation can change the identity a tool sees.
- **Webhook returns 200 after a valid signature**, and dedup stays two-layer.
- **The 23.5-hour window is never bypassed.** Proactive messaging and template messages are out of scope.
- **No caching between the admin UI and the brain.** Settings, prices, and catalog are read from the DB on every turn so back-office edits take effect immediately (FR4).

## Data layer

PostgreSQL with pgvector, via `pg`'s `Pool`. **There is no ORM and no SQLite** — every query site is raw parameterised SQL against the two interfaces in `src/db/database.ts`: `SqlClient` (just `query`) and `Database` (adds `close` and `withTransaction`). Both `Pool` and `PoolClient` satisfy `SqlClient`, so a repository function takes whichever it is given and works inside or outside a transaction.

Schema lives in numbered files under `db/migrations/`, applied exactly once by `applyPostgresMigrations` in `src/db/postgres.ts` — a `schema_migrations` table plus `pg_advisory_xact_lock` so concurrent boots cannot double-apply, and PostgreSQL's transactional DDL rolls a failed migration back whole. Add a new numbered file; do not edit an applied one.

Vector search sits behind `AsyncSemanticIndex` (`src/domain/postgres/semanticIndex.ts`, implemented by `PgVectorSemanticIndex`); retrieval code never writes vector SQL directly. Knowledge documents, FAQs, **and products** are all indexed. `search_products` is keyword-first and only falls back to vectors when keyword matching returns nothing — an exact description match must never be displaced by a nearest neighbour.

**Every repository function returns a `Promise`** — ~76 of them across `src/domain/postgres/`, all but one written with `async`. The migration from `better-sqlite3`'s synchronous API converted every one, and a missing `await` still type-checks in many positions while silently comparing against a `Promise` — that is exactly what the failing tests above are.

### `src/domain/` vs `src/domain/postgres/`

These are not old and new copies of the same thing — the split is by kind, and both halves are live:

- **`src/domain/postgres/*.ts` owns all SQL.** Every query in the running system is here.
- **`src/domain/*.ts` (same names, one level up) owns shared types and pure, DB-free logic**, and the `postgres/` modules import it constantly: `computeQuote` / `validatePriceRules` from `quote.ts`, `normalizeText` / `tokenizeForSearch` from `faqSearch.ts`, `buildChunks` / `extractTags` from `knowledge.ts`, `SETTING_DEFAULTS` from `settings.ts`, plus most exported types, several re-exported verbatim.

What *is* dead in the upper layer is only its SQL. Every file there except `quote.ts`, `embeddings.ts`, and `semanticIndex.ts` still declares pre-migration functions taking `LegacySynchronousDatabase` — an `= any` alias in `src/db/database.ts` — that call `better-sqlite3`'s `db.prepare(...)`. They are unreachable, and because the alias is `any` the compiler checks nothing about them.

So: adding or changing a query → `src/domain/postgres/`. Changing a type, a validation rule, or a pure helper → the upper file, which is still canonical for both. **Never call a `Db`-taking function from PG code** — it will throw `db.prepare is not a function`. One place already does, and is broken: `src/domain/postgres/priceReview.ts:148` casts a `SqlClient` with `as unknown as Parameters<...>` to call the legacy `publishReviewedPriceRules`, while the correct async one sits unused at `src/domain/postgres/products.ts:239`. It is the only place in `src/` where a database handle is cast across backends — treat that shape as a marker of the bug, not a pattern to copy.

## Current decisions

`docs/REVIEW-2026-07-29.md` carries a per-item verdict (do / not now / no) for the open engineering work, plus the items awaiting client sign-off; `docs/REVIEW-2026-07-29-IMPLEMENTATION.md` records how the accepted ones were built. Check them before starting anything in `src/brain/`, `src/dispatch/`, or `src/admin/` — several plausible improvements have already been explicitly deferred. `docs/DOCUMENT-PARSE-ADAPTERS.md` and `docs/DESIGN-REVIEW-2026-07-29.md` are designs that have **not** landed; do not read them as descriptions of the current code.
