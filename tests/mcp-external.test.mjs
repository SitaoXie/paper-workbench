import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { secureDownload, ApiError } from "../server/network.mjs";
import { externalTools, externalTimeoutMs } from "../server/mcp/tools-external.mjs";
import { outlinePdf } from "./fixtures/outline-pdf.mjs";
import { call, fixture } from "./helpers/mcp.mjs";

const env = {
  PAPER_WORKBENCH_MCP_TOKENS: JSON.stringify(["external", "write", "read", "write,external"].map(scopes =>
    ({ token: "example-" + scopes.replace(",", "-"), scopes }))),
  PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN: "http://localhost:4318",
};
const arxivId = "2401.12345";
const feed = { buffer: Buffer.from(`<feed><entry><id>http://arxiv.org/abs/${arxivId}</id><title>Paper</title>
  <summary>Only the abstract.</summary><author><name>Author</name></author></entry></feed>`) };

test("search_arxiv requires only external, uses the shared cache, and import requires both grants", async t => {
  let calls = 0;
  const { connect, store, web } = await fixture(t, env, { download: async (input, { signal, redirects }) => {
    assert.equal(new URL(input).hostname, "export.arxiv.org");
    assert.equal(redirects, 0);
    assert.ok(signal instanceof AbortSignal);
    calls++;
    return feed;
  } });
  for (const scope of ["external", "write", "read"]) {
    const client = await connect("example-" + scope);
    await assert.rejects(client.callTool({ name: "import_paper", arguments: { arxivId } }), /403|scope/i);
    if (scope !== "external")
      await assert.rejects(client.callTool({ name: "search_arxiv", arguments: { query: "example" } }), /403|scope/i);
  }
  assert.equal(calls, 0);
  const client = await connect("example-external");
  const args = { query: "example" };
  const first = await call(client, "search_arxiv", args);
  assert.equal(first.untrustedSourceData, true);
  assert.equal(first.papers[0].arxivId, arxivId);
  assert.equal((await call(client, "search_arxiv", args)).cached, true);
  assert.equal((await web.fetch("/api/search?q=example&source=arxiv")).status, 200);
  assert.equal(calls, 1);
  assert.equal(store.data.papers.length, 0);
});

test("an arXiv PDF failure degrades explicitly, duplicate imports share the existing paper", async t => {
  const signals = [];
  const { connect, store } = await fixture(t, env, { download: async (url, options) => {
    signals.push(options.signal);
    if (url.startsWith("https://export.arxiv.org/")) return feed;
    throw new ApiError("Unavailable", 502);
  } });
  const client = await connect("example-write-external");
  const saved = await call(client, "import_paper", { arxivId });
  assert.equal(saved.metadataOnly, true);
  assert.match(saved.sourceRevision, /^[a-f0-9]{64}$/);
  assert.equal(saved.webUrl, env.PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN + "/zh/?paper=" + saved.paperId);
  assert.equal(store.paper(saved.paperId).abstract, "Only the abstract.");
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  const duplicate = await call(client, "import_paper", { url: "https://arxiv.org/pdf/" + arxivId });
  assert.equal(duplicate.paperId, saved.paperId);
  assert.equal(duplicate.existing, true);
  assert.equal(store.data.papers.length, 1);
});

test("admin host extension permits an actual PDF and concurrent imports clean up duplicate files", async t => {
  const { connect, store } = await fixture(t, { ...env, PAPER_WORKBENCH_MCP_IMPORT_ALLOWED_HOSTS: "papers.example" }, {
    download: async url => ({ url, contentType: "application/pdf", buffer: outlinePdf() }),
  });
  const client = await connect("example-write-external", "legacy");
  const results = await Promise.all([1, 2].map(() => call(client, "import_paper", { url: "https://papers.example/paper.pdf" })));
  assert.equal(results[0].paperId, results[1].paperId);
  assert.equal(results[0].metadataOnly, false);
  assert.equal(results[0].sourceRevision, store.data.papers[0].sourcePdfRevision);
  assert.deepEqual(await readdir(join(store.directory, "pdfs")), [results[0].paperId + ".pdf"]);
});

test("non-allowlisted hosts, private DNS answers and redirect escapes fail before a second request", async t => {
  const seen = [];
  const requests = [];
  const download = (input, options) => secureDownload(input, {
    ...options,
    lookup: async host => {
      seen.push(host);
      return [{ address: host === "blocked.example" ? "127.0.0.1" : "8.8.8.8", family: 4 }];
    },
    requestImpl(url, _, respond) {
      requests.push(url.href);
      const request = new EventEmitter();
      queueMicrotask(() => {
        respond({ statusCode: 302, headers: { location: "https://outside.example/path" }, resume() {} });
        request.emit("close");
      });
      return request;
    },
  });
  const { connect, store } = await fixture(t, { ...env, PAPER_WORKBENCH_MCP_IMPORT_ALLOWED_HOSTS: "blocked.example,127.0.0.1" }, { download });
  const client = await connect("example-write-external");
  for (const url of ["https://outside.example", "http://127.1", "file:///etc/passwd", "https://arxiv.org.evil.example",
    "https://user@arxiv.org/", "https://arxiv.org:9001", "https://export.arxiv.org/api/query",
    "https://blocked.example/", "https://arxiv.org/redirect"]) {
    const result = await client.callTool({ name: "import_paper", arguments: { url } });
    assert.equal(result.isError, true, url);
  }
  assert.deepEqual(seen, ["blocked.example", "arxiv.org"]);
  assert.deepEqual(requests, ["https://arxiv.org/redirect"]);
  assert.equal(store.data.papers.length, 0);
});

test("SSRF rejection while fetching a PDF cannot turn into metadata-only success", async t => {
  const { store } = await fixture(t, env);
  const download = async url => {
    if (url.includes("/api/query")) return feed;
    throw Object.assign(new ApiError("Blocked"), { code: "SOURCE_ADDRESS_BLOCKED" });
  };
  await assert.rejects(externalTools.import_paper.run(store, { arxivId }, undefined, { download }), /Blocked/);
  await nextTurn();
  assert.equal(store.data.papers.length, 0);
});

test("one 45 second deadline aborts a stalled download and prevents late commits", async t => {
  const { store } = await fixture(t, env);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let signal, finish;
  const download = (_, options) => new Promise(resolve => { signal = options.signal; finish = resolve; });
  const job = externalTools.import_paper.run(store, { arxivId }, undefined, { download });
  assert.equal(externalTimeoutMs, 45000);
  t.mock.timers.tick(44999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(job, error => error.status === 504);
  assert.equal(signal.aborted, true);
  finish(feed);
  await nextTurn();
  assert.equal(store.data.papers.length, 0);
  t.mock.timers.reset();
});

test("caller cancellation after download but before commit prevents insertion", async t => {
  const { store } = await fixture(t, env);
  const controller = new AbortController();
  let release, arrived;
  const waiting = new Promise(resolve => { arrived = resolve; });
  store.queue = new Promise(resolve => { release = resolve; });
  const original = store.atomicWrite.bind(store);
  store.atomicWrite = (...args) => { arrived(); return original(...args); };
  const download = async url => ({ url, buffer: Buffer.from("<article>" + "Evidence ".repeat(20) + "</article>") });
  const job = externalTools.import_paper.run(store, { url: "https://arxiv.org/article" }, controller.signal, { download });
  await waiting;
  controller.abort();
  await assert.rejects(job, error => error.status === 499);
  release();
  await nextTurn();
  assert.equal(store.data.papers.length, 0);
});

test("HTTP disconnect propagates to the in-flight download signal", { timeout: 5000 }, async t => {
  const controller = new AbortController();
  let started;
  const downloading = new Promise(resolve => { started = resolve; });
  const { mcp, store } = await fixture(t, env, { download: async (_, { signal }) => {
    started(signal);
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("Cancelled");
  } });
  const response = mcp.fetch("/mcp", {
    method: "POST", signal: controller.signal,
    headers: { authorization: "Bearer example-write-external", accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
      params: { name: "import_paper", arguments: { url: "https://arxiv.org/article" } } }),
  }).catch(() => {});
  const signal = await downloading;
  const aborted = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  controller.abort();
  await aborted;
  await response;
  assert.equal(signal.aborted, true);
  assert.equal(store.data.papers.length, 0);
});
