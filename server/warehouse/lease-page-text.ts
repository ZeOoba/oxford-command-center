// server/warehouse/lease-page-text.ts
//
// Per-page text is the ground truth every citation is checked against. Without page-level text
// there is no way to falsify a model's claim about where a clause lives, and an unfalsifiable
// citation is decoration.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname } from 'node:path';
import { inflateSync } from 'node:zlib';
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
  if (ext === '.pdf') return oneAtATime(() => readPdfPages(filePath));
  if (ext === '.docx') return extractDocxPages(filePath);
  throw new Error(`unsupported lease document type: ${ext} (${filePath})`);
}

let lastPdf: Promise<unknown> = Promise.resolve();

/** pdf.js keeps its warning level, and the console it writes to, for the whole process: opening a second file would
 *  silence the warnings drawPages listens for. server/lib/pdf-text.ts opens files outside this queue, so never run it
 *  in the same process as a drawing. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const result = lastPdf.then(work);
  lastPdf = result.catch(() => undefined);
  return result;
}

async function readPdfPages(filePath: string): Promise<string[]> {
  // pdf-parse v2: getText() returns one {num, text} per page. The copy and destroy() follow server/lib/pdf-text.ts.
  const parser = new PDFParse({ data: new Uint8Array(await readFile(filePath)), ...pdfAssets() });
  try {
    return (await parser.getText()).pages.map((p) => p.text);
  } finally {
    await parser.destroy();
  }
}

const fromPdfParse = createRequire(createRequire(import.meta.url).resolve('pdf-parse'));

/** pdf.js loads its JPEG 2000 decoder, standard fonts and character maps from disk, and draws the page without them
 *  unless told where they are: a scan then comes out white. Resolved from pdf-parse, to match the version it runs. */
function pdfAssets() {
  const root = dirname(fromPdfParse.resolve('pdfjs-dist/package.json')).replaceAll('\\', '/');
  return { wasmUrl: `${root}/wasm/`, standardFontDataUrl: `${root}/standard_fonts/`, cMapUrl: `${root}/cmaps/`, cMapPacked: true };
}

/** The file lists its own index twice. Nothing on a page is affected. */
const HARMLESS_WARNING = /^Warning: readXRef - skipping XRef table since it was already parsed/;

/** pdf.js draws what it can and only logs the rest, so its warnings are the one sign that part of a page is missing.
 *  It writes them to the console and offers no other way to read them. */
async function collectWarnings(work: (warnings: string[]) => Promise<void>): Promise<void> {
  const original = { log: console.log, warn: console.warn };
  const warnings: string[] = [];
  const listen = (pass: (...args: unknown[]) => void) => (...args: unknown[]) => {
    const line = String(args[0]);
    if (!line.startsWith('Warning: ')) pass(...args);
    else if (!HARMLESS_WARNING.test(line)) warnings.push(line);
  };
  console.log = listen(original.log);
  console.warn = listen(original.warn);
  try {
    await work(warnings);
  } finally {
    Object.assign(console, original);
  }
}

/** A fax picture, or packing this file does not open, under the long or short name. A chance match inside a picture
 *  only costs someone a look at the page. */
const FAX_OR_SEALED = /\/(CCITTFaxDecode|CCF|LZWDecode|LZW|ASCII85Decode|A85|RunLengthDecode|JBIG2Globals|Encrypt)(?![A-Za-z0-9])|\/Filter[\s[]*\/RL(?![A-Za-z0-9])/;
/** Packing that mayHoldFax does open. */
const OPENABLE = /\/(FlateDecode|Fl|ASCIIHexDecode|AHx|JBIG2Decode)(?![A-Za-z0-9])/g;

const isZlib = (b: Buffer) => b.length > 1 && (b.readUInt16BE(0) & 0x0f00) === 0x0800 && b.readUInt16BE(0) % 31 === 0;

/** True if a JBIG2 picture has a part stored with fax coding, or cannot be read to the end (ITU-T T.88, section 7.2). */
function jbig2MayHoldFax(b: Buffer): boolean {
  try {
    let at = 0;
    while (b.length - at > 4) {
      const segment = b.readUInt32BE(at);
      const flags = b.readUInt8(at + 4);
      const type = flags & 0x3f;
      at += 5;
      let references = b.readUInt8(at) >> 5;
      if (references === 7) {
        references = b.readUInt32BE(at) & 0x1fffffff;
        at += 4 + Math.ceil((references + 1) / 8);
      } else at += 1;
      at += references * (segment <= 256 ? 1 : segment <= 65536 ? 2 : 4) + (flags & 0x40 ? 4 : 1);
      const length = b.readUInt32BE(at);
      at += 4;
      // The bit that turns fax coding on: in a symbol dictionary, a pattern dictionary, or a halftone or generic region.
      const bit = type === 0 ? 1 : type === 16 ? 0 : [20, 22, 23, 36, 38, 39].includes(type) ? 17 : null;
      if (bit !== null && b.readUInt8(at + bit) & 1) return true;
      at += length;
      if (at > b.length) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** True if the file holds a fax (CCITT) picture, or a part that cannot be searched for one. Checked over the whole
 *  file: pdf.js does not say how a picture was stored. */
export function mayHoldFax(file: Buffer): boolean {
  // A PDF name may spell any letter as # and its code.
  const plain = (s: string) => s.replace(/#([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  const raw = file.toString('latin1');
  if (FAX_OR_SEALED.test(plain(raw))) return true;
  // A JBIG2 picture named inside an opened part cannot be matched to its data.
  const found = (b: Buffer) => /\/JBIG2Decode/.test(plain(b.toString('latin1'))) || FAX_OR_SEALED.test(plain(b.toString('latin1')));
  // Every packed part named in the file has to be opened below. One that was not may hold anything.
  let unopened = plain(raw).match(OPENABLE)?.length ?? 0;
  for (const { index, 0: opening } of raw.matchAll(/(?<!end)stream[ \t]*(?:\r\n|\n|\r)/g)) {
    const start = index + opening.length;
    const end = raw.indexOf('endstream', start);
    const dictionary = plain(raw.slice(raw.lastIndexOf('obj', index), index));
    const packing: string[] = dictionary.match(OPENABLE) ?? [];
    // A predictor rearranges the bytes, so a name would not read as one. Pictures and the file index hold no names.
    if (/\/Predictor\s+(?:[2-9]|1\d)/.test(dictionary) && !/\/XRef|\/Subtype\s*\/Image/.test(dictionary)) return true;
    const isJbig2 = packing.includes('/JBIG2Decode');
    let hexLayers = packing.filter((name) => name === '/ASCIIHexDecode' || name === '/AHx').length;
    let part = file.subarray(start, end < 0 ? undefined : end);
    let opened = 0;
    if (part.toString('latin1').trim() === '') opened = packing.length;
    for (;;) {
      // Acrobat's text recognition stores a small font as hex, so most scanned leases have one. It ends at ">";
      // readers ignore what follows.
      const hex = hexLayers > 0 ? /^([\s0-9a-f]+)(>|$)/i.exec(part.toString('latin1'))?.[1] : undefined;
      if (hex) {
        hexLayers -= 1;
        part = Buffer.from(hex.replace(/\s/g, ''), 'hex');
      } else if (isZlib(part)) {
        try {
          part = inflateSync(part);
        } catch {
          // Plain text can start like zlib by chance ("80 "), and was searched above.
          if (/^[\t-\r -~]*$/.test(part.toString('latin1'))) break;
          return true;
        }
      } else break;
      opened += 1;
      if (found(part)) return true;
    }
    if (isJbig2) {
      if (jbig2MayHoldFax(part)) return true;
      opened += 1;
    }
    unopened -= Math.min(opened, packing.length);
  }
  return unopened > 0;
}

interface DrawingSteps {
  fnArray: number[];
  argsArray: unknown[];
}
interface DrawnPage {
  getOperatorList(): Promise<DrawingSteps>;
  commonObjs: { has(id: string): boolean; get(id: string): { charProcOperatorList?: Record<string, DrawingSteps> } | null };
}
const NAMES_WHAT_IT_USES = 1;
/** paintImageMaskXObject (83) to paintSolidColorImageMask (90). */
const paintsPicture = (op: number) => op >= 83 && op <= 90;

/** True if these pdf.js steps paint a picture, directly, through a fill pattern, or as the letters of a font. */
function holdsPicture(page: DrawnPage, { fnArray, argsArray }: DrawingSteps): boolean {
  return fnArray.some((op, i) => {
    if (paintsPicture(op)) return true;
    const args = argsArray[i];
    if (!Array.isArray(args)) return false;
    return args.some((arg: unknown) => {
      if (op === NAMES_WHAT_IT_USES && typeof arg === 'string' && page.commonObjs.has(arg)) {
        return Object.values(page.commonObjs.get(arg)?.charProcOperatorList ?? {}).some((letter) => holdsPicture(page, letter));
      }
      return typeof arg === 'object' && arg !== null && 'fnArray' in arg && holdsPicture(page, arg as DrawingSteps);
    });
  });
}

/** pdf-parse keeps the open document private; the fax scan test fails if that changes. */
interface OpenDocument {
  getPage(n: number): Promise<DrawnPage>;
}
interface Canvas {
  loadImage(png: Uint8Array): Promise<{ width: number; height: number }>;
  createCanvas(width: number, height: number): {
    getContext(kind: '2d'): {
      drawImage(image: unknown, x: number, y: number): void;
      getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
    };
  };
}

async function isOneColour(png: Uint8Array): Promise<boolean> {
  const { createCanvas, loadImage } = fromPdfParse('@napi-rs/canvas') as Canvas;
  const image = await loadImage(png);
  const context = createCanvas(image.width, image.height).getContext('2d');
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  // Drawing can shift a colour by a step or two out of 255. Nobody could see a difference of 8.
  return data.every((v, i) => Math.abs(v - (data[i % 4] ?? 0)) <= 8);
}

export interface UncheckedPage {
  path: string;
  page: number;
  /** base64, exactly as the page would be sent. */
  png: string;
}

/** Pages that may be missing something with no sign of it. Only a person holding the original can tell. */
export class UncheckedPages extends Error {
  constructor(readonly pages: UncheckedPage[]) {
    const byFile = new Map<string, number[]>();
    for (const { path, page } of pages) byFile.set(path, [...(byFile.get(path) ?? []), page]);
    const list = [...byFile].map(([path, numbers]) => `${path}: pages ${numbers.join(', ')}`).join('; ');
    super(`${list}. Part of these pages may be missing. Compare each with the original, list it in checkedPages, then scan again`);
    this.name = 'UncheckedPages';
  }
}

async function drawPages(filePath: string, pageNumbers: number[], checked: number[]): Promise<Map<number, string>> {
  const images = new Map<number, string>();
  const unchecked: UncheckedPage[] = [];
  const file = await readFile(filePath);
  const fax = mayHoldFax(file);
  const parser = new PDFParse({ data: new Uint8Array(file), ...pdfAssets(), verbosity: 1 });
  try {
    await collectWarnings(async (warnings) => {
      for (const n of pageNumbers) {
        // One page at a time, so a warning belongs to the page being drawn.
        const shot = await parser.getScreenshot({ partial: [n], desiredWidth: PAGE_IMAGE_WIDTH, imageDataUrl: false });
        const png = shot.pages[0]?.data;
        if (!png) throw new Error(`page ${n} could not be drawn`);
        const page = await (parser as unknown as { doc: OpenDocument }).doc.getPage(n);
        const steps = await page.getOperatorList();
        if (warnings.length > 0) throw new Error(`page ${n}: part of it could not be drawn (${warnings[0]})`);
        const image = Buffer.from(png).toString('base64');
        images.set(n, image);
        // A damaged fax scan loses lines with no warning. A blank sheet and a lost picture look the same.
        if (!checked.includes(n) && holdsPicture(page, steps) && (fax || (await isOneColour(png)))) {
          unchecked.push({ path: filePath, page: n, png: image });
        }
      }
    });
  } finally {
    await parser.destroy();
  }
  if (unchecked.length > 0) throw new UncheckedPages(unchecked);
  return images;
}

/** PNG (base64) of each requested 1-indexed page. Ink exists only here: no text layer carries it. Throws if pdf.js
 *  warns that part of a page was not drawn, and throws UncheckedPages for pages it gives no reliable warning about,
 *  unless `checked` lists them. Not caught: a stamp or form field stored without a picture of itself, and a
 *  damaged picture in another format (JBIG2, JPEG, or uncompressed and too short) that still draws without a warning;
 *  damaged typed text; and a fax picture in a file that hides how it is stored in a way mayHoldFax does not know. */
export function renderPdfPages(filePath: string, pageNumbers: number[], checked: number[] = []): Promise<Map<number, string>> {
  return oneAtATime(() => drawPages(filePath, pageNumbers, checked));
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
