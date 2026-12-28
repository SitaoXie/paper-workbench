import { z } from "zod";
import { renderPdfImage } from "../pdf-images.mjs";
import { paperById, checkPaper } from "../services/evidence.mjs";
import { toolResult } from "./results.mjs";

const pageFields = {
  paperId: z.string().min(1).max(200),
  page: z.int().positive(),
  quality: z.enum(["preview", "detail"]).optional(),
  expectedPdfRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
};

async function view(store, { paperId, page, quality = "preview", expectedPdfRevision, x, y, width, height }, signal) {
  const paper = paperById(store, paperId);
  const crop = x === undefined ? undefined : { x, y, width, height };
  const result = await renderPdfImage(paper, store.directory, { page, crop, signal, quality, expectedPdfRevision });
  checkPaper(store, paper);
  return toolResult({
    paperId, page, quality, crop, pageCount: result.pageCount,
    pdfRevision: result.pdfRevision, width: result.width, height: result.height,
    mimeType: result.image.mimeType, pixelsProvided: true, untrustedSourceData: true,
  }, result.image);
}

export const visualTools = {
  view_pdf_page: {
    description: "Render one local PDF page as a JPEG. Pages start at 1. Default preview, or detail for small labels.",
    inputSchema: z.strictObject(pageFields),
    run: view,
  },
  view_pdf_region: {
    description: "Render one local PDF region as a JPEG. Use normalized fractions of the rotated page from its top left. Pass the page's pdfRevision as expectedPdfRevision.",
    inputSchema: z.strictObject({
      ...pageFields,
      x: z.number().min(0).lt(1), y: z.number().min(0).lt(1),
      width: z.number().positive().max(1), height: z.number().positive().max(1),
    }),
    run: view,
  },
};
