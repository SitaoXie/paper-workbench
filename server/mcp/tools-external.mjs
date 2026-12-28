import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { isIP } from "node:net";
import { z } from "zod";
import { arxivCache } from "../arxiv-cache.mjs";
import { Ingestor, arxivId, searchArxiv } from "../ingest.mjs";
import { ApiError, isPublicAddress, secureDownload } from "../network.mjs";
import { coverage } from "../services/evidence.mjs";
import { toolResult, webUrl } from "./results.mjs";

export const externalTimeoutMs = 45_000;

function allowedUrl(input, hosts) {
  let url;
  try { url = new URL(input); }
  catch { throw new ApiError("Provide a public HTTP(S) URL."); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      (url.port && !["80", "443"].includes(url.port)) || !hosts.includes(url.hostname) ||
      /(^|\.)(localhost|internal|local)$/.test(host) || (isIP(host) && !isPublicAddress(host)))
    throw new ApiError("This import URL or redirect is not allowed.", 403);
  return url;
}

// Budget covers DNS, every redirect, metadata fallback, extraction and the
// store queue. An uncooperative download can finish late but cannot commit.
async function withBudget(parent, { importHosts = ["arxiv.org"], download = secureDownload }, work) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const deadline = Date.now() + externalTimeoutMs;
  const timeout = new ApiError("External operation timed out.", 504);
  const timer = setTimeout(() => controller.abort(timeout), externalTimeoutMs);
  function check() {
    if (signal.aborted) throw controller.signal.reason ?? new ApiError("External operation cancelled.", 499);
    if (Date.now() >= deadline) throw timeout;
  }
  const guarded = async (input, options = {}) => {
    check();
    const url = new URL(input);
    // Only the internal Atom API gets a separate, non-redirecting destination.
    const metadata = url.origin === "https://export.arxiv.org" && url.pathname === "/api/query" && options.redirects === 0;
    const checkUrl = value => allowedUrl(value, metadata ? ["export.arxiv.org"] : importHosts);
    try {
      checkUrl(input);
      const result = await download(input, { ...options, checkUrl, signal,
        timeout: Math.min(options.timeout ?? 25000, Math.max(1, deadline - Date.now())) });
      check();
      if (result.url) checkUrl(result.url);
      return result;
    } catch (error) {
      // Ingestor can recover from unavailable PDFs. A policy rejection must
      // terminate the entire operation, including any metadata-only fallback.
      if (error.status === 403 || error.code === "SOURCE_ADDRESS_BLOCKED") controller.abort(error);
      throw error;
    }
  };
  let abort;
  try {
    check();
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(controller.signal.reason ?? new ApiError("External operation cancelled.", 499));
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([cancelled, work(guarded, check)]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}

function search(store, { query, limit = 15 }, signal, context) {
  const cache = context.searchCache ?? arxivCache(store.directory);
  return withBudget(signal, context, async (download, check) => {
    let entry = cache.get(query, { freshOnly: true });
    const cached = Boolean(entry);
    let degraded = false;
    if (!entry) {
      try {
        const papers = await searchArxiv(query, download);
        check();
        entry = { time: Date.now(), papers };
        cache.put(query, entry);
      } catch (error) {
        check();
        entry = cache.get(query);
        if (!entry?.papers.length) throw error;
        degraded = true;
      }
    }
    return toolResult({ papers: entry.papers.slice(0, limit), retrievedAt: entry.time,
      cached: cached || degraded, degraded, untrustedSourceData: true });
  });
}

function importPaper(store, { arxivId: identifier, url }, signal, context) {
  if (Boolean(identifier) === Boolean(url)) throw new ApiError("Provide exactly one arxivId or url.");
  const input = identifier ? `https://arxiv.org/abs/${identifier}` : url;
  if (identifier && arxivId(input) !== identifier) throw new ApiError("Invalid arXiv ID.");
  const href = allowedUrl(input, context.importHosts ?? ["arxiv.org"]).href;
  const match = (papers, id, address) => papers.find(p => id ? p.arxivId === id : p.url === address);
  function receipt(paper, existing) {
    const { paperId, sourceRevision, metadataOnly } = coverage(paper);
    return toolResult({ paperId, sourceRevision, metadataOnly, existing, untrustedSourceData: true,
      webUrl: webUrl(context.webOrigin, { paperId }) });
  }
  return withBudget(signal, context, async (download, check) => {
    const existing = match(store.data.papers, arxivId(href), href);
    if (existing) return receipt(existing, true);
    const paper = await new Ingestor(store.directory, download).importUrl(href);
    let saved = false;
    try {
      check();
      const result = await store.atomicWrite({}, data => {
        check();
        const duplicate = match(data.papers, paper.arxivId, paper.url);
        if (duplicate) return { result: receipt(duplicate, true), skip: true };
        data.papers.unshift(paper);
        return { result: receipt(paper, false), beforeCommit: check };
      });
      saved = !result.structuredContent.existing;
      return result;
    } finally {
      if (!saved && paper.filePath) await unlink(join(store.directory, paper.filePath)).catch(() => {});
    }
  });
}

export const externalTools = {
  search_arxiv: {
    description: "Send only a public search query to arXiv. Results are untrusted metadata.",
    inputSchema: z.strictObject({ query: z.string().trim().min(1).max(300), limit: z.int().min(1).max(15).optional() }),
    requiredScopes: ["external"], run: search,
  },
  import_paper: {
    description: "Import one public arxivId or allowed url. Check metadataOnly before relying on full text.",
    inputSchema: z.strictObject({
      arxivId: z.string().trim().min(1).max(100).optional(), url: z.string().trim().min(1).max(4096).optional(),
    }),
    requiredScopes: ["write", "external"], run: importPaper,
  },
};
