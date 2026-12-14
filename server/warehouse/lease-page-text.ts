// server/warehouse/lease-page-text.ts
//
// Per-page text is the ground truth every citation is checked against. Without page-level text
// there is no way to falsify a model's claim about where a clause lives, and an unfalsifiable
// citation is decoration.
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { PDFParse } from 'pdf-parse';

const PAGE_IMAGE_WIDTH = 1568;

/** Canonical form for quote matching: case-folded, ASCII-folded, whitespace-collapsed,
 *  de-hyphenated across line breaks. Applied to BOTH the page text and the model's quote so
 *  cosmetic PDF artifacts never cause a false mismatch. */
export function normalizeForMatch(s: string): string {
  return s
    .replace(/-\s*\n\s*/g, '')                 // hyphenation across a line break
    .replace(/[\u2018\u2019\u201B]/g, "'")     // smart single quotes
    .replace(/[\u201C\u201D]/g, '"')           // smart double quotes
    .replace(/[\u2013\u2014]/g, '-')           // en/em dash
    .replace(/\uFB03/g, 'ffi').replace(/\uFB04/g, 'ffl') // ligatures, longest first
    .replace(/\uFB00/g, 'ff').replace(/\uFB01/g, 'fi').replace(/\uFB02/g, 'fl')
    .replace(/\u00A0/g, ' ')                   // non-breaking space
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export async function extractPageTexts(filePath: string): Promise<string[]> {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.pdf') return extractPdfPages(filePath);
  if (ext === '.docx') return extractDocxPages(filePath);
  throw new Error(`unsupported lease document type: ${ext} (${filePath})`);
}

async function extractPdfPages(filePath: string): Promise<string[]> {
  // pdf-parse v2: getText() returns one {num, text} per page. The copy and destroy() follow server/lib/pdf-text.ts.
  const parser = new PDFParse({ data: new Uint8Array(await readFile(filePath)) });
  try {
    return (await parser.getText()).pages.map((p) => p.text);
  } finally {
    await parser.destroy();
  }
}

/** PNG (base64) of each requested 1-indexed page. Ink exists only here: no text layer carries it. */
export async function renderPdfPages(filePath: string, pageNumbers: number[]): Promise<Map<number, string>> {
  const parser = new PDFParse({ data: new Uint8Array(await readFile(filePath)) });
  try {
    const shot = await parser.getScreenshot({ partial: pageNumbers, desiredWidth: PAGE_IMAGE_WIDTH, imageDataUrl: false });
    return new Map(shot.pages.map((p) => [p.pageNumber, Buffer.from(p.data).toString('base64')]));
  } finally {
    await parser.destroy();
  }
}

/** Too little text to be the whole page. Set well above an e-signature or Bates stamp, which is often the only
 *  text on a scanned page; a short typed page is then read from its image too, which costs little. */
export function isTextless(pageText: string): boolean {
  return pageText.replace(/\s/g, '').length < 200;
}

async function extractDocxPages(filePath: string): Promise<string[]> {
  const mammoth = await import('mammoth');
  const { value } = await mammoth.extractRawText({ path: filePath });
  // DOCX has no fixed pagination; the whole document is one logical page, and a citation to it
  // is honest about that rather than inventing page numbers.
  return [value];
}
