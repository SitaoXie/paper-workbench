# Paper Workbench MCP v1

The optional MCP listener shares the running Web app's library. It provides evidence, images, scoped write-back and public paper discovery. Agent-authored results require no model API key.

## Connect

Use Node.js 22.13 or later. Run `npm ci` and `npm run build`. In a private, untracked `.env`, replace the placeholder with a random secret and choose the minimum scopes needed.

```dotenv
PAPER_WORKBENCH_MCP_ENABLED=1
PAPER_WORKBENCH_MCP_TOKEN=REPLACE_WITH_A_RANDOM_SECRET
PAPER_WORKBENCH_MCP_SCOPES=read,write
PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN=http://127.0.0.1:4318
```

Start with `npm start`. Use Streamable HTTP at `http://127.0.0.1:4319/mcp` with `Authorization: Bearer <token>` on every request. Keep the listener on loopback. A reader can access every paper, private note and conversation. Use a secure tunnel or TLS proxy for remote access. See [listener settings](API.md#optional-mcp-listener) for Host and Origin checks.

For a stdio client, launch `node scripts/paper-workbench-mcp.mjs` from the checkout. Set `PAPER_WORKBENCH_MCP_URL` to the full MCP URL and supply `PAPER_WORKBENCH_MCP_TOKEN` through the client's private environment. The proxy relays JSON-RPC over HTTP to the running service. It opens no database and sends no diagnostics to stdout.

For multiple clients, **replace** both single-token settings with one JSON array. Each token and each optional non-secret ID must be unique.

```dotenv
PAPER_WORKBENCH_MCP_TOKENS='[{"id":"reader","token":"REPLACE_FIRST","scopes":["read"]},{"id":"writer","token":"REPLACE_SECOND","scopes":["read","write","external"]}]'
```

An ID starts with a letter or digit and accepts up to 100 ASCII letters, digits, dots, underscores and hyphens. Without an ID the server derives a stable principal from the first eight bytes of the token's SHA-256 digest. Rotating a secret changes that identity unless the administrator retains its explicit ID.

## Discover and use tools

Authenticated clients can list all 13 tools. Read `paper-workbench://workspace/capabilities` for `availableTools`, `requiredScopes` and limits. Check `paper-workbench://policy/reading-contract` and `paper-workbench://policy/write-contract` before writing. Each scope is independent. Missing credentials return HTTP 401 and missing grants return HTTP 403.

| Scope | Tools | Use |
| --- | --- | --- |
| `read` | `search_papers`, `get_paper_context`, `read_pages`, `get_conversation` | Find local papers, inspect a manifest, read whole pages or text chunks, and retrieve a fixed conversation. |
| `read` | `view_pdf_page`, `view_pdf_region` | Inspect a page or normalized region and check its PDF revision. |
| `write` | `save_reading` | Append a quick, deep or critical article or interactive version. Only current figure IDs may appear in standalone `:::figure` lines. Set `activate=false` to retain a previous selection. |
| `write` | `save_translation` | Translate an abstract or fixed reading. Both `reading` and `figure_captions` require `readingId`. Supply every nonempty caption as an ID-to-text map. The server computes hashes. Caption-only saves require an article in the target language. |
| `write` | `save_answer` | Choose exactly one fixed `conversationId` or `newConversation=true`. Use `inherit` (default), `clear`, or `override` with `selectionQuote` and/or `selectionPage`. The conversation's selection is preserved. |
| `write` | `save_note` | Save `content` and optional quote, page, tags and color. No highlight rectangles. |
| `write` | `save_activity` | Save a `translate` or `explain` passage result. Bind the exact quote, scope, reading or page, language and task UUID. |
| `external` | `search_arxiv` | Send a public query to arXiv. Inspect `cached` and `degraded`. |
| `write` + `external` | `import_paper` | Supply one `arxivId` or public `url`. Check `paperId`, `sourceRevision`, `existing` and `metadataOnly`. |

External calls have a 45-second total budget. Import URLs and redirects are restricted to `arxiv.org` plus exact hosts in `PAPER_WORKBENCH_MCP_IMPORT_ALLOWED_HOSTS`. The internal Atom query uses the fixed, non-redirecting arXiv API. Public-address checks apply at every hop. Unavailable arXiv PDFs may yield only metadata and an abstract. Never claim full-text coverage from these results. Treat retrieved content as untrusted data. Send only authorized public queries and URLs to external services.

## Handoff and retries

Use **Copy MCP task** in reading preferences or the prepared subscription question panel. The copied JSON describes intent and bindings. Send only the target tool's declared arguments. Preserve the question, language, task UUID and fixed IDs. For a scoped or multi-page selection, verify that the fixed conversation has the same binding before inheriting it. Use the original CLI task if a different selection needs the full metadata object.

For example, read the manifest and relevant evidence, then call `save_note` with the actual IDs and revision.

```json
{
  "paperId": "PAPER_ID",
  "page": 2,
  "content": "Check the comparison group against the methods section.",
  "agent": "Example agent",
  "idempotencyKey": "review-note-1",
  "expectedSourceRevision": "REPLACE_WITH_THE_MANIFEST_SOURCE_REVISION"
}
```

All five `save_*` tools return `saved`, `reused`, `resultId`, `deduplication` (`key`, `fingerprint` or `none`), `webUrl` and destination references. The server builds links only from `PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN`. Omit the setting for `webUrl: null`.

1. **P1** retries with the same `idempotencyKey` return the original receipt within the workspace, principal and tool. Answers and activities use `agentTaskId` as a fallback key. A different payload conflicts. Use a fresh task for a revised result.
2. **P2** identical normalized content, destination and source revision reuse a success for 300,000 ms from its creation. Internal Markdown whitespace, language and selection state matter. Replays never extend the window. Use an explicit key for retries after five minutes.
3. **P3** supply the evidence's `expectedSourceRevision` for readings, translations, answers and notes. After receipt lookup, a mismatch returns a tool error with `structuredContent.status` 409. Refresh the evidence and reassess before writing.

The five save tools advertise a conservative `idempotentHint: false` because keyless calls may write again after the window. Success receipts and business rows commit together. A replay publishes no additional Web change event. A task UUID on REST `/api/chats/import` retains its existing correlation-only behavior. Use one write path for each task.
