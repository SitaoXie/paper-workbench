#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// Relay JSON-RPC frames unchanged. The running listener owns all tools,
// authentication, resource discovery, persistence and scope decisions.
export async function startProxy({ env = process.env, stdin = process.stdin, stdout = process.stdout, fetchImpl = fetch } = {}) {
  const url = new URL(env.PAPER_WORKBENCH_MCP_URL);
  const token = env.PAPER_WORKBENCH_MCP_TOKEN;
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error("Invalid MCP proxy configuration.");
  const local = new StdioServerTransport(stdin, stdout);
  const remote = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: "Bearer " + token } },
    fetch: (input, init) => fetchImpl(input, { ...init, redirect: "error" }),
    onInsufficientScope: "throw",
  });
  const requests = new Map();
  function fail(id) {
    if (!requests.delete(id)) return;
    void local.send({ jsonrpc: "2.0", id, error: { code: -32603, message: "MCP request failed. Check the endpoint, token and scopes." } });
  }
  remote.onmessage = message => {
    if ("id" in message && !("method" in message)) {
      const request = requests.get(message.id);
      if (request?.method === "initialize" && message.result?.protocolVersion)
        remote.setProtocolVersion(message.result.protocolVersion);
      requests.delete(message.id);
    }
    void local.send(message);
  };
  local.onmessage = message => {
    if (message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      requests.get(id)?.controller.abort();
      requests.delete(id);
    }
    const request = "id" in message && "method" in message;
    const controller = new AbortController();
    if (request) requests.set(message.id, { controller, method: message.method });
    void remote.send(message, {
      requestSignal: controller.signal,
      onRequestStreamEnd: () => { if (request) fail(message.id); },
    }).catch(() => { if (request) fail(message.id); });
  };
  local.onclose = () => {
    requests.clear();
    void remote.close();
  };
  await remote.start();
  await local.start();
  return local;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startProxy().catch(() => {
    console.error("Cannot start MCP proxy. Check PAPER_WORKBENCH_MCP_URL and PAPER_WORKBENCH_MCP_TOKEN.");
    process.exitCode = 1;
  });
}
