// @vitest-environment node
import { it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pdfToText } from '../../server/lib/pdf-text';
import { writeDrawnPdf } from '../fixtures/leases/make-fixture';

it('reads text in a font that needs a character map', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ora-pdf-text-'));
  try {
    const path = join(dir, 'map.pdf');
    const font = '<< /Type /Font /Subtype /Type0 /BaseFont /Gothic /Encoding /90ms-RKSJ-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Gothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /Gothic /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>';
    writeDrawnPdf(path, [{ content: 'BT /F1 11 Tf 40 700 Td (Asking price 5000) Tj ET', font }]);
    expect((await pdfToText(readFileSync(path))).text).toContain('Asking price 5000');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
