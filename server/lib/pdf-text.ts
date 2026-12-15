// server/lib/pdf-text.ts
//
// Single shared PDF→text adapter over pdf-parse v2 (pdfjs-dist 5.x). Preserves the
// `(buffer) => Promise<{ text: string }>` shape every caller already used with v1, so
// call sites (om-extract, documents RAG, briefing tests) stay one-line consumers.
//
// WHY v2 + the copy: Node >=24.18 raised Buffer.poolSize to 64 KiB (nodejs/node#63597),
// so 4–32 KiB Buffers are views into a shared slab at nonzero byteOffset. pdf-parse v1's
// bundled pdf.js 1.10 re-based sub-streams to the raw ArrayBuffer's byte 0 and read slab
// garbage ('bad XRef entry'). v2's modern pdfjs normalizes input, and the fresh
// Uint8Array copy below guarantees byteOffset 0 regardless — defense in depth, and pdf.js
// may transfer/detach the buffer it is handed, so callers keep ownership of theirs.
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { PDFParse } from 'pdf-parse';

export const fromPdfParse = createRequire(createRequire(import.meta.url).resolve('pdf-parse'));

/** pdf.js loads its JPEG 2000 decoder, standard fonts and character maps from disk, and goes on without them
 *  unless told where they are: a scan then comes out white, and some text is left out, with no error.
 *  Resolved from pdf-parse, to match the version it runs. */
export function pdfAssets() {
  const root = dirname(fromPdfParse.resolve('pdfjs-dist/package.json')).replaceAll('\\', '/');
  return { wasmUrl: `${root}/wasm/`, standardFontDataUrl: `${root}/standard_fonts/`, cMapUrl: `${root}/cmaps/`, cMapPacked: true };
}

export async function pdfToText(data: Buffer | Uint8Array): Promise<{ text: string }> {
  const parser = new PDFParse({ data: new Uint8Array(data), ...pdfAssets() });
  try {
    const { text } = await parser.getText();
    return { text };
  } finally {
    await parser.destroy();
  }
}
