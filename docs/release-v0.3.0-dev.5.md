# v0.3.0-dev.5 — Paper Workbench MCP v1

This checkpoint introduces an opt-in, standalone **Model Context Protocol (MCP) v1** server for Paper Workbench, allowing remote or local MCP clients (such as Codex or Claude) to read papers, inspect PDF pages and regions, save readings/translations/answers/notes/activities, and optionally search or import arXiv papers without direct shell access or exposing internal settings/API keys.

## Changes

- **Isolated Streamable HTTP listener & thin `stdio` proxy** — Opt-in via `PAPER_WORKBENCH_MCP_ENABLED=1` (default bind `127.0.0.1:4319`). Shares the single in-process `Store` instance (zero second SQLite connection) and exposes only `/mcp` (MCP SDK v2 stateless Streamable HTTP) and `/healthz`. Internal web endpoints (`/api/settings`, `/api/usage`, `/api/workspace`, `/api/papers`, `/api/events`) are never mounted on the MCP listener. An optional `stdio` thin proxy (`scripts/paper-workbench-mcp.mjs`) relays local `stdio` clients over authenticated HTTP.
- **Authentication, scope isolation & origin protection** — Startup fails closed if MCP is enabled without bearer credentials. Supports single-token (`PAPER_WORKBENCH_MCP_TOKEN` + `PAPER_WORKBENCH_MCP_SCOPES`) and multi-principal (`PAPER_WORKBENCH_MCP_TOKENS`) configurations using constant-time SHA-256 comparison (`crypto.timingSafeEqual`). Enforces three independent, non-inheriting permission bits (`read`, `write`, `external`), strict `Host` allowlist checks, and explicit `Origin` rejection (HTTP 403, no wildcard CORS).
- **13 flat-schema tools & 3 policy/capability resources** — All tool inputs use flat JSON schemas (zero deep `oneOf`/`anyOf`):
  - Read (`read`): `search_papers`, `get_paper_context`, `read_pages`, `get_conversation`
  - Visual (`read`, zero model API key required): `view_pdf_page`, `view_pdf_region` (single JPEG per call, no duplicate base64 in structured output, `pdfRevision` verified against exact rendered bytes)
  - Write (`write`): `save_reading`, `save_translation`, `save_answer`, `save_note`, `save_activity`
  - External: `search_arxiv` (`external`), `import_paper` (`write` + `external`, 45s budget, SSRF/allowlist guard, `metadataOnly` fallback)
  - Resources: `paper-workbench://policy/reading-contract`, `paper-workbench://policy/write-contract`, `paper-workbench://workspace/capabilities`
- **3-tier atomic idempotency & live UI sync** — Added the SQLite `agent_operations` table committed inside the same transaction as `Store` snapshots: optional `idempotencyKey`/`agentTaskId` (409 on payload conflict), 5-minute sliding SHA-256 content-fingerprint deduplication (replays suppress duplicate SSE events), and `expectedSourceRevision` optimistic locking. New writes broadcast live SSE `change` notifications to open browser tabs and optionally return validated `webUrl` deep links when `PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN` is configured.
- **Lightweight Web handoff** — Added **Copy MCP task** (`buildMcpTask()`) in reading overview and subscription question cards without embedding credentials or connection settings, plus documentation in [MCP.md](MCP.md), [API.md](API.md), and [SKILL.md](../skills/paper-workbench/SKILL.md).

## Verification

- **MCP unit & integration tests** (`node --test tests/mcp-*.test.mjs`): 37 / 37 passed.
- **Full unit & API test suite** (`node --test tests/*.test.mjs`): 830 passed, 0 failed, 4 skipped (optional uninstalled external integrity tools).
- **Production build** (`npm run build`): TypeScript (`tsc -b`) and Vite production bundle succeeded with 0 errors.
- **Targeted browser verification** (`E2E_CHANNEL=chrome npx playwright test tests/question-mode.spec.ts`): 32 / 32 passed across desktop and mobile viewports.
- **Independent live E2E acceptance** against a real spawned server on loopback TCP (zero model API keys): verified all 13 flat tool schemas, 3-bit scope enforcement, zero-key `view_pdf_region` JPEG rendering, `save_reading` figure validation + live SSE broadcast + 5-min fingerprint deduplication with zero duplicate SSE event, `save_answer` 3-state `selectionMode` (`override`/`clear`/`inherit`), `save_note` deep link + geometry rejection, `import_paper` allowlist/SSRF blocking, and live `scripts/paper-workbench-mcp.mjs` `stdio` proxy execution.

## Limits & v2 Scope

- MCP v1 is designed for single-user / trusted-team deployments behind a TLS reverse proxy (e.g., Caddy/Nginx/Tailscale) with static bearer tokens. OAuth 2.1, multi-tenant library isolation, long-running NAIP/Integrity job management, server-side handoff queues, and new figure creation (`propose_figure`) are deferred to v2.
- `PAPER_WORKBENCH_MCP_TOKENS` and `PAPER_WORKBENCH_MCP_TOKEN` are read from environment/`.env` at server startup and must never be committed to Git or pasted into task prompts.
