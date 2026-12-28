import { ApiError } from "./network.mjs";
import { contentHash } from "./storage.mjs";
import { coverage, paperById } from "./services/evidence.mjs";

export const fingerprintWindowMs = 300_000;
const pendingByStore = new WeakMap();

// Sort object fields only. Array order, Markdown whitespace, language and
// explicit selection state are part of the operation.
function digest(value) {
  return contentHash(JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item));
}

function conflict() {
  throw new ApiError("This idempotency key is already bound to a different request.", 409);
}

function replay(row, deduplication) {
  return { ...JSON.parse(row.result_refs), reused: true, deduplication };
}

export async function executeWrite(store, { principalId, operation, args, destination, signal, editPaper, prepare, apply }) {
  if (!principalId) throw new ApiError("An authenticated principal is required.", 403);
  const { idempotencyKey, expectedSourceRevision, ...normalizedPayload } = args;
  const { paperId, agentTaskId } = normalizedPayload;
  const key = idempotencyKey ?? (agentTaskId ? `task:${agentTaskId}` : null);
  const scope = [store.workspaceId, principalId, operation];
  const requestHash = digest({ normalizedPayload, expectedSourceRevision });

  function saveReceipt(db, fingerprint, refs, createdAt) {
    db.prepare(`INSERT INTO agent_operations
      (workspace_id, principal_id, operation, idempotency_key, fingerprint, request_hash, result_refs, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...scope, key, fingerprint, requestHash, refs, createdAt);
  }

  function lookup() {
    if (key) {
      const row = store.db.prepare(`SELECT request_hash, result_refs FROM agent_operations
        WHERE workspace_id=? AND principal_id=? AND operation=? AND idempotency_key=?`).get(...scope, key);
      if (row) {
        if (row.request_hash !== requestHash) conflict();
        return { result: replay(row, "key") };
      }
    }
    const paper = paperById(store, paperId);
    const revision = coverage(paper).sourceRevision;
    const fingerprint = digest({
      workspaceId: store.workspaceId, principalId, operation, paperId, destination,
      sourceRevision: expectedSourceRevision ?? revision, normalizedPayload,
    });
    const now = Date.now();
    const row = store.db.prepare(`SELECT created_at, result_refs FROM agent_operations
      WHERE workspace_id=? AND principal_id=? AND operation=? AND fingerprint=?
        AND created_at>? AND created_at<=? ORDER BY created_at DESC LIMIT 1`)
      .get(...scope, fingerprint, now - fingerprintWindowMs, now);
    if (row) {
      // Bind a newly supplied key without extending the original window or
      // touching any workspace rows (and hence without publishing an event).
      if (key) saveReceipt(store.db, fingerprint, row.result_refs, row.created_at);
      return { result: replay(row, "fingerprint") };
    }
    return { paper, revision, fingerprint };
  }

  const initial = lookup();
  if (initial.result) return initial.result;
  let pending = pendingByStore.get(store);
  if (!pending) pendingByStore.set(store, pending = new Map());
  const byKey = key && JSON.stringify([...scope, "key", key]);
  const byContent = JSON.stringify([...scope, "fingerprint", initial.fingerprint]);
  const running = byKey && pending.get(byKey);
  if (running) {
    if (running.requestHash !== requestHash) conflict();
    return { ...await running.job, reused: true, deduplication: "key" };
  }

  const matching = pending.get(byContent);
  const checkRevision = revision => {
    if (revision !== initial.revision || (expectedSourceRevision && revision !== expectedSourceRevision))
      throw new ApiError("Source revision changed. Read the current evidence before saving.", 409);
  };
  const job = Promise.resolve().then(async () => {
    if (matching) {
      const result = await matching.job;
      if (!key) return { ...result, reused: true, deduplication: "fingerprint" };
      // Different explicit keys may name the same in-flight payload.
      const cached = lookup();
      if (cached.result) return cached.result;
    }
    checkRevision(initial.revision);
    signal?.throwIfAborted();
    const prepared = await prepare?.(initial.paper);
    return store.atomicWrite({
      paperId: editPaper ? paperId : undefined,
      conversationId: args.conversationId,
    }, data => {
      // Recheck after grounding, other concurrent operations and queued REST saves.
      signal?.throwIfAborted();
      const current = lookup();
      if (current.result) return { result: current.result, skip: true };
      checkRevision(current.revision);
      const paper = data.papers.find(row => row.id === paperId);
      const refs = apply(data, paper, prepared);
      const result = {
        saved: true, reused: false, deduplication: "none", paperId, sourceRevision: current.revision, ...refs,
      };
      return { result, beforeCommit(db) {
        signal?.throwIfAborted();
        saveReceipt(db, current.fingerprint, JSON.stringify(result), Date.now());
      } };
    });
  });
  const entry = { job, requestHash };
  if (byKey) pending.set(byKey, entry);
  if (!matching) pending.set(byContent, entry);
  try { return await job; }
  finally {
    if (byKey) pending.delete(byKey);
    if (!matching) pending.delete(byContent);
  }
}
