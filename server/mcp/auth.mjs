import { createHash, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import { assertUniqueJsonKeys } from "../json.mjs";

const digest = token => createHash("sha256").update(token).digest();
const tokenPattern = /^[A-Za-z0-9._~+/-]+=*$/;
const validScopes = new Set(["read", "write", "external"]);
const loopback = ["127.0.0.1", "localhost", "[::1]"];

function invalid(field) {
  throw new Error(`Invalid PAPER_WORKBENCH_MCP_${field} configuration.`);
}

function credentials(env) {
  let entries;
  if (env.PAPER_WORKBENCH_MCP_TOKENS !== undefined) {
    if (env.PAPER_WORKBENCH_MCP_TOKEN || env.PAPER_WORKBENCH_MCP_SCOPES) invalid("TOKENS");
    const raw = env.PAPER_WORKBENCH_MCP_TOKENS;
    try {
      assertUniqueJsonKeys(raw);
      entries = JSON.parse(raw);
    } catch { invalid("TOKENS"); } // JSON parse errors can contain the secret.
  } else {
    entries = [{ token: env.PAPER_WORKBENCH_MCP_TOKEN, scopes: env.PAPER_WORKBENCH_MCP_SCOPES ?? "read" }];
  }
  if (!Array.isArray(entries) || !entries.length) invalid("TOKENS");
  const seen = new Set();
  const principals = new Set();
  return entries.map(entry => {
    const { token, scopes, id } = entry ?? {};
    if (typeof token !== "string" || !tokenPattern.test(token) || seen.has(token)) invalid("TOKENS");
    seen.add(token);
    const list = typeof scopes === "string" ? scopes.trim().split(/[\s,]+/) : scopes;
    if (!Array.isArray(list) || !list.length || list.some(s => !validScopes.has(s))) invalid("SCOPES");
    const hash = digest(token);
    if (id !== undefined && (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(id))) invalid("TOKENS");
    const principalId = id ?? `tok_${hash.subarray(0, 8).toString("hex")}`;
    if (principals.has(principalId) || entries.some(item => item?.token === principalId)) invalid("TOKENS");
    principals.add(principalId);
    return { hash, principalId, scopes: [...new Set(list)] };
  });
}

// Match the raw authority. URL parsing alone also accepts userinfo, paths,
// backslashes and non-canonical numeric addresses.
function authority(value) {
  const match = /^(\[[a-f\d:]+\]|[a-z\d.-]+)(?::([1-9]\d{0,4}))?$/i.exec(value);
  if (!match || Number(match[2]) > 65535) return null;
  const host = match[1].toLowerCase();
  if (host.startsWith("[")) {
    if (!isIPv6(host.slice(1, -1))) return null;
  } else if (host.length > 253 || host.split(".").some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) {
    return null;
  }
  return { host, port: match[2] };
}

function allowlist(raw, fallback) {
  return raw ? raw.split(",").map(value => value.trim().toLowerCase()) : fallback;
}

export function publicWebOrigin(value) {
  if (!value) return null;
  const match = /^https?:\/\/(.+)$/i.exec(value);
  const parsed = match && authority(match[1]);
  if (parsed) {
    try {
      const url = new URL(value);
      if (url.hostname === parsed.host || parsed.host.startsWith("[")) return url.origin;
    } catch { /* Invalid numeric address. */ }
  }
  throw new Error("Invalid PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN configuration.");
}

export function mcpConfig(env = process.env) {
  if (env.PAPER_WORKBENCH_MCP_ENABLED !== "1" && !env.PAPER_WORKBENCH_MCP_PORT) return null;
  const rawPort = env.PAPER_WORKBENCH_MCP_PORT || "4319";
  if (!/^[1-9]\d{0,4}$/.test(rawPort) || Number(rawPort) > 65535) invalid("PORT");
  const bind = env.PAPER_WORKBENCH_MCP_HOST || "127.0.0.1";
  const parsed = authority(isIPv6(bind) ? `[${bind}]` : bind);
  if (!parsed || parsed.port) invalid("HOST");
  const host = parsed.host.startsWith("[") ? parsed.host.slice(1, -1) : parsed.host;
  const defaults = loopback.includes(parsed.host) || ["0.0.0.0", "[::]"].includes(parsed.host)
    ? loopback : [parsed.host];
  const hosts = allowlist(env.PAPER_WORKBENCH_MCP_ALLOWED_HOSTS, defaults);
  if (hosts.some(value => !authority(value))) invalid("ALLOWED_HOSTS");
  const origins = allowlist(env.PAPER_WORKBENCH_MCP_ALLOWED_ORIGINS, []);
  for (const origin of origins) {
    const match = /^https?:\/\/(.+)$/.exec(origin);
    if (!match || !authority(match[1])) invalid("ALLOWED_ORIGINS");
  }
  const importHosts = allowlist(env.PAPER_WORKBENCH_MCP_IMPORT_ALLOWED_HOSTS, []);
  if (importHosts.some(value => !authority(value) || authority(value).port)) invalid("IMPORT_ALLOWED_HOSTS");
  return { host, port: Number(rawPort), hosts, origins, credentials: credentials(env),
    importHosts: [...new Set(["arxiv.org", ...importHosts])],
    webOrigin: publicWebOrigin(env.PAPER_WORKBENCH_PUBLIC_WEB_ORIGIN) };
}

export function trustedRequest(request, config) {
  const { host, origin } = request.headersDistinct;
  if (host?.length !== 1) return false;
  const parsed = authority(host[0]);
  if (!parsed) return false;
  const samePort = !parsed.port || Number(parsed.port) === request.socket.localPort;
  if (!config.hosts.includes(host[0].toLowerCase()) && !(samePort && config.hosts.includes(parsed.host))) return false;
  return !origin || (origin.length === 1 && config.origins.includes(origin[0].toLowerCase()));
}

export function authenticate(request, config) {
  const values = request.headersDistinct.authorization;
  if (values?.length !== 1) return null;
  const token = /^Bearer +(.+)$/i.exec(values[0])?.[1];
  if (!token || !tokenPattern.test(token)) return null;
  const hash = digest(token);
  let match;
  for (const credential of config.credentials) {
    if (timingSafeEqual(hash, credential.hash)) match = credential;
  }
  return match ? { token: "", clientId: match.principalId, scopes: [...match.scopes] } : null;
}
