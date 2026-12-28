import { randomUUID } from "node:crypto";
import { ApiError } from "../network.mjs";
import { validateAgentSource, validateMarkdown } from "../insights.mjs";
import { validateLanguage, validateAssistResult } from "../models.mjs";
import { readingState } from "../reading.mjs";
import { selectionPageBinding } from "../source-selection.mjs";
import { existingTaskActivity, validateAgentTaskId } from "../activity-task.mjs";

export const conversationKey = (paperId) =>
  paperId ? `paper:${paperId}` : "global";

export function newQuestionConversation(data, paperId, metadata, activate = true) {
  const conversation = {
    id: randomUUID(),
    paperId,
    title: "New conversation",
    kind: "question",
    ...(metadata ? { metadata } : {}),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  data.conversations.unshift(conversation);
  if (activate) data.activeConversations[conversationKey(paperId)] = conversation.id;
  return conversation;
}

export function validateQuestionMetadata(body, paper) {
  if (body.kind !== undefined && body.kind !== "question") throw new ApiError("Conversation kind must be question.");
  if (body.metadata === undefined) return undefined;
  if (!paper || !body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata))
    throw new ApiError("Question metadata requires a paper context.");
  const { quote, sourceScope, readingId } = body.metadata;
  const result = {};
  if (quote !== undefined) result.quote = validateMarkdown(quote, "quote", 12000);
  if (sourceScope !== undefined) {
    if (!["pdf", "source-text", "reading", "abstract"].includes(sourceScope))
      throw new ApiError("Question sourceScope must be pdf, source-text, reading, or abstract.");
    if (sourceScope !== "pdf" && (body.metadata.page !== undefined || body.metadata.pages !== undefined))
      throw new ApiError("Non-PDF question selections must not claim page or pages.");
    if (sourceScope === "pdf" && !paper.filePath)
      throw new ApiError("A PDF selection requires a locally imported PDF.");
    if (sourceScope === "source-text" && paper.filePath)
      throw new ApiError("Select PDF passages using the pdf source scope.");
    if (sourceScope === "abstract" && !paper.abstract)
      throw new ApiError("No abstract exists for this paper.");
    if (sourceScope === "reading") {
      if (typeof readingId !== "string" || !readingState(paper).readingVersions.some(version => version.id === readingId))
        throw new ApiError("Reading version not found in this paper.", 404);
      result.readingId = readingId;
    }
    result.sourceScope = sourceScope;
  }
  if (readingId !== undefined && sourceScope !== "reading")
    throw new ApiError("readingId is only valid for a reading selection.");
  Object.assign(result, selectionPageBinding(body.metadata, paper));
  if (result.quote === undefined && result.page === undefined)
    throw new ApiError("Question metadata needs quote, page or pages.");
  return result;
}

// Only REST may resolve an omitted destination to the active conversation.
export function importAnswer(data, paper, body, { allowActive = false } = {}) {
  const paperId = paper?.id ?? null;
  const agentTaskId = body.agentTaskId === undefined ? undefined : validateAgentTaskId(body.agentTaskId);
  const clear = body.metadata === null;
  let metadata = validateQuestionMetadata(clear ? { ...body, metadata: undefined } : body, paper);
  const source = validateAgentSource(body.source);
  const question = validateMarkdown(body.question, "question", 12000);
  const answer = validateMarkdown(body.answer, "answer");
  const id = body.conversationId || (allowActive && data.activeConversations[conversationKey(paperId)]);
  let conversation = data.conversations.find(item => item.id === id && item.paperId === paperId);
  if (body.conversationId && !conversation)
    throw new ApiError("Conversation not found in this paper context.", 404);
  if (!clear && metadata === undefined && paper && conversation?.metadata)
    metadata = validateQuestionMetadata({ metadata: conversation.metadata }, paper);
  conversation ||= newQuestionConversation(data, paperId, metadata, allowActive);
  const createdAt = new Date().toISOString();
  const common = { paperId, conversationId: conversation.id, createdAt, ...(agentTaskId ? { agentTaskId } : {}) };
  const sources = paper ? [{ id: paperId, title: paper.title, url: paper.url }] : [];
  const message = { ...common, id: randomUUID(), role: "assistant", content: answer, mode: "agent", source, sources };
  data.chats.push(
    { ...common, id: randomUUID(), role: "user", content: question, ...(metadata ? { metadata } : {}) },
    message,
  );
  if (conversation.title === "New conversation") conversation.title = question.slice(0, 80);
  conversation.updatedAt = createdAt;
  return { message, sources, mode: "agent", conversationId: conversation.id };
}

export function passageRequest(body, paper) {
  if (!["translation", "explanation"].includes(body.kind)) throw new ApiError("Assist kind must be translation or explanation.");
  const text = body.text ?? body.quote;
  validateMarkdown(text, "Selected text", 12000);
  const common = {
    kind: body.kind,
    text,
    language: validateLanguage(body.language),
  };
  if (body.text !== undefined && body.quote !== undefined) {
    validateMarkdown(body.quote, "quote", 12000);
    if (body.quote !== common.text) throw new ApiError("text and quote must describe the same selected passage.");
  }
  const sourceScope = body.sourceScope ?? (paper.filePath ? "pdf" : "source-text");
  if (!["pdf", "source-text", "reading", "abstract"].includes(sourceScope))
    throw new ApiError("sourceScope must be pdf, source-text, reading, or abstract.");
  if (body.readingId !== undefined && sourceScope !== "reading")
    throw new ApiError("readingId is only valid for a reading selection.");
  if (sourceScope === "reading" || sourceScope === "abstract") {
    if (body.page !== undefined || body.pages !== undefined) throw new ApiError("Overview and abstract selections must not claim a PDF page anchor.");
    if (sourceScope === "reading") {
      if (typeof body.readingId !== "string" || !readingState(paper).readingVersions.some(version => version.id === body.readingId))
        throw new ApiError("Reading version not found in this paper.", 404);
      return { ...common, sourceScope, readingId: body.readingId };
    }
    if (!paper.abstract) throw new ApiError("No abstract exists for this paper.");
    return { ...common, sourceScope };
  }
  if (sourceScope === "pdf" && !paper.filePath) throw new ApiError("A PDF selection requires a locally imported PDF.");
  if (sourceScope === "source-text" && paper.filePath) throw new ApiError("Select PDF passages using the pdf source scope and their actual page.");
  if (sourceScope === "source-text" && body.pages !== undefined) throw new ApiError("Source-text selections must not claim PDF pages.");
  return { ...common, sourceScope, ...selectionPageBinding(body, paper, { defaultPage: 1 }) };
}

export function importActivity(data, paper, body) {
  if (body.paperId !== undefined && body.paperId !== paper.id)
    throw new ApiError("Activity paperId must match the requested paper.");
  const passage = passageRequest(body, paper);
  const agentTaskId = body.agentTaskId === undefined ? undefined : validateAgentTaskId(body.agentTaskId);
  const source = body.source ? validateAgentSource(body.source) : { kind: "local" };
  const result = {
    text: validateMarkdown(validateAssistResult(typeof body.result === "string" ? body.result : body.result?.text, 400), "result", 50000),
    kind: passage.kind, language: passage.language, source, createdAt: new Date().toISOString(),
  };
  const activity = { id: randomUUID(), paperId: paper.id, ...passage, ...(agentTaskId ? { agentTaskId } : {}), quote: passage.text, result, source, createdAt: result.createdAt };
  const existing = existingTaskActivity(data.activities, activity);
  if (existing) return { activity: existing, reused: true };
  data.activities.push(activity);
  return { activity, reused: false };
}
