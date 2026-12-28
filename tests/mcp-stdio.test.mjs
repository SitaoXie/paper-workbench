import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Client } from "@modelcontextprotocol/client";
import { startProxy } from "../scripts/paper-workbench-mcp.mjs";
import { call, fixture } from "./helpers/mcp.mjs";

test("stdio relay passes both protocol eras, SSE results and sanitized scope errors to the live listener", async t => {
  const { mcp, upload } = await fixture(t);
  const paper = await upload();
  for (const mode of ["legacy", "auto"]) {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const env = { PAPER_WORKBENCH_MCP_URL: mcp.base + "/mcp", PAPER_WORKBENCH_MCP_TOKEN: "example-read" };
    const proxy = await startProxy({ stdin, stdout, env, fetchImpl: mcp.fetch });
    const client = new Client({ name: "stdio-test", version: "1" }, { versionNegotiation: { mode } });
    try {
      await client.connect(new StdioServerTransport(stdout, stdin));
      assert.equal((await client.listTools()).tools.length, 13);
      assert.equal((await call(client, "search_papers")).papers[0].paperId, paper.id);
      await assert.rejects(client.callTool({ name: "save_note", arguments: { paperId: paper.id, content: "Test" } }),
        error => /scopes/.test(error.message) && !error.message.includes(env.PAPER_WORKBENCH_MCP_TOKEN));
    } finally {
      await client.close();
      await proxy.close();
    }
  }
});

test("stdio relay refuses credentials in URLs and missing tokens", async () => {
  for (const env of [{}, { PAPER_WORKBENCH_MCP_URL: "http://localhost/mcp" },
    { PAPER_WORKBENCH_MCP_URL: "https://user:pass@example.org/mcp", PAPER_WORKBENCH_MCP_TOKEN: "example" }])
    await assert.rejects(startProxy({ env }));
});
