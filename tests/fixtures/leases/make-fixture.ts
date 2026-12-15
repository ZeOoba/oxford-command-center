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
