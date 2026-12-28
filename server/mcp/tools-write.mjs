import { z } from "zod";
import { randomUUID } from "node:crypto";
import { executeWrite } from "../idempotency.mjs";
import { ApiError } from "../network.mjs";
import { validateAgentTaskId } from "../activity-task.mjs";
import { validateAnnotation } from "../annotations.mjs";
import { groundCitations } from "../citation-grounding.mjs";
import { currentFigures, figuresRevision } from "../figures.mjs";
import { prepareInsights, validateAgentSource, validateMarkdown } from "../insights.mjs";
import { validateLanguage } from "../models.mjs";
import { appendReadingVersion, readingState } from "../reading.mjs";
import { importActivity, importAnswer } from "../services/agent-import.mjs";
import { toolResult, webUrl } from "./results.mjs";

const text = max => z.string().trim().min(1).max(max);
const id = z.string().min(1).max(200).regex(/^(?!\s*$)[^\x00-\x1f]+$/);
const page = z.int().positive();
const common = { paperId: id, agent: text(100).optional(), idempotencyKey: id.optional() };
const revision = { expectedSourceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() };
const interactive = z.strictObject({
  schemaVersion: z.literal(1),
  blocks: z.array(z.strictObject({
    id, type: z.enum(["concept", "figure", "question"]),
    title: z.string().optional(), text: z.string().optional(), figureId: id.optional(),
    explanation: z.string().optional(), question: z.string().optional(), answer: z.string().optional(),
    citations: z.array(z.strictObject({ page: page.optional(), label: z.string().optional() })).max(8),
  })).min(1).max(24),
});

function write(operation, description, fields, handler) {
  return {
    description, inputSchema: z.strictObject({ ...common, ...fields }),
    async run(store, args, signal, { principalId, webOrigin, reportJobs }) {
      if (args.agentTaskId !== undefined) args.agentTaskId = validateAgentTaskId(args.agentTaskId);
      if (args.language !== undefined) args.language = validateLanguage(args.language);
      const source = validateAgentSource({ agent: args.agent ?? "MCP" });
      const plan = handler(args, source, signal, store);
      const result = await executeWrite(store, {
        principalId, operation, args, signal, ...plan,
        apply(data, paper, prepared) {
          if (plan.editPaper && reportJobs?.has(paper.id))
            throw new ApiError("A report is being generated. Retry after it finishes.", 409);
          return plan.apply(data, paper, prepared);
        },
      });
      return toolResult({ ...result, webUrl: webUrl(webOrigin, result) });
    },
  };
}

function reading(args, source, signal, store) {
  args.format ??= args.interactive ? "interactive" : "article";
  args.activate ??= true;
  args.focus ??= "";
  return {
    editPaper: true, destination: "reading",
    prepare: paper => groundCitations(validateMarkdown(args.markdown), paper, { signal, dataDir: store.directory }),
    apply(_data, paper, grounded) {
      const figures = currentFigures(paper);
      const known = new Set(figures.map(figure => figure.id));
      for (const [line] of grounded.markdown.matchAll(/^[ \t]*:::figure\b[^\r\n]*/gm)) {
        const marker = /^:::figure[ \t]+([\w-]+)$/.exec(line.trim());
        if (!marker || !known.has(marker[1])) throw new ApiError("Unknown or invalid :::figure ID in this paper.");
      }
      const { summary } = prepareInsights({
        source, summary: { language: args.language, markdown: grounded.markdown, format: args.format, interactive: args.interactive },
      }, { ...paper, figures });
      summary.source.citationLocations = grounded.stats;
      summary.figuresRevision = figuresRevision(paper);
      if (paper.sourcePdfRevision) summary.pdfRevision = paper.sourcePdfRevision;
      const previous = readingState(paper).activeReadingId;
      const version = appendReadingVersion(paper, summary, { style: args.style, focus: args.focus, figures });
      if (!args.activate && previous) paper.activeReadingId = previous;
      return { resultId: version.id, readingId: version.id, citationLocations: grounded.stats };
    },
  };
}

function translation({ target, readingId, language, markdown, figureCaptions }, source) {
  if (target !== "abstract" && !readingId) throw new ApiError("A fixed readingId is required.");
  if (target === "abstract" && (readingId || figureCaptions))
    throw new ApiError("Abstract translations cannot include readingId or figureCaptions.");
  if (target === "figure_captions" ? !figureCaptions || markdown !== undefined : !markdown)
    throw new ApiError("Provide only figureCaptions for figure_captions, or markdown for an article or abstract.");
  return {
    editPaper: true, destination: { target, readingId, language },
    apply(_data, paper) {
      const entry = { target: target === "abstract" ? "abstract" : "reading", readingId, language, markdown, figureCaptions };
      const update = prepareInsights({ source, translations: [entry] }, paper);
      const saved = readingId
        ? update.readingVersions.find(version => version.id === readingId).translations[language]
        : update.translations[language].abstract;
      const resultId = randomUUID();
      if (target === "figure_captions") {
        saved.captionSource = source;
        saved.captionTranslationId = resultId;
      } else saved.translationId = resultId;
      Object.assign(paper, update);
      return { resultId, target, readingId, language, figureCaptionsSourceHash: saved.figureCaptionsSourceHash };
    },
  };
}

function answer(args, source) {
  const { conversationId, newConversation, selectionQuote, selectionPage } = args;
  if (Boolean(conversationId) === (newConversation === true))
    throw new ApiError("Specify exactly one of conversationId or newConversation: true.");
  args.newConversation ??= false;
  args.selectionMode ??= "inherit";
  const override = args.selectionMode === "override";
  if (override !== Boolean(selectionQuote || selectionPage))
    throw new ApiError("Supply selectionQuote or selectionPage only with selectionMode override.");
  const metadata = override ? { quote: selectionQuote, page: selectionPage }
    : args.selectionMode === "clear" ? null : undefined;
  return {
    destination: conversationId ? { conversationId } : { newConversation: true },
    apply(data, paper) {
      const saved = importAnswer(data, paper, { ...args, source, metadata });
      return { resultId: saved.message.id, messageId: saved.message.id, conversationId: saved.conversationId };
    },
  };
}

function note({ content, quote, page, tags, color }, source) {
  return {
    destination: { page },
    apply(data, paper) {
      const annotation = validateAnnotation({ kind: "note", body: content, quote, page, tags, color }, paper);
      data.annotations.push({ ...annotation, source });
      return { resultId: annotation.id, annotationId: annotation.id, page };
    },
  };
}

function activity(args, source) {
  args.targetLanguage = validateLanguage(args.targetLanguage);
  return {
    destination: { sourceScope: args.sourceScope, readingId: args.readingId, page: args.page },
    apply(data, paper) {
      const { activity, reused } = importActivity(data, paper, {
        ...args, kind: args.kind === "translate" ? "translation" : "explanation", language: args.targetLanguage, source,
      });
      return { resultId: activity.id, activityId: activity.id, readingId: activity.readingId,
        page: args.page, ...(reused ? { reused, deduplication: "key" } : {}) };
    },
  };
}

export const writeTools = {
  save_reading: write("save_reading", "Append a grounded reading. Use existing :::figure IDs only. Set activate=false to keep the current version selected.", {
    ...revision, style: z.enum(["quick", "deep", "critical"]), language: text(40),
    format: z.enum(["article", "interactive"]).optional(), focus: z.string().trim().max(3000).optional(),
    markdown: text(200000), interactive: interactive.optional(), activate: z.boolean().optional(),
  }, reading),
  save_translation: write("save_translation", "Translate an abstract or fixed readingId. figure_captions requires all bound captions and an existing article in that language.", {
    ...revision, target: z.enum(["reading", "abstract", "figure_captions"]), readingId: id.optional(),
    language: text(40), markdown: text(200000).optional(), figureCaptions: z.record(z.string(), text(6000)).optional(),
  }, translation),
  save_answer: write("save_answer", "Append one exchange to a fixed conversationId or set newConversation=true. Selection defaults to inherit. Override uses selectionQuote and/or selectionPage.", {
    ...revision, conversationId: id.optional(), newConversation: z.boolean().optional(),
    question: text(12000), answer: text(200000), agentTaskId: id.optional(),
    selectionMode: z.enum(["inherit", "clear", "override"]).optional(), selectionQuote: text(12000).optional(), selectionPage: page.optional(),
  }, answer),
  save_note: write("save_note", "Save a source note with optional quote and one-based page. No highlight geometry.", {
    ...revision, content: text(50000), quote: text(12000).optional(), page: page.optional(),
    tags: z.array(text(80)).max(20).optional(), color: z.enum(["yellow", "green", "blue", "pink", "purple"]).optional(),
  }, note),
  save_activity: write("save_activity", "Record a passage translation or explanation. Preserve the exact selection and task UUID. Use readingId with sourceScope=reading.", {
    kind: z.enum(["translate", "explain"]), quote: z.string().min(1).max(12000), result: text(50000),
    targetLanguage: text(40).optional(), sourceScope: z.enum(["pdf", "source-text", "reading", "abstract"]).optional(),
    readingId: id.optional(), page: page.optional(), agentTaskId: id.optional(),
  }, activity),
};
