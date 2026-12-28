import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readingPolicyIdentity } from "../server/reading-policy.mjs";
import { call, fixture } from "./helpers/mcp.mjs";
import { outlinePdf } from "./fixtures/outline-pdf.mjs";

async function rejected(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true);
}

test("local library, in-paper excerpts and complete extracted pages carry honest coverage", async t => {
  const { store, connect, upload } = await fixture(t);
  const client = await connect();
  const paper = await upload();
  const paperId = paper.id;
  paper.pages[1].text += "\n" + "完整文本 ".repeat(7000) + "TAIL";
  store.data.papers.push({ id: "other", title: "Other source", source: "web", text: "Unrelated material" });
  const listed = await call(client, "search_papers", { limit: 1 });
  assert.equal(listed.total, 2);
  assert.equal(listed.nextOffset, 1);
  assert.equal((await call(client, "search_papers", { offset: listed.nextOffset })).papers[0].paperId, "other");
  assert.equal((await call(client, "search_papers", { query: "controlled" })).papers[0].searchPage, 2);
  const { hits } = await call(client, "search_papers", { query: "controlled", paperId });
  assert.equal(hits[0].page, 2);
  assert.equal(hits[0].text, paper.pages[1].text.slice(hits[0].start, hits[0].end));
  assert.equal((await call(client, "search_papers", { query: "notpresent", paperId })).hits.length, 0);
  const full = await call(client, "read_pages", { paperId, pages: [1, 2, 3] });
  assert.deepEqual(full.pages, paper.pages);
  const required = {
    paperId, sourceRevision: paper.sourcePdfRevision, sourceType: "pdf", metadataOnly: false,
    abstractIsExcerpt: true, pageCount: 3, requestedPages: [1, 2, 3], returnedPages: [1, 2, 3],
    extractionIncomplete: false, transportTruncated: false, figuresPartial: true,
    pixelsProvided: false, untrustedSourceData: true,
  };
  for (const [key, value] of Object.entries(required)) assert.deepEqual(full[key], value, key);
  paper.pages[1].text = "x".repeat(50000);
  const capped = await call(client, "read_pages", { paperId, pages: [2] });
  assert.equal(capped.pages[0].text.length, 50000);
  assert.equal(capped.extractionIncomplete, true);
  assert.equal(capped.transportTruncated, false);
  paper.pages.splice(1, 1);
  const partial = await call(client, "read_pages", { paperId, pages: [2, 3] });
  assert.equal(partial.extractionIncomplete, true);
  assert.deepEqual(partial.returnedPages, [3]);
  assert.equal(partial.transportTruncated, false);
  for (const pages of [undefined, [], [0], [4], [1, 2, 3, 1]])
    await rejected(client, "read_pages", { paperId, pages });
  await rejected(client, "read_pages", { paperId, pages: [1], cursor: 1 });
  await rejected(client, "search_papers", { paperId: "missing", query: "evidence" });
});

test("non-PDF cursors preserve Unicode, metadata-only material never acquires PDF pages", async t => {
  const { store, connect } = await fixture(t);
  const client = await connect();
  const text = "w".repeat(15999) + "📚正文";
  store.data.papers.push({ id: "web", title: "Sample", source: "web", text },
    { id: "meta", title: "Unavailable PDF", source: "arxiv", metadataOnly: true, abstract: "Abstract only", text: "hidden body" });
  const first = await call(client, "read_pages", { paperId: "web" });
  assert.equal(first.transportTruncated, true);
  assert.equal(first.extractionIncomplete, false);
  assert.ok(first.text.isWellFormed());
  const last = await call(client, "read_pages", { paperId: "web", cursor: first.nextCursor });
  assert.equal(last.sourceRevision, first.sourceRevision);
  assert.equal(last.nextCursor, null);
  assert.equal(first.text + last.text, text);
  await rejected(client, "read_pages", { paperId: "web", cursor: text.length + 1 });
  const meta = await call(client, "read_pages", { paperId: "meta" });
  assert.equal(meta.text, "Abstract only");
  assert.equal(meta.metadataOnly, true);
  assert.equal(meta.extractionIncomplete, true);
  assert.equal(meta.pageCount, 0);
  assert.deepEqual(meta.returnedPages, []);
  await rejected(client, "read_pages", { paperId: "meta", pages: [1] });
  assert.equal((await call(client, "search_papers", { paperId: "meta", query: "hidden" })).hits.length, 0);
});

test("manifest and page evidence withhold readings, private data and ineligible or superseded observations", async t => {
  const { store, connect, upload } = await fixture(t);
  const client = await connect();
  const paper = await upload();
  const paperId = paper.id;
  const section = (section, extra) => call(client, "get_paper_context", { paperId, section, ...extra });
  const crop = { x: 0, y: 0, width: 0.4, height: 0.5 };
  const chart = id => ({ id, page: 1, crop, caption: "A panel" });
  const observation = (figureId, extra) => ({
    id: figureId, figureId, crop, page: 1, markdown: "private-observation", pdfRevision: paper.pdfRevision,
    excluded: false, analysisMethod: "vision-model", pixelsProvided: true, ...extra,
  });
  Object.assign(paper, {
    figures: ["ok", "prior", "stale", "invalid", "unreviewed", "ineligible"].map(chart),
    visualEvidence: [
      observation("ok", { markdown: "visible", source: { kind: "model", profileId: "private-profile" } }),
      observation("prior"), observation("prior", { id: "pending", page: 2, excluded: true }),
      observation("stale", { pdfRevision: "0".repeat(64) }), observation("invalid", { pixelsProvided: false }),
      observation("unreviewed", { excluded: undefined }), observation("ineligible", { eligibleForContext: false }),
    ],
    activeReadingId: "active", report: { markdown: "private-legacy" },
    readingVersions: [{ id: "active", markdown: "private-active" }, { id: "fixed", markdown: "private-fixed" }],
    recommendationCache: { message: "private-cache" }, url: "https://example.org/?token=private-token",
  });
  const manifest = await section("manifest");
  assert.equal(manifest.activeReadingId, "active");
  assert.equal(manifest.readingVersions, undefined);
  assert.equal(manifest.pdfRevision, paper.pdfRevision);
  assert.equal(manifest.readingCount, 3);
  for (const result of [manifest, await section("figures"), await call(client, "read_pages", { paperId, pages: [1] })]) {
    assert.doesNotMatch(JSON.stringify(result), /private-|filePath|readingVersions/);
    assert.deepEqual(result.visualEvidence.map(e => e.markdown), ["visible"]);
    assert.equal(result.visualEvidence[0].modelUnverified, true);
  }
  const list = await section("reading_list");
  assert.equal(list.readings.length, 3);
  assert.doesNotMatch(JSON.stringify(list), /private-|markdown/);
  const { reading } = await section("reading", { readingId: "fixed" });
  assert.equal(reading.markdown, "private-fixed");
  await rejected(client, "get_paper_context", { paperId, section: "reading" });
  await rejected(client, "get_paper_context", { paperId, section: "unknown" });
  assert.equal((await section("contract")).sha256, readingPolicyIdentity.sha256);
  await writeFile(join(store.directory, paper.filePath), outlinePdf({ title: "Changed" }));
  const changed = await section("manifest");
  assert.deepEqual(changed.visualEvidence, []);
  assert.equal(changed.pdfSourceChanged, true);
  assert.equal(changed.sourceRevision, manifest.sourceRevision);
  assert.notEqual(changed.pdfRevision, manifest.pdfRevision);
  assert.equal(paper.visualEvidence.length, 7);
});

test("fixed chat id returns all messages and bound selection without switching sessions or mixing papers", async t => {
  const { store, connect, upload } = await fixture(t);
  const client = await connect();
  const paperId = (await upload()).id;
  const metadata = { quote: "Method page", page: 2, sourceScope: "pdf" };
  const conversationId = "fixed";
  store.data.papers.push({ id: "other", title: "Other" });
  store.data.activeConversations["paper:" + paperId] = "active";
  store.data.conversations.push({ id: conversationId, paperId, metadata }, { id: "active", paperId });
  for (let i = 0; i < 102; i++)
    store.data.chats.push({ paperId, conversationId, role: i % 2 ? "assistant" : "user", content: String(i) });
  store.data.chats.push({ paperId: "other", conversationId, content: "wrong paper" });
  store.data.annotations.push({ paperId, id: "ok" }, { paperId, id: "removed", deletedAt: "yesterday" });
  store.data.activities.push({ paperId, id: "activity" }, { paperId: "other", id: "unrelated" });
  const section = section => call(client, "get_paper_context", { paperId, section });
  const sessions = await section("conversation_list");
  assert.equal(sessions.activeConversationId, "active");
  assert.equal(sessions.conversations.find(c => c.id === conversationId).messageCount, 102);
  const chat = await call(client, "get_conversation", { paperId, conversationId });
  assert.deepEqual(chat.selection, metadata);
  assert.equal(chat.messages.length, 102);
  assert.equal(chat.messages[0].content, "0");
  assert.equal(chat.messages.at(-1).content, "101");
  assert.equal(store.data.activeConversations["paper:" + paperId], "active");
  await rejected(client, "get_conversation", { paperId: "other", conversationId });
  await rejected(client, "get_conversation", { paperId });
  assert.deepEqual((await section("notes")).annotations.map(n => n.id), ["ok"]);
  assert.deepEqual((await section("activities")).activities.map(a => a.id), ["activity"]);
});
