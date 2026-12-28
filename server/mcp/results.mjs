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
  return { isError: true, ...toolResult({ code, message }) };
}
