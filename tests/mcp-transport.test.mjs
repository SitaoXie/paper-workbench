import test from "node:test";
import assert from "node:assert/strict";
import { readingContract, readingPolicyIdentity } from "../server/reading-policy.mjs";
import { mcpConfig } from "../server/mcp/auth.mjs";
import { startMcpListener } from "../server/mcp/http.mjs";
import { call, fixture } from "./helpers/mcp.mjs";

const toolNames = ["search_papers", "get_paper_context", "read_pages", "get_conversation", "view_pdf_page", "view_pdf_region"];
const writeNames = ["save_reading", "save_translation", "save_answer", "save_note", "save_activity"];
const allNames = [...toolNames, ...writeNames, "search_arxiv", "import_paper"];
const resource = async (client, path) => {
  const uri = "paper-workbench://" + path;
  const { contents } = await client.readResource({ uri });
  assert.equal(contents[0].uri, uri);
  return JSON.parse(contents[0].text);
};
const token = "example-read";
const enabled = { PAPER_WORKBENCH_MCP_ENABLED: "1", PAPER_WORKBENCH_MCP_TOKEN: token };

test("opt-in defaults, explicit port, scope sets and fail-closed configuration", async () => {
  assert.equal(await startMcpListener(null, { PAPER_WORKBENCH_MCP_TOKEN: token }), null);
  await assert.rejects(startMcpListener(null, { ...enabled, PAPER_WORKBENCH_MCP_PORT: "4318" }), /separate ports/);
  const config = mcpConfig(enabled);
  assert.equal(config.port, 4319);
  assert.equal(config.host, "127.0.0.1");
  assert.deepEqual(config.credentials[0].scopes, ["read"]);
  assert.ok(!JSON.stringify(config).includes(token));
  const custom = mcpConfig({ PAPER_WORKBENCH_MCP_TOKEN: token, PAPER_WORKBENCH_MCP_PORT: "54321",
    PAPER_WORKBENCH_MCP_HOST: "::1", PAPER_WORKBENCH_MCP_SCOPES: "external,write" });
  assert.equal(custom.port, 54321);
  assert.equal(custom.host, "::1");
  assert.deepEqual(custom.credentials[0].scopes, ["external", "write"]);
  for (const bad of [
    { PAPER_WORKBENCH_MCP_TOKEN: "" }, { PAPER_WORKBENCH_MCP_PORT: "65536" },
    { PAPER_WORKBENCH_MCP_SCOPES: "admin" }, { PAPER_WORKBENCH_MCP_ALLOWED_HOSTS: "*" },
    { PAPER_WORKBENCH_MCP_ALLOWED_ORIGINS: "https://*" },
    { PAPER_WORKBENCH_MCP_TOKEN: "", PAPER_WORKBENCH_MCP_TOKENS: '[{"token":"example-read"' },
    { PAPER_WORKBENCH_MCP_TOKEN: "", PAPER_WORKBENCH_MCP_TOKENS: JSON.stringify(["read", "write"].map(scope => ({ token, scopes: [scope] }))) },
  ]) assert.throws(() => mcpConfig({ ...enabled, ...bad }), error => !error.message.includes(token));
});

test("only /healthz and /mcp are exposed; Host, exact Origin and bearer guards precede body parsing", async t => {
  const { mcp, web } = await fixture(t, {
    ...enabled, PAPER_WORKBENCH_MCP_ALLOWED_HOSTS: "127.0.0.1,reader.example:9443",
    PAPER_WORKBENCH_MCP_ALLOWED_ORIGINS: "https://reader.example:9443",
  });
  assert.notEqual(mcp.base, web.base);
  assert.deepEqual(await (await mcp.fetch("/healthz")).json(), { ok: true });
  const auth = { authorization: "Bearer " + token };
  for (const path of ["/", "/api/health", "/api/settings", "/api/usage", "/api/workspace", "/api/workspace/backup",
    "/api/papers", "/api/events", "/api/agent-skill", "/mcp/", "/.well-known/oauth-protected-resource"]) {
    assert.equal((await mcp.fetch(path, { headers: auth })).status, 404, path);
  }
  const post = async headers => {
    const result = await mcp.request("/mcp", { method: "POST", headers, body: "{" });
    assert.equal(result.headers["access-control-allow-origin"], undefined);
    assert.ok(!(await result.body.text()).includes(token));
    return result.statusCode;
  };
  for (const host of ["localhost", "reader.example", "reader.example:443", "127.0.0.1.evil", "127.0.0.1@evil.example", "127.1"])
    assert.equal(await post({ ...auth, host }), 403, host);
  for (const origin of ["null", "https://reader.example", "http://reader.example:9443", "https://reader.example:9443/", "https://evil.example"])
    assert.equal(await post({ ...auth, origin }), 403, origin);
  assert.equal(await post({ host: "reader.example:9443", origin: "https://reader.example:9443" }), 401);
  const accepted = await mcp.request("/mcp", {
    headers: { ...auth, host: "reader.example:9443", origin: "https://reader.example:9443" },
  });
  assert.equal(accepted.statusCode, 405); // A stateless endpoint has no GET event stream.
  await accepted.body.dump();
  for (const authorization of ["Basic " + token, "Bearer wrong", "Bearer " + token + "-suffix", "Bearer"])
    assert.equal(await post({ authorization }), 401);
  assert.equal((await mcp.fetch("/mcp")).status, 401);
  assert.equal((await mcp.fetch("/healthz", { headers: { origin: "null" } })).status, 403);
  assert.equal((await web.fetch("/api/papers")).status, 200);
  assert.equal((await web.fetch("/api/papers", { headers: { origin: "https://reader.example:9443" } })).status, 403);
  assert.equal((await web.fetch("/mcp", { method: "POST" })).status, 404);
});

test("default Origin policy rejects browser origins and body limits apply after authentication", async t => {
  const { mcp } = await fixture(t);
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const tooLarge = "x".repeat(256 * 1024 + 1);
  assert.equal((await mcp.fetch("/healthz", { headers: { origin: mcp.base } })).status, 403);
  const response = await mcp.fetch("/mcp", { method: "POST", headers, body: tooLarge });
  assert.equal(response.status, 413);
  assert.ok(!(await response.text()).includes(token));
});

test("SDK legacy and modern clients share the live Web store, thirteen flat tools and three resources", async t => {
  const { connect, upload } = await fixture(t);
  const legacy = await connect(token, "legacy");
  const modern = await connect();
  assert.match(legacy.getNegotiatedProtocolVersion(), /^2025-/);
  assert.equal(modern.getNegotiatedProtocolVersion(), "2026-07-28");
  assert.equal((await call(legacy, "search_papers")).total, 0);
  const paper = await upload();
  for (const client of [legacy, modern]) {
    assert.equal((await call(client, "search_papers")).papers[0].paperId, paper.id);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...allNames].sort());
    for (const tool of tools) {
      const readOnly = toolNames.includes(tool.name) || tool.name === "search_arxiv";
      assert.equal(tool.annotations.readOnlyHint, readOnly);
      assert.equal(tool.annotations.openWorldHint, ["search_arxiv", "import_paper"].includes(tool.name));
      assert.equal(tool.annotations.idempotentHint, readOnly || tool.name === "import_paper");
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"(oneOf|anyOf)"/);
      for (const [name, field] of Object.entries(tool.inputSchema.properties))
        if (!["interactive", "figureCaptions"].includes(name)) assert.notEqual(field.type, "object");
    }
    assert.equal((await client.listResources()).resources.length, 3);
    assert.deepEqual(await resource(client, "policy/reading-contract"), { ...readingPolicyIdentity, contract: readingContract });
    assert.equal((await resource(client, "policy/write-contract")).enabled, false);
    const caps = await resource(client, "workspace/capabilities");
    assert.deepEqual(caps.scopes, ["read"]);
    assert.equal(caps.version, client.getServerVersion().version);
    assert.deepEqual(caps.availableTools, toolNames);
    assert.equal(caps.limits.maxPages, 3);
  }
});

test("write and external grant no implicit read in either protocol era", async t => {
  const entries = ["write", "external", "read"].map(scope => ({ token: "example-" + scope, scopes: [scope] }));
  const { mcp, connect } = await fixture(t, { PAPER_WORKBENCH_MCP_TOKENS: JSON.stringify(entries) });
  const reader = await connect();
  for (const [scope, mode] of [["write", "legacy"], ["external", "auto"]]) {
    const restricted = await connect("example-" + scope, mode);
    const caps = await resource(restricted, "workspace/capabilities");
    assert.deepEqual(caps.scopes, [scope]);
    assert.deepEqual(caps.tools, allNames);
    assert.deepEqual(caps.availableTools, scope === "write" ? writeNames : ["search_arxiv"]);
    const policy = await resource(restricted, "policy/write-contract");
    assert.equal(policy.enabled, scope === "write");
    assert.deepEqual(policy.availableTools, caps.availableTools);
    assert.equal(policy.idempotency.fingerprintWindowMs, 300000);
    assert.deepEqual(policy.requiredScopes.import_paper, ["write", "external"]);
    assert.ok(!JSON.stringify(caps).includes("example-"));
    await assert.rejects(restricted.callTool({ name: "search_papers", arguments: {} }), /scope|403/i);
    for (const name of toolNames) {
      const response = await mcp.fetch("/mcp", {
        method: "POST", headers: {
          authorization: "Bearer example-" + scope, "content-type": "application/json", accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
      });
      assert.equal(response.status, 403, name);
      assert.ok(!(await response.text()).includes("example-"));
    }
    assert.equal((await call(reader, "search_papers")).total, 0);
  }
});

test("all scope combinations expose exactly the callable tools in both resources", async t => {
  const entries = [["read", "write"], ["read", "external"], ["write", "external"], ["read", "write", "external"]]
    .map((scopes, i) => ({ token: "example-pair-" + i, scopes }));
  const { connect } = await fixture(t, { PAPER_WORKBENCH_MCP_TOKENS: JSON.stringify(entries) });
  for (const { token, scopes } of entries) {
    const client = await connect(token);
    const expected = [
      ...(scopes.includes("read") ? toolNames : []),
      ...(scopes.includes("write") ? writeNames : []),
      ...(scopes.includes("external") ? ["search_arxiv"] : []),
      ...(scopes.includes("write") && scopes.includes("external") ? ["import_paper"] : []),
    ];
    for (const path of ["policy/write-contract", "workspace/capabilities"]) {
      const doc = await resource(client, path);
      assert.deepEqual(doc.tools, allNames);
      assert.deepEqual(doc.availableTools, expected);
      for (const name of toolNames) assert.deepEqual(doc.requiredScopes[name], ["read"]);
      for (const name of writeNames) assert.deepEqual(doc.requiredScopes[name], ["write"]);
      assert.deepEqual(doc.requiredScopes.search_arxiv, ["external"]);
      assert.deepEqual(doc.requiredScopes.import_paper, ["write", "external"]);
      assert.doesNotMatch(JSON.stringify(doc), /example-pair-/);
    }
  }
});
