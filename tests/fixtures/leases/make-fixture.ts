/** Generates a synthetic 3-page PDF with known text per page. No real ORA data. */
import { writeFileSync } from 'node:fs';

// Keep lines short: pdf.js drops text that runs past the page edge.
const BODY = [
  'The parties agree to the terms below. Headings are for convenience only.',
  'No waiver is effective unless it is in writing. This page is synthetic text',
  'that exists to give the page the length of an ordinary typed lease page.',
  'Nothing in this paragraph sets a date, an amount or a period of time.',
].join('\n');

export const FIXTURE_PAGES = [
  'LEASE AGREEMENT\nThis Lease is made as of January 1, 2024 between LANDLORD LLC and EXAMPLE TENANT INC.',
  'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.',
  'Section 9. Renewal Option. Tenant shall have one option to renew for five years, exercisable by written notice\n' +
    'delivered to Landlord not later than one hundred eighty (180) days prior to the\nexpiration of the Term.',
].map((clause) => `${clause}\n${BODY}`);

/** Minimal single-stream-per-page PDF. Enough for a text extractor to read; not a real-world PDF. */
export function writeFixturePdf(path: string, pages: string[] = FIXTURE_PAGES): void {
  const esc = (s: string) => s.replace(/([()\\])/g, '\\$1');
  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  pages.forEach((text, i) => {
    const pageId = 4 + i * 2;
    const streamId = pageId + 1;
    const lines = text.split('\n').map((l, n) => `BT /F1 11 Tf 40 ${740 - n * 16} Td (${esc(l)}) Tj ET`).join('\n');
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${streamId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`);
    objects.push(`${streamId} 0 obj\n<< /Length ${lines.length} >>\nstream\n${lines}\nendstream\nendobj\n`);
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) { offsets.push(pdf.length); pdf += obj; }
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  writeFileSync(path, pdf, 'latin1');
}

/** A 16x16 black JPEG 2000 image: the format many office scanners store pages in. */
export const BLACK_JPX = Buffer.from(
  'AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAEAAAABAAAQcHAAAAAAAPY29scgEAAAAAABEAAACUanAyY/9P/1EAKQAAAAAAEAAAABAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAQcBAf9SAAwAAAABAAQEBAAB/1wAEEBASEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAAFgAB/5PfgAgHgICAgP/Z',
  'base64',
);

export interface DrawnPage {
  /** The page's drawing commands. Text can use /F1; `image` is /Im0. */
  content: string;
  image?: { dict: string; data: Buffer };
  /** Draw `content` through a fill pattern, or as the letter "a" of a font, instead of straight onto the page. */
  through?: 'pattern' | 'font';
  font?: string;
}

/** Pages drawn by hand, so a test can make one part of a page impossible to draw. */
export function writeDrawnPdf(path: string, pages: DrawnPage[]): void {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.5\n')];
  const offsets: number[] = [];
  const size = () => chunks.reduce((n, c) => n + c.length, 0);
  const add = (head: string, stream?: Buffer) => {
    offsets.push(size());
    chunks.push(Buffer.from(`${offsets.length} 0 obj\n${head}\n`));
    if (stream) chunks.push(Buffer.from('stream\n'), stream, Buffer.from('\nendstream\n'));
    chunks.push(Buffer.from('endobj\n'));
  };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 4} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach(({ content, image, through, font = '3 0 R' }, i) => {
    const id = 4 + i * 4;
    const xobject = image ? `/XObject << /Im0 ${id + 2} 0 R >>` : '';
    const letter = `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 612 792] /FontMatrix [1 0 0 1 0 0] /CharProcs << /a ${id + 3} 0 R >> /Encoding << /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [612] /Resources << ${xobject} >> >>`;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${id + 1} 0 R /Resources << /Font << /F1 ${font} /F3 ${letter} >> /Pattern << /P0 ${id + 3} 0 R >> ${xobject} >> >>`);
    const shown = through === 'pattern' ? '/Pattern cs /P0 scn 0 0 612 792 re f' : through === 'font' ? 'BT /F3 1 Tf (a) Tj ET' : content;
    add(`<< /Length ${shown.length} >>`, Buffer.from(shown));
    const data = image?.data ?? Buffer.alloc(0);
    add(`<< /Type /XObject /Subtype /Image ${image?.dict ?? '/Width 1 /Height 1'} /Length ${data.length} >>`, data);
    const inside = through === 'font' ? `612 0 d0 ${content}` : content;
    const tile = `/PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 612 792] /XStep 612 /YStep 792 /Resources << /Font << /F1 3 0 R >> ${xobject} >>`;
    add(`<< ${through === 'font' ? '' : tile} /Length ${inside.length} >>`, Buffer.from(inside));
  });
  const xrefAt = size();
  const rows = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  chunks.push(Buffer.from(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`));
  writeFileSync(path, Buffer.concat(chunks));
}
