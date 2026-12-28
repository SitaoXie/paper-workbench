import { ApiError } from "../network.mjs";
import { portableRecord } from "../workspace-backup.mjs";

export function toolResult(metadata, image) {
  const structuredContent = portableRecord(metadata);
  const content = [{ type: "text", text: JSON.stringify(structuredContent) }];
  if (image) content.push({ type: "image", mimeType: image.mimeType, data: image.data });
  return { content, structuredContent };
}

export function toolError(error) {
  const known = error instanceof ApiError;
  const message = known ? error.message : "Paper Workbench could not complete the request.";
  const code = known && error.code ? error.code : "TOOL_ERROR";
  return { isError: true, ...toolResult({ code, message, status: known ? error.status : 500 }) };
}

// Origin comes solely from validated listener configuration. Rebuild on
// replay, so an old receipt cannot restore a disabled or changed origin.
export function webUrl(origin, { paperId, readingId, page }) {
  if (!origin) return null;
  const url = new URL("/zh/", origin);
  url.searchParams.set("paper", paperId);
  if (readingId) url.hash = new URLSearchParams({ reading: readingId, section: "0" }).toString();
  else if (page) {
    url.searchParams.set("tab", "paper");
    url.searchParams.set("page", page);
  }
  return url.href;
}
