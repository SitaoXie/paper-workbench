import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { Agent, request } from "undici";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createApp } from "../../server/index.mjs";
import { mcpConfig } from "../../server/mcp/auth.mjs";
import { createMcpHttpServer } from "../../server/mcp/http.mjs";
import { outlinePdf } from "../fixtures/outline-pdf.mjs";

async function serve(t, server, fallbackPort) {
  let dispatcher;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    // Sandboxes can deny even loopback bind. Still run HTTP/1.1 through
    // Undici and node:http (including real headers, framing and SSE).
    t.diagnostic("listen EPERM: using in-process HTTP/1.1 streams without a TCP port");
    dispatcher = new Agent({ connect({ port }, done) {
      const [client, peer] = duplexPair();
      peer.localPort = Number(port);
      peer.setTimeout = () => peer;
      client.once("close", () => peer.destroy());
      server.emit("connection", peer);
      peer.resume();
      queueMicrotask(() => done(null, client));
    } });
  }
  const base = `http://127.0.0.1:${server.address()?.port ?? fallbackPort}`;
  t.after(async () => {
    await dispatcher?.destroy();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  return {
    base,
    fetch: (url, init) => fetch(new URL(url, base), { ...init, dispatcher }),
    request: (path, options) => request(base + path, { ...options, dispatcher }),
  };
}

export async function fixture(t, env = { PAPER_WORKBENCH_MCP_TOKEN: "example-read" }, services = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "pwb-mcp-"));
  let externalCalls = 0;
  const deny = () => { externalCalls++; throw new Error("Unexpected external call"); };
  const app = await createApp({ dataDir, download: deny, fetchImpl: deny });
  const { store, events } = app.locals;
  const config = mcpConfig({ PAPER_WORKBENCH_MCP_ENABLED: "1", ...env });
  const mcp = await serve(t, createMcpHttpServer(store, config, { ...app.locals.mcpServices, ...services }), 4319);
  const web = await serve(t, createServer(app), 4318);
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    events.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
    assert.equal(externalCalls, 0);
  });
  async function connect(token = "example-read", mode = "auto") {
    const client = new Client({ name: "workbench-test", version: "1" }, { versionNegotiation: { mode } });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", mcp.base), {
      fetch: mcp.fetch, requestInit: { headers: { authorization: "Bearer " + token } },
      onInsufficientScope: "throw",
    });
    await client.connect(transport);
    assert.equal(transport.sessionId, undefined);
    return client;
  }
  async function upload(bytes = outlinePdf()) {
    const body = new FormData();
    body.append("file", new Blob([bytes], { type: "application/pdf" }), "source.pdf");
    const response = await web.fetch("/api/upload", { method: "POST", body });
    assert.equal(response.status, 201);
    return store.paper((await response.json()).paper.id);
  }
  return { mcp, web, store, events, connect, upload };
}

export async function call(client, name, args = {}) {
  const reply = await client.callTool({ name, arguments: args });
  assert.ok(!reply.isError, reply.content[0].text);
  assert.deepEqual(reply.content.map(block => block.type), ["text"]);
  assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
  return reply.structuredContent;
}
