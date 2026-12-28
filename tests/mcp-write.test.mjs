import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { figureCaptionsSourceHash } from "../server/captions.mjs";
import { mcpConfig } from "../server/mcp/auth.mjs";
import { webUrl } from "../server/mcp/results.mjs";
import { call, fixture } from "./helpers/mcp.mjs";

const origin = "https://workbench.example:8443";
const env = { PAPER_WORKBENCH_MCP_TOKEN: "example-read", PAPER_WORKBENCH_MCP_SCOPES: "write" };
const article = { style: "deep", language: "en", markdown: "## Methods\n\n:::figure fig1" };

async function setup(t, withLinks = true) {
  const f = await fixture(t, { ...env, PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN: withLinks ? origin : "" });
  const paper = await f.upload();
  paper.figures = [{ id: "fig1", page: 2, caption: "A comparison." }];
  await f.store.save();
  return { ...f, paper, paperId: paper.id, client: await f.connect() };
}
async function rejects(client, name, args, status) {
  const reply = await client.callTool({ name, arguments: args });
  assert.equal(reply.isError, true, reply.content[0].text);
  if (status) assert.equal(reply.structuredContent.status, status);
}

test("save_reading validates current figures, grounds citations locally and preserves versions", async t => {
  const { client, paper, paperId } = await setup(t);
  const body = { paperId, ...article, agent: "Example" };
  const before = structuredClone(paper.figures);
  await rejects(client, "save_reading", { ...body, markdown: ":::figure unknown" }, 400);
  await rejects(client, "save_reading", { ...body, figures: [] });
  assert.equal(paper.readingVersions, undefined);
  const first = await call(client, "save_reading", { ...body, markdown: article.markdown + '\n\n[See](#page=2 "invented quote")' });
  assert.equal(first.saved, true);
  assert.equal(first.reused, false);
  assert.equal(first.deduplication, "none");
  assert.equal(first.readingId, first.resultId);
  assert.equal(first.webUrl, origin + "/zh/?paper=" + paperId + "#reading=" + first.readingId + "&section=0");
  assert.equal(first.citationLocations.downgraded, 1);
  assert.equal(first.citationLocations.modelCalls, 0);
  assert.doesNotMatch(paper.readingVersions[0].markdown, /invented/);
  const interactive = { schemaVersion: 1, blocks: [{ id: "concept", type: "concept", title: "A", text: "Example", citations: [{ page: 2 }] }] };
  await call(client, "save_reading", { ...body, style: "critical", format: "interactive", interactive, activate: false });
  assert.equal(paper.activeReadingId, first.readingId);
  assert.deepEqual(paper.readingVersions[1].interactive, interactive);
  assert.equal(paper.readingVersions[1].source.agent, "Example");
  assert.deepEqual(paper.figures, before);
  assert.deepEqual(paper.readingVersions[0].figures, before);
});

test("save_translation requires a fixed version, checks bindings and calculates hashes from its snapshot", async t => {
  const { client, paper, paperId } = await setup(t);
  const { readingId } = await call(client, "save_reading", { paperId, ...article });
  await call(client, "save_reading", { paperId, ...article, markdown: "New active" });
  const translation = { paperId, language: "zh-CN", target: "reading", markdown: "## 方法\n\n:::figure fig1" };
  const captions = { paperId, language: "zh-CN", target: "figure_captions", figureCaptions: { fig1: "比较结果。" } };
  await rejects(client, "save_translation", translation, 400);
  await rejects(client, "save_translation", captions, 400);
  await rejects(client, "save_translation", { ...translation, readingId: "elsewhere" }, 404);
  await rejects(client, "save_translation", { ...translation, readingId, markdown: "Missing figure" }, 400);
  await call(client, "save_translation", { ...translation, readingId });
  await rejects(client, "save_translation", { ...captions, readingId, figureCaptionsSourceHash: "fake" });
  paper.figures[0].caption = "Changed after publication";
  const result = await call(client, "save_translation", { ...captions, readingId });
  const [original, active] = paper.readingVersions;
  const saved = original.translations["zh-CN"];
  assert.equal(result.figureCaptionsSourceHash, figureCaptionsSourceHash(original.figures));
  assert.equal(saved.figureCaptionsSourceHash, result.figureCaptionsSourceHash);
  assert.deepEqual(saved.figureCaptions, captions.figureCaptions);
  assert.equal(saved.markdown, translation.markdown);
  assert.equal(active.translations["zh-CN"], undefined);
  await call(client, "save_translation", { paperId, target: "abstract", language: "en", markdown: "Abstract" });
  assert.equal(paper.translations.en.abstract.markdown, "Abstract");
});

test("save_answer binds exactly one destination and maps inherit, clear, override without changing conversation metadata", async t => {
  const { client, store, paperId, web } = await setup(t);
  const question = { paperId, question: "Which method?", answer: "Method", agent: "Example" };
  const metadata = { quote: "Old context", page: 1 };
  const res = await web.fetch("/api/chats/new", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ paperId, metadata }) });
  const { conversationId } = await res.json();
  await rejects(client, "save_answer", question, 400);
  await rejects(client, "save_answer", { ...question, conversationId, newConversation: true }, 400);
  await rejects(client, "save_answer", { ...question, conversationId: "elsewhere" }, 404);
  await rejects(client, "save_answer", { ...question, conversationId, selectionMode: "clear", selectionQuote: "bad" }, 400);
  const fresh = await call(client, "save_answer", { ...question, newConversation: true });
  assert.notEqual(fresh.conversationId, conversationId);
  assert.equal(store.data.activeConversations["paper:" + paperId], conversationId);
  for (const [selectionMode, expected] of [["inherit", metadata], ["clear", undefined], ["override", { quote: "New", page: 2 }]]) {
    const result = await call(client, "save_answer", { ...question, conversationId, selectionMode,
      ...(selectionMode === "override" ? { selectionQuote: "New", selectionPage: 2 } : {}) });
    assert.equal(result.reused, false);
    assert.equal(result.conversationId, conversationId);
    assert.deepEqual(store.data.chats.at(-2).metadata, expected);
    assert.equal(store.data.chats.at(-1).id, result.resultId);
  }
  assert.deepEqual(store.data.conversations.find(c => c.id === conversationId).metadata, metadata);
  const agentTaskId = randomUUID();
  const args = { ...question, conversationId, agentTaskId };
  await call(client, "save_answer", args);
  assert.equal((await call(client, "save_answer", args)).deduplication, "key");
  await rejects(client, "save_answer", { ...args, answer: "different" }, 409);
  assert.ok(store.data.chats.slice(-2).every(m => m.agentTaskId === agentTaskId));
  // REST compatibility: the same task label still appends, and active fallback remains available.
  const before = store.data.chats.length;
  for (const body of [{ metadata: null }, {}]) {
    const response = await web.fetch("/api/chats/import", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...question, agentTaskId, ...body, source: { agent: "Example" } }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).conversationId, conversationId);
  }
  assert.equal(store.data.chats.length, before + 4);
  assert.equal(store.data.chats.at(-4).metadata, undefined);
  assert.deepEqual(store.data.chats.at(-2).metadata, metadata);
});

test("save_note rejects geometry, records attribution, checks revision after replay and emits one SSE change", async t => {
  const { client, events, store, paper, paperId } = await setup(t);
  const args = { paperId, content: "A note", quote: "Quote", tags: ["example"], page: 2,
    color: "blue", agent: "Test agent", idempotencyKey: "key1", expectedSourceRevision: paper.sourcePdfRevision };
  const before = events.revision;
  await rejects(client, "save_note", { ...args, rects: [] });
  const result = await call(client, "save_note", args);
  const [note] = store.data.annotations;
  assert.equal(note.id, result.resultId);
  assert.equal(note.source.agent, args.agent);
  assert.equal(note.rects, undefined);
  assert.equal(result.webUrl, origin + "/zh/?paper=" + paperId + "&tab=paper&page=2");
  paper.sourcePdfRevision = "1".repeat(64);
  assert.deepEqual(await call(client, "save_note", args), { ...result, reused: true, deduplication: "key" });
  await rejects(client, "save_note", { ...args, content: "Changed" }, 409);
  await rejects(client, "save_note", { ...args, idempotencyKey: "key2", content: "Stale" }, 409);
  assert.equal(store.data.annotations.length, 1);
  assert.equal(events.revision, before + 1);
});

test("P2 uses a sliding five-minute interval and retains internal whitespace, language and destination", async t => {
  const { client, events, paperId } = await setup(t, false);
  // One millisecond before a time-bucket boundary. Neither crossing that
  // boundary nor replaying the result should change its absolute expiry.
  const start = Math.floor(Date.now() / 300000) * 300000 - 1;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const body = { paperId, ...article };
  const before = events.revision;
  const first = await call(client, "save_reading", body);
  assert.equal(first.webUrl, null);
  now += 2;
  assert.equal((await call(client, "save_reading", body)).deduplication, "fingerprint");
  now = start + 299999;
  assert.deepEqual(await call(client, "save_reading", body), { ...first, reused: true, deduplication: "fingerprint" });
  assert.equal(events.revision, before + 1);
  for (const patch of [{ language: "fr" }, { markdown: article.markdown.replace("\n\n", "\n\n\n") }])
    assert.equal((await call(client, "save_reading", { ...body, ...patch })).reused, false);
  now = start + 300000;
  assert.equal((await call(client, "save_reading", body)).reused, false);
  assert.equal(events.revision, before + 4);
});

test("save_activity enforces the existing task binding even with a different explicit key", async t => {
  const { client, store, paperId } = await setup(t);
  const args = { paperId, kind: "translate", quote: "Method page", page: 2, result: "方法页", agentTaskId: randomUUID() };
  const first = await call(client, "save_activity", args);
  assert.equal(first.activityId, store.data.activities[0].id);
  assert.equal(store.data.activities[0].kind, "translation");
  assert.equal((await call(client, "save_activity", args)).reused, true);
  for (const patch of [{ result: "Different" }, { page: 1 }, { kind: "explain" }])
    await rejects(client, "save_activity", { ...args, ...patch, idempotencyKey: randomUUID() }, 409);
  const explanation = await call(client, "save_activity", { paperId, kind: "explain", sourceScope: "abstract", quote: "Abstract", result: "Details" });
  assert.equal(explanation.saved, true);
  assert.equal(store.data.activities[1].kind, "explanation");
});

test("deep links accept only configured origins and encode opaque IDs", () => {
  for (const value of ["https://example.org/", "http://evil@host", "ftp://example.org", "http://127.1", "http://a:0",
    "https://host?q", "https://host#fragment", "https://host\\path", "https://host:65536"])
    assert.throws(() => mcpConfig({ ...env, PAPER_WORKBENCH_MCP_ENABLED: "1", PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN: value }));
  assert.equal(webUrl(null, { paperId: "any" }), null);
  assert.equal(webUrl(origin, { paperId: "p&tab=evil", readingId: "x&section=9" }),
    origin + "/zh/?paper=p%26tab%3Devil#reading=x%26section%3D9&section=0");
});

test("fingerprint replay can bind a new explicit key without a second event or extending P2", async t => {
  const { client, events, store, paperId } = await setup(t);
  const before = events.revision;
  const args = { paperId, content: "same content" };
  const first = await call(client, "save_note", args);
  const bound = { ...args, idempotencyKey: "later-key" };
  assert.equal((await call(client, "save_note", bound)).deduplication, "fingerprint");
  store.db.exec("UPDATE agent_operations SET created_at=created_at-300001");
  assert.deepEqual(await call(client, "save_note", bound), { ...first, reused: true, deduplication: "key" });
  await rejects(client, "save_note", { ...bound, content: "different" }, 409);
  assert.equal(events.revision, before + 1);
  assert.equal((await call(client, "save_note", args)).reused, false);
});
