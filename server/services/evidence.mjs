import { currentFigures, figuresRevision, pdfRevision } from "../figures.mjs";
import { MAX_PAGE_TEXT, MAX_TEXT } from "../ingest.mjs";
import { ApiError } from "../network.mjs";
import { validatePdfImageRegion } from "../pdf-images.mjs";
import { extractedPageCount } from "../question-pages.mjs";
import { contentHash } from "../storage.mjs";
import { currentVisualEvidence } from "../vision.mjs";

export const evidenceLimits = Object.freeze({ maxPages: 3, textChunkChars: 16000, maxSearchResults: 50 });

export function paperById(store, paperId) {
  const paper = store.paper(paperId);
  if (!paper) throw new ApiError("Paper not found.", 404);
  return paper;
}

export function checkPaper(store, paper) {
  if (store.paper(paper.id) !== paper) throw new ApiError("The paper changed. Refresh and retry.", 409);
}

function sourceText(paper) {
  return paper.metadataOnly ? paper.abstract || "" : paper.text || paper.abstract || "";
}

function isMetadataOnly(paper) {
  return Boolean(paper.metadataOnly || (!paper.pages?.length && !paper.text));
}

export function coverage(paper) {
  const pages = paper.pages || [];
  const metadataOnly = isMetadataOnly(paper);
  const pdf = !metadataOnly && Boolean(paper.filePath || pages.length || paper.source === "pdf");
  const pageCount = pdf ? extractedPageCount(paper) : 0;
  // Imported text belongs to the original extraction, even if someone later
  // replaces the file. Never label it with a newly observed file hash.
  const sourceRevision = pdf
    ? paper.sourcePdfRevision || (paper.source === "pdf" && paper.contentHash) ||
      contentHash(JSON.stringify(pages.map(({ number, text }) => [number, text])))
    : contentHash(sourceText(paper));
  // The importer can cap individual pages or web text without setting
  // extractionTruncated. At the exact cap, conservatively report uncertainty.
  const incomplete = pdf
    ? !pages.length || pages.length !== pageCount || pages.some(p => !p.text?.trim() || p.text.length >= MAX_PAGE_TEXT)
    : sourceText(paper).length >= MAX_TEXT;
  return {
    paperId: paper.id, title: paper.title, source: paper.source,
    sourceRevision, sourceType: metadataOnly ? "metadata" : pdf ? "pdf" : "text",
    metadataOnly, abstractIsExcerpt: Boolean(paper.abstractIsExcerpt), pageCount,
    requestedPages: [], returnedPages: [],
    extractionIncomplete: Boolean(metadataOnly || paper.extractionTruncated || incomplete),
    transportTruncated: false, figuresPartial: false, pixelsProvided: false, untrustedSourceData: true,
  };
}

export function bibliography(paper) {
  return {
    paperId: paper.id, title: paper.title, authors: paper.authors, institutions: paper.institutions,
    source: paper.source, url: paper.url, arxivId: paper.arxivId, publishedAt: paper.publishedAt,
    tags: paper.tags, favorite: paper.favorite, hasPdf: Boolean(paper.filePath),
    metadataOnly: isMetadataOnly(paper), abstractIsExcerpt: Boolean(paper.abstractIsExcerpt),
  };
}

function eligibleObservation(item, paper, revision) {
  if (item.excluded !== false || item.stale || item.eligibleForContext === false ||
      item.pdfRevision !== revision || item.pixelsProvided !== true ||
      typeof item.markdown !== "string" || !item.markdown.trim() ||
      !paper.pages?.some(page => page.number === item.page)) return false;
  try { validatePdfImageRegion(item.crop); }
  catch { return false; }
  return true;
}

export async function figureEvidence(store, paper, pages) {
  const revision = paper.filePath ? await pdfRevision(paper, store.directory).catch(() => null) : null;
  checkPaper(store, paper);
  const figures = currentFigures(paper);
  const selected = item => !pages || pages.includes(item.page);
  // Resolve latest-per-figure against the entire collection first. Filtering by
  // page before this point could revive an older, superseded interpretation.
  const eligible = revision ? currentVisualEvidence({ ...paper, figures, pdfRevision: revision }) : [];
  const visualEvidence = eligible.filter(item => selected(item) && eligibleObservation(item, paper, revision))
    .map(({ id, figureId, page, crop, markdown, language, source, createdAt }) => ({
      id, figureId, page, crop, markdown, language, createdAt, pdfRevision: revision,
      source: { kind: "model", model: source?.model }, modelUnverified: true, analysisMethod: "vision-model",
    }));
  const original = paper.sourcePdfRevision || (paper.source === "pdf" && paper.contentHash);
  return {
    pdfRevision: revision, pdfUnavailable: Boolean(paper.filePath && !revision),
    pdfSourceChanged: Boolean(original && revision && original !== revision),
    figuresRevision: figuresRevision(paper), figures: figures.filter(selected), figuresPartial: Boolean(pages),
    visualEvidence,
  };
}

export async function readPages(store, { paperId, pages, cursor }) {
  const paper = paperById(store, paperId);
  const info = coverage(paper);
  if (info.sourceType !== "pdf") {
    if (pages) throw new ApiError("This source has no PDF pages. Omit pages and use cursor.");
    const text = sourceText(paper);
    const start = cursor ?? 0;
    if (start > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(start))) throw new ApiError("Invalid text cursor.");
    let end = Math.min(start + evidenceLimits.textChunkChars, text.length);
    if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
    return {
      ...info, text: text.slice(start, end), cursor: start, totalCharacters: text.length,
      nextCursor: end < text.length ? end : null, transportTruncated: end < text.length,
    };
  }
  if (!pages || cursor !== undefined) throw new ApiError("Choose 1–3 PDF pages without a cursor.");
  if (pages.some(number => number > info.pageCount)) throw new ApiError("Page outside this PDF.");
  const requestedPages = [...new Set(pages)];
  const available = requestedPages.flatMap(number => {
    const page = paper.pages?.find(item => item.number === number);
    return typeof page?.text === "string" ? [{ number, text: page.text }] : [];
  });
  return {
    ...info, ...await figureEvidence(store, paper, requestedPages),
    requestedPages, returnedPages: available.map(page => page.number), pages: available,
    extractionIncomplete: info.extractionIncomplete || available.length !== requestedPages.length,
  };
}
