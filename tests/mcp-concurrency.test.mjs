import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authenticate, mcpConfig } from "../server/mcp/auth.mjs";
import { Store } from "../server/storage.mjs";
import { writeTools } from "../server/mcp/tools-write.mjs";
import { call, fixture } from "./helpers/mcp.mjs";

const entries = [
  { token: "example-write-1", scopes: ["write"] },
  { token: "example-write-2", scopes: ["write"], id: "second.writer" },
  { token: "example-reader", scopes: ["read"] },
];
const env = { PAPER_WORKBENCH_MCP_TOKENS: JSON.stringify(entries) };
const count = store => store.db.prepare("SELECT COUNT(*) n FROM agent_operations").get().n;

test("overlapping writes share grounding and a single atomic commit, with and without keys", async t => {
  const { connect, upload, store, events } = await fixture(t, env);
  const client = await connect(entries[0].token);
  const { id: paperId } = await upload();
  const before = events.revision;
  for (const idempotencyKey of [undefined, "operation"]) {
    const body = { paperId, language: "en", style: "quick", markdown: "## " + (idempotencyKey ?? "example") + "\n\n[p.2]", idempotencyKey };
    const results = await Promise.all(Array.from({ length: 8 }, () => call(client, "save_reading", body)));
    assert.equal(new Set(results.map(r => r.resultId)).size, 1);
    assert.equal(results.filter(r => r.reused === false).length, 1);
    assert.ok(results.filter(r => r.reused).every(r => r.deduplication === (idempotencyKey ? "key" : "fingerprint")));
  }
  assert.equal(count(store), 2);
  assert.equal(store.paper(paperId).readingVersions.length, 2);
  assert.equal(events.revision, before + 2);
});

test("a failed receipt rolls back all business rows, live references, baselines and SSE; retry is fresh", async t => {
  const { connect, upload, store, events } = await fixture(t, env);
  const client = await connect(entries[0].token);
  const paper = await upload();
  const paperId = paper.id;
  const original = structuredClone(store.data);
  const before = events.revision;
  store.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON agent_operations BEGIN SELECT RAISE(ABORT,'private fault'); END");
  const args = { paperId, question: "Question", answer: "Answer", newConversation: true, idempotencyKey: "retry" };
  for (const [name, body] of [["save_answer", args], ["save_reading", { paperId, style: "deep", language: "en", markdown: "Reading" }]]) {
    const reply = await client.callTool({ name, arguments: body });
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /private fault/);
    assert.deepEqual(store.data, original);
    assert.equal(store.paper(paperId), paper);
    assert.equal(count(store), 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM chats").get().n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM conversations").get().n, 0);
    assert.equal(JSON.parse(store.db.prepare("SELECT payload FROM papers").get().payload).readingVersions, undefined);
  }
  await store.save();
  assert.equal(events.revision, before);
  store.db.exec("DROP TRIGGER fail_receipt");
  const saved = await call(client, "save_answer", args);
  assert.equal(saved.reused, false);
  assert.equal(events.revision, before + 1);
  const reopened = await new Store(store.directory).init();
  try {
    assert.equal(reopened.workspaceId, store.workspaceId);
    const replay = await writeTools.save_answer.run(reopened, { ...args }, undefined, { principalId: store.db.prepare("SELECT principal_id FROM agent_operations").get().principal_id });
    assert.deepEqual(replay.structuredContent, { ...saved, reused: true, deduplication: "key" });
    assert.equal(reopened.data.chats.length, 2);
  } finally { reopened.close(); }
});

test("distinct bearer tokens isolate P1 and P2 and scope checks precede replay", async t => {
  const { connect, upload, store } = await fixture(t, env);
  const { id: paperId } = await upload();
  const [one, two, reader] = await Promise.all(entries.map(entry => connect(entry.token)));
  const args = { paperId, content: "Same note", idempotencyKey: "shared" };
  const results = await Promise.all([one, two].map(client => call(client, "save_note", args)));
  assert.notEqual(results[0].resultId, results[1].resultId);
  for (const [index, client] of [one, two].entries()) {
    assert.equal((await call(client, "save_note", args)).resultId, results[index].resultId);
    assert.equal((await call(client, "save_note", { paperId, content: args.content })).resultId, results[index].resultId);
  }
  await assert.rejects(reader.callTool({ name: "save_note", arguments: args }), /403|scope/i);
  const rows = store.db.prepare("SELECT * FROM agent_operations").all();
  const expected = "tok_" + createHash("sha256").update(entries[0].token).digest("hex").slice(0, 16);
  assert.deepEqual(new Set(rows.map(row => row.principal_id)), new Set([expected, "second.writer"]));
  assert.equal(store.data.annotations.length, 2);
  assert.doesNotMatch(JSON.stringify(rows), /example-write|Same note/);
  const config = mcpConfig({ ...env, PAPER_WORKBENCH_MCP_ENABLED: "1" });
  const auth = authenticate({ headersDistinct: { authorization: ["Bearer " + entries[0].token] } }, config);
  assert.deepEqual(auth, { token: "", clientId: expected, scopes: ["write"] });
  for (const id of ["", "has space", "bad/path", "second.writer", entries[1].token, null])
    assert.throws(() => mcpConfig({ PAPER_WORKBENCH_MCP_ENABLED: "1",
      PAPER_WORKBENCH_MCP_TOKENS: JSON.stringify([{ ...entries[0], id }, entries[1]]) }));
});

test("REST snapshots queued during a write cannot erase the new row", async t => {
  const { upload, store } = await fixture(t, env);
  const paper = await upload();
  const saving = writeTools.save_note.run(store, { paperId: paper.id, content: "Persist" }, undefined, { principalId: "writer" });
  paper.favorite = true;
  const rest = store.save();
  await Promise.all([saving, rest]);
  const reopened = await new Store(store.directory).init();
  try {
    assert.equal(reopened.paper(paper.id).favorite, true);
    assert.equal(reopened.data.annotations[0].body, "Persist");
    assert.equal(count(reopened), 1);
  } finally { reopened.close(); }
});

test("different keys for one in-flight fingerprint merge while changed payloads conflict", async t => {
  const { upload, store, events } = await fixture(t, env);
  const paper = await upload();
  const before = events.revision;
  const write = (idempotencyKey, content = "one note") => writeTools.save_note.run(store,
    { paperId: paper.id, content, idempotencyKey }, undefined, { principalId: "writer" });
  const atomic = t.mock.method(store, "atomicWrite");
  const first = write("first");
  const second = write("second");
  const changed = assert.rejects(write("second", "conflicting note"), error => error.status === 409);
  const [a, b] = await Promise.all([first, second, changed]);
  assert.equal(atomic.mock.callCount(), 1);
  assert.equal(b.structuredContent.deduplication, "fingerprint");
  assert.equal(a.structuredContent.resultId, b.structuredContent.resultId);
  for (const key of ["first", "second"])
    assert.equal((await write(key)).structuredContent.deduplication, "key");
  assert.equal(events.revision, before + 1);
  assert.equal(store.data.annotations.length, 1);
});

test("source revision is checked again after waiting for earlier writes", async t => {
  const { upload, store } = await fixture(t, env);
  const paper = await upload();
  const args = { paperId: paper.id, content: "Stale", expectedSourceRevision: paper.sourcePdfRevision };
  let release;
  store.queue = new Promise(resolve => { release = resolve; });
  const pending = writeTools.save_note.run(store, args, undefined, { principalId: "writer" });
  await new Promise(resolve => setImmediate(resolve));
  paper.sourcePdfRevision = "0".repeat(64);
  release();
  await assert.rejects(pending, error => error.status === 409);
  assert.equal(count(store), 0);
  assert.deepEqual(store.data.annotations, []);
});
