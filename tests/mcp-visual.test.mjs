import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { PDFDocument, rgb } from "pdf-lib";
import { fixture } from "./helpers/mcp.mjs";
import { outlinePdf } from "./fixtures/outline-pdf.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function view(client, name, args) {
  const reply = await client.callTool({ name, arguments: args });
  assert.ok(!reply.isError, reply.content[0].text);
  assert.deepEqual(reply.content.map(c => c.type), ["text", "image"]);
  const [text, image] = reply.content;
  assert.equal(image.mimeType, "image/jpeg");
  const metadata = reply.structuredContent;
  assert.deepEqual(JSON.parse(text.text), metadata);
  assert.equal(metadata.pixelsProvided, true);
  assert.equal(metadata.untrustedSourceData, true);
  assert.equal(metadata.paperId, args.paperId);
  assert.equal(metadata.page, args.page);
  assert.equal(metadata.quality, args.quality ?? "preview");
  assert.equal(JSON.stringify(reply).split(image.data).length, 2);
  assert.ok(text.text.length < 1024);
  const bytes = Buffer.from(image.data, "base64");
  assert.ok(bytes.length <= 4 * 1024 * 1024);
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9);
  const decoded = await loadImage(bytes);
  assert.deepEqual([decoded.width, decoded.height], [metadata.width, metadata.height]);
  return { metadata, decoded, bytes };
}

test("no model key or vision model: SDK receives one JPEG at each quality and the requested crop", async t => {
  const { store, connect, upload } = await fixture(t);
  assert.equal(store.data.settings.apiKey, "");
  assert.equal(store.data.settings.vision.enabled, false);
  const client = await connect();
  const doc = await PDFDocument.create();
  const page = doc.addPage([800, 800]);
  page.drawRectangle({ x: 0, y: 0, width: 400, height: 800, color: rgb(1, 0, 0) });
  page.drawRectangle({ x: 400, y: 0, width: 400, height: 800, color: rgb(0, 0, 1) });
  page.drawText("This fixture includes a searchable text layer and two color panels.", { size: 12, x: 30, y: 50 });
  const bytes = await doc.save({ useObjectStreams: false });
  const paper = await upload(bytes);
  const args = { paperId: paper.id, page: 1 };
  const preview = await view(client, "view_pdf_page", args);
  assert.equal(preview.metadata.pdfRevision, sha(bytes));
  assert.equal(preview.decoded.width, 1400);
  const legacy = await connect("example-read", "legacy");
  const detail = await view(legacy, "view_pdf_page", { ...args, quality: "detail", expectedPdfRevision: sha(bytes) });
  assert.equal(detail.decoded.width, 2000);
  assert.ok(detail.bytes.length <= 800 * 1024);
  const crop = { x: 0.5, y: 0, width: 0.5, height: 1 };
  const region = await view(client, "view_pdf_region", { ...args, ...crop, expectedPdfRevision: sha(bytes) });
  assert.deepEqual(region.metadata.crop, crop);
  assert.equal(region.decoded.width / region.decoded.height, 0.5);
  const ctx = createCanvas(1, 1).getContext("2d");
  ctx.drawImage(region.decoded, 10, 10, 1, 1, 0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  assert.ok(b > 230 && r < 20 && g < 20);
  assert.equal(paper.visualEvidence, undefined);
});

test("revision is checked against actual render bytes, independently of stale store metadata", async t => {
  const { store, connect, upload } = await fixture(t);
  const client = await connect();
  const paper = await upload();
  const args = { paperId: paper.id, page: 1, expectedPdfRevision: paper.pdfRevision };
  const next = outlinePdf({ firstPageText: "Replacement source bytes" });
  await writeFile(join(store.directory, paper.filePath), next);
  for (const [name, extra] of [["view_pdf_page", {}], ["view_pdf_region", { x: 0, y: 0, width: 0.9, height: 1 }]]) {
    const conflict = await client.callTool({ name, arguments: { ...args, ...extra } });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.code, "PDF_REVISION_CONFLICT");
    assert.deepEqual(conflict.content.map(c => c.type), ["text"]);
  }
  const fresh = await view(client, "view_pdf_page", { ...args, expectedPdfRevision: sha(next) });
  assert.equal(fresh.metadata.pdfRevision, sha(next));
  assert.equal(paper.pdfRevision, args.expectedPdfRevision);
});

test("invalid region, missing local files, out-of-range pages and unknown fields never yield pixels or paths", async t => {
  const { connect, upload, store } = await fixture(t);
  const client = await connect();
  const paper = await upload();
  const args = { paperId: paper.id, page: 1 };
  store.data.papers.push({ id: "web", text: "text" }, { id: "outside", filePath: "../private-path.pdf" });
  for (const [name, extra] of [
    ["view_pdf_region", { x: 0.8, y: 0, width: 0.5, height: 1 }],
    ["view_pdf_region", { x: 0, y: 0, width: 0, height: 1 }],
    ["view_pdf_region", { crop: { x: 0, y: 0, width: 1, height: 1 } }],
    ["view_pdf_page", { page: 4 }], ["view_pdf_page", { quality: "other" }],
    ["view_pdf_page", { paperId: "web" }], ["view_pdf_page", { paperId: "outside" }],
    ["view_pdf_page", { path: "other.pdf" }],
  ]) {
    const result = await client.callTool({ name, arguments: { ...args, ...extra } });
    assert.equal(result.isError, true);
    assert.deepEqual(result.content.map(c => c.type), ["text"]);
    assert.ok(!JSON.stringify(result).includes(store.directory));
    assert.doesNotMatch(JSON.stringify(result), /private-path/);
  }
});
