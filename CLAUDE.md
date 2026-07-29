# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

WhatsApp e-commerce sales/support agent. Single TypeScript service: Hono HTTP server + pi-agent-core brain + SQLite. Requirements live in `docs/SPEC.md` (the single source of FR/AC numbering); coding style, commit, and PR conventions live in `AGENTS.md`.

## Commands

```bash
npm ci                      # Node.js 22+
npm run dev                 # watch mode (tsx)
npm run typecheck           # tsc --noEmit; `npm run build` is the same command
npm test                    # full Vitest suite
npx vitest run test/dispatch/dispatcher.test.ts       # single file
npx vitest run test/e2e -t "AC2"                      # single case by name
npx tsx scripts/seed.ts [db-path]                     # seed a local SQLite db
npx tsx scripts/chat-cli.ts                           # talk to the brain without WhatsApp
npx tsx scripts/fake-webhook.ts                       # POST a signed webhook payload locally
docker compose up -d --build
```

`test/e2e/adversarial.test.ts` is gated on a provider credential (`ANTHROPIC_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_API_KEY`). Without one, ~24 cases report as skipped rather than failing — a green run does **not** mean the acceptance criteria AC2–AC5 were exercised.

`MODEL` is written `provider/model-id` (e.g. `deepseek/deepseek-chat`). Model tier matters and is not enforced in code: `deepseek-v4-flash` measurably stops following language switches after Chinese history, `pro` does not. See `docs/SKILLS-TOOLS-ROUTING.md`.

## Request path

One inbound message crosses five layers, in this order:

1. **`src/app.ts`** — size cap → `app_secret` presence → signature verification (before parsing) → parse → wamid dedup → async dispatch → `200`. **After a valid signature this handler always returns 200**, swallowing downstream errors: a non-200 makes Meta retry for up to 7 days. Dedup is two-layer — in-memory `channel/dedup.ts` plus a `UNIQUE` wamid in the `messages` table that survives restarts.
2. **`src/dispatch/dispatcher.ts`** — per-customer debounce and message merging, a global `PQueue` (`maxConcurrentTurns`, default 5), and an LRU of live `AgentSession`s keyed by `wa_id` (30-minute idle eviction). Discipline mirrors hermes' `gateway/platforms/base.py`; hermes is a **correctness reference only**, no vendored code.
3. **`src/brain/`** — the pi-agent-core session. See below.
4. **`src/dispatch/priceLint.ts`** — scans the generated reply and blocks any currency-tagged amount that did not come from this turn's `get_quote` output. A blocked reply escalates to a human and the customer receives nothing, so both false negatives and false positives are severe.
5. **`src/channel/sender.ts`** — 23.5-hour customer-service window guard, then length chunking. Read receipt and typing indicator ride along in one request.

`src/runtime.ts` wires all of it together and owns `brainFor(waId)`; `src/index.ts` only loads config and serves.

## The brain

`src/brain/agent.ts` builds one pi `AgentSession` per `wa_id`, deliberately stripped down:

- `noTools: "all"` kills every built-in tool, then an explicit whitelist re-admits only the 7 custom tools in `src/brain/tools/index.ts` (`load_skill`, `search_products`, `get_product_details`, `lookup_verified_fact`, `retrieve_knowledge`, `escalate_to_human`, `get_quote`).
- `DefaultResourceLoader` is given empty `skillsOverride` / `promptsOverride` / `agentsFilesOverride` so the machine's own `AGENTS.md` and `~/.pi` skills never leak into a customer session. The system prompt is supplied wholesale by `src/brain/prompt.ts`.
- `SessionManager.inMemory()` — pi writes nothing to disk. The durable record is the SQLite `messages` table.
- `compaction: { enabled: false }` — currently held in check only by the 30-minute idle eviction.

**Reply strategy is not code.** Playbooks live in `src/brain/skills/*/SKILL.md` and reach the model through the `load_skill` tool. Changing how the bot sells, phrases, or paces a reply should touch a `SKILL.md` or `prompt.ts` — not `runtime.ts`.

`src/brain/skills/loader.ts` is the reference example of the implementation principle in `AGENTS.md`: discovery and frontmatter parsing come from pi (`loadSkillsFromDir`, `stripFrontmatter`), while delivery is local because pi hands a skill over as a file path for the model to `read`, and this session has no `read`.

## Invariants

Breaking any of these is a correctness or compliance regression, not a refactor:

- **Prices have three independent lines of defense** — tool whitelist, the rule engine in `src/domain/quote.ts`, and the outbound lint. The model must never compute or restate a price that a tool did not produce in the current turn, including totals it could multiply itself.
- **Customer identity is closure-injected.** Tools are constructed per `wa_id` in `runtime.ts`; nothing the customer says in conversation can change the identity a tool sees.
- **Webhook returns 200 after a valid signature**, and dedup stays two-layer.
- **The 23.5-hour window is never bypassed.** Proactive messaging and template messages are out of scope.
- **No caching between the admin UI and the brain.** Settings, prices, and catalog are read from the DB on every turn so back-office edits take effect immediately (FR4).

## Data layer

`better-sqlite3` with `sqlite-vec` for embeddings, opened in WAL mode. **There is no ORM** — `drizzle-orm` sits in `package.json` with zero imports in `src/`, so all 167 query sites are raw parameterised SQL, and `better-sqlite3`'s synchronous API is assumed throughout (78 exported domain functions are sync).

Schema is `src/db/schema.ts` plus a hand-rolled `migrateSchema()` in `src/db/client.ts` that uses `PRAGMA table_info` and table-rebuild migrations. Additive column changes go through `ensureColumn`.

Vector search sits behind the `SemanticIndex` interface (`src/domain/semanticIndex.ts`); retrieval code never touches `vec0` SQL directly. FAQs and knowledge documents are indexed; **products are not** — `search_products` is lexical only, which is a known SPEC FR5.5 gap.

A migration to PostgreSQL is planned; see `docs/PGSQL-MIGRATION.md` before making large changes to the data layer.

## Current decisions

`docs/REVIEW-2026-07-29.md` carries a per-item verdict (do / not now / no) for the open engineering work, plus the items awaiting client sign-off. Check it before starting anything in `src/brain/`, `src/dispatch/`, or `src/admin/` — several plausible improvements have already been explicitly deferred.
