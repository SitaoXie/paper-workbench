import { z } from "zod";
import { libraryMatcher } from "../../shared/library-match.mjs";
import { presentChatMessage } from "../answer-presentation.mjs";
import { ApiError } from "../network.mjs";
import { searchPaperChunks } from "../question-context.mjs";
import { readingState } from "../reading.mjs";
import { publicPaper } from "../storage.mjs";
import { bibliography, coverage, evidenceLimits, figureEvidence, paperById, readPages } from "../services/evidence.mjs";
import { readingPolicy } from "./resources.mjs";
import { toolResult } from "./results.mjs";

const id = z.string().min(1).max(200);
const sections = ["manifest", "reading_list", "reading", "figures", "conversation_list", "notes", "activities", "contract"];

function search(store, { query, paperId, offset = 0, limit = 20 }) {
  if (paperId) {
    if (!query) throw new ApiError("Provide a query for in-paper excerpt search.");
    const paper = paperById(store, paperId);
    const source = paper.metadataOnly ? { text: paper.abstract } : paper;
    const hits = searchPaperChunks(source, query, offset + limit + 1);
    return toolResult({
      ...coverage(paper), query, hits: hits.slice(offset, offset + limit),
      nextOffset: hits.length > offset + limit ? offset + limit : null,
      coverage: "Keyword-matched excerpts only. Missing hits do not establish absence.",
    });
  }
  const matcher = query && libraryMatcher(query);
  const matches = store.data.papers.flatMap(paper => {
    if (!matcher) return [{ paper, rank: 0 }];
    const metadata = matcher.score([paper.title, ...(paper.authors || []), paper.abstract, ...(paper.tags || [])].join(" "));
    if (metadata) return [{ paper, rank: metadata + 10 }];
    if (paper.metadataOnly) return [];
    let rank = 0, searchPage;
    for (const page of paper.pages?.length ? paper.pages : [{ text: paper.text }]) {
      const score = matcher.score(page.text || "");
      if (score > rank) { rank = score; searchPage = page.number; }
      if (rank === 4) break;
    }
    return rank ? [{ paper, rank, searchPage }] : [];
  }).sort((a, b) => b.rank - a.rank);
  return toolResult({
    papers: matches.slice(offset, offset + limit).map(({ paper, searchPage }) => ({ ...bibliography(paper), searchPage })),
    total: matches.length, nextOffset: matches.length > offset + limit ? offset + limit : null,
    untrustedSourceData: true, pixelsProvided: false,
  });
}

async function context(store, { section, paperId, readingId }) {
  if (section !== "reading" && readingId) throw new ApiError("readingId applies only to section reading.");
  if (section === "contract") return toolResult(readingPolicy);
  if (!paperId) throw new ApiError("A paperId is required for this section.");
  const paper = paperById(store, paperId);
  const base = { paperId, section, untrustedSourceData: true, pixelsProvided: false };
  const belongs = row => row.paperId === paperId;
  switch (section) {
    case "manifest":
    case "figures": {
      const evidence = await figureEvidence(store, paper);
      if (section === "figures") return toolResult({ ...base, ...evidence });
      // Whitelist bibliographic fields. publicPaper(false) still contains
      // legacy reports, readings, translations and the full observation log.
      const { readingVersions, activeReadingId } = readingState(paper);
      return toolResult({
        ...base, ...bibliography(paper), ...coverage(paper), ...evidence, abstract: paper.abstract,
        activeReadingId, readingCount: readingVersions.length,
      });
    }
    case "reading_list": {
      const { activeReadingId, readingVersions } = readingState(paper);
      const readings = readingVersions.map(({ id, title, style, language, format, createdAt, translations }) =>
        ({ id, title, style, language, format, createdAt, translationLanguages: Object.keys(translations || {}) }));
      return toolResult({ ...base, activeReadingId, readings });
    }
    case "reading": {
      if (!readingId) throw new ApiError("Choose a fixed readingId from reading_list.");
      const reading = publicPaper(paper).readingVersions.find(item => item.id === readingId);
      if (!reading) throw new ApiError("Reading not found in this paper.", 404);
      return toolResult({ ...base, reading });
    }
    case "conversation_list": {
      const counts = new Map();
      for (const row of store.data.chats.filter(belongs))
        counts.set(row.conversationId, (counts.get(row.conversationId) ?? 0) + 1);
      const conversations = store.data.conversations.filter(belongs)
        .map(row => ({ ...row, messageCount: counts.get(row.id) || 0 }))
        .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
      const active = store.data.activeConversations[`paper:${paperId}`];
      return toolResult({ ...base, conversations, activeConversationId: conversations.find(c => c.id === active)?.id ?? null });
    }
    case "notes":
      return toolResult({ ...base, annotations: store.data.annotations.filter(row => belongs(row) && !row.deletedAt) });
    case "activities":
      return toolResult({ ...base, activities: store.data.activities.filter(belongs).reverse() });
  }
}

function conversation(store, { paperId, conversationId }) {
  paperById(store, paperId);
  const conversation = store.data.conversations.find(c => c.id === conversationId && c.paperId === paperId);
  if (!conversation) throw new ApiError("Conversation not found in this paper.", 404);
  const messages = store.data.chats.filter(m => m.conversationId === conversationId && m.paperId === paperId)
    .map(presentChatMessage);
  return toolResult({
    paperId, conversationId, conversation, selection: conversation.metadata ?? null, messages,
    pixelsProvided: false, untrustedSourceData: true,
  });
}

export const readTools = {
  search_papers: {
    description: "List local papers, search the library with query, or supply paperId and query for verbatim source excerpts. No remote search.",
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(300).optional(), paperId: id.optional(),
      limit: z.int().min(1).max(evidenceLimits.maxSearchResults).optional(), offset: z.int().nonnegative().optional(),
    }),
    run: search,
  },
  get_paper_context: {
    description: "Get one section. Supply paperId except for contract. Use reading_list then reading with a fixed readingId. Visual observations are unverified model output.",
    inputSchema: z.strictObject({ section: z.enum(sections), paperId: id.optional(), readingId: id.optional() }),
    run: context,
  },
  read_pages: {
    description: "Read 1–3 whole extracted PDF pages (one-based). For text or metadata omit pages and follow nextCursor. Check returnedPages and extractionIncomplete before citing.",
    inputSchema: z.strictObject({
      paperId: id, pages: z.array(z.int().positive()).min(1).max(evidenceLimits.maxPages).optional(),
      cursor: z.int().nonnegative().optional(),
    }),
    run: async (store, args) => toolResult(await readPages(store, args)),
  },
  get_conversation: {
    description: "Get all messages and the current selection for an exact paperId and conversationId, independent of the active chat.",
    inputSchema: z.strictObject({ paperId: id, conversationId: id }),
    run: conversation,
  },
};
