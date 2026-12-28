import { createServer } from "node:http";
import { once } from "node:events";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { authenticate, mcpConfig, trustedRequest } from "./auth.mjs";
import { createWorkbenchMcpServer } from "./server.mjs";

const maxRequestBodySize = 256 * 1024;

export function createMcpHttpServer(store, config, services = {}) {
  const options = { ...services, webOrigin: config.webOrigin, importHosts: config.importHosts };
  const handler = createMcpHandler(
    ({ authInfo }) => createWorkbenchMcpServer(store, authInfo, options),
    { legacy: "stateless", maxRequestBodySize, maxSubscriptions: 0, logger: {} },
  );
  const dispatch = toNodeHandler(handler, { maxRequestBodySize });
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (!trustedRequest(request, config)) return response.writeHead(403).end();
    if (request.url === "/healthz" && request.method === "GET")
      return response.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    if (request.url !== "/mcp") return response.writeHead(404).end();
    const auth = authenticate(request, config);
    if (!auth) return response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    request.auth = auth;
    delete request.headers.authorization;
    dispatch(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.once("close", () => void handler.close());
  return server;
}

export async function startMcpListener(store, env = process.env, services) {
  const config = mcpConfig(env);
  if (!config) return null;
  if (config.port === Number(env.PORT || 4318)) throw new Error("MCP and Web must use separate ports.");
  const server = createMcpHttpServer(store, config, services);
  server.listen(config.port, config.host);
  await once(server, "listening");
  return server;
}
