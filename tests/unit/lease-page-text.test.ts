// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { extractPageTexts, isTextless, mayHoldFax, normalizeForMatch, renderPdfPages, UncheckedPages } from '../../server/warehouse/lease-page-text';
import { BLACK_JPX, FIXTURE_PAGES, writeDrawnPdf, writeFixturePdf, type DrawnPage } from '../fixtures/leases/make-fixture';

let dir: string; let pdfPath: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'ora-lease-')); pdfPath = join(dir, 'lease.pdf'); writeFixturePdf(pdfPath); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('extractPageTexts', () => {
  it('returns one entry per page', async () => {
    expect(await extractPageTexts(pdfPath)).toHaveLength(FIXTURE_PAGES.length);
  });

  it('puts the renewal-notice clause on page 3, not page 1', async () => {
    const pages = await extractPageTexts(pdfPath);
    expect(normalizeForMatch(pages[2]!)).toContain('one hundred eighty');
    expect(normalizeForMatch(pages[0]!)).not.toContain('one hundred eighty');
  });
});

describe('renderPdfPages', () => {
  it('returns a PNG for exactly the pages asked for', async () => {
    const images = await renderPdfPages(pdfPath, [1, 3]);
    expect([...images.keys()]).toEqual([1, 3]);
    expect(Buffer.from(images.get(3)!, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  const TEXT = 'BT /F1 11 Tf 40 700 Td (Signed by Landlord) Tj ET ';
  const SCAN = 'q 500 0 0 600 50 90 cm /Im0 Do Q';
  const GRAY = '/Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 8';
  const ONE_BIT = '/Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 1';
  const MASK = '/Width 16 /Height 16 /ImageMask true /BitsPerComponent 1';
  const GOOD: DrawnPage = { content: SCAN, image: { dict: `${GRAY} /Filter /JPXDecode`, data: BLACK_JPX } };
  const JUNK = Buffer.from('not an image at all, really not one');
  const render = (pages: DrawnPage[], checked: number[] = []) => {
    const path = join(dir, 'drawn.pdf');
    writeDrawnPdf(path, pages);
    return renderPdfPages(path, pages.map((_, i) => i + 1), checked);
  };

  it('draws a JPEG 2000 scan instead of leaving the page white', async () => {
    const images = await render([GOOD, { content: ' ' }]);
    expect(images.get(1)).not.toBe(images.get(2));
  });

  it('accepts an empty page, and a tag named like a picture', async () => {
    const images = await render([{ content: ' ' }, { content: `/Foo_img_1 << /A 1 >> BDC EMC ${TEXT}` }]);
    expect(images.get(1)).not.toBe(images.get(2));
  });

  // Each of these used to come out white, or without the damaged part, and no error.
  it.each<[string, DrawnPage]>([
    ['a damaged JPEG 2000 scan', { content: SCAN, image: { dict: `${GRAY} /Filter /JPXDecode`, data: JUNK } }],
    ['a damaged JPEG scan', { content: SCAN, image: { dict: `${GRAY} /Filter /DCTDecode`, data: JUNK } }],
    ['a damaged JBIG2 scan', { content: SCAN, image: { dict: `${ONE_BIT} /Filter /JBIG2Decode`, data: JUNK } }],
    ['an empty JBIG2 scan', { content: SCAN, image: { dict: `${ONE_BIT} /Filter /JBIG2Decode`, data: Buffer.alloc(0) } }],
    ['a scan with no size', { content: SCAN, image: { dict: '/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JPXDecode', data: BLACK_JPX } }],
    ['a damaged mask under good text', { content: TEXT + SCAN, image: { dict: `${MASK} /Filter /JBIG2Decode`, data: JUNK } }],
    ['a damaged inline picture', { content: `${TEXT}q 612 0 0 792 0 0 cm BI /W 16 /H 16 /CS /G /BPC 8 /F /DCT ID not an image EI Q` }],
    ['a missing logo after good text', { content: `${TEXT}q 50 0 0 50 0 0 cm /Logo Do Q` }],
  ])('stops, naming the page, on %s', async (_, page) => {
    await expect(render([GOOD, page])).rejects.toThrow(/page 2/);
  });

  const FAX: DrawnPage = { content: TEXT + SCAN, image: { dict: `${ONE_BIT} /Filter /CCITTFaxDecode`, data: JUNK } };
  const ABBREVIATED: DrawnPage = { content: `${TEXT}q 500 0 0 600 50 90 cm BI /W 16 /H 16 /CS /G /BPC 1 /F /CCF ID not an image at all EI Q` };
  const WHITE: DrawnPage = { content: SCAN, image: { dict: GRAY, data: Buffer.alloc(256, 0xff) } };

  it('stops on a fax scan and on a blank scanned sheet until a person lists the page as checked', async () => {
    const hidden = (['pattern', 'font'] as const).flatMap((through) => [{ ...FAX, content: SCAN, through }, { ...WHITE, through }]);
    for (const page of [FAX, WHITE, ABBREVIATED, ...hidden]) {
      const stopped = await render([{ content: TEXT }, page, page]).catch((e: unknown) => e);
      expect(stopped).toBeInstanceOf(UncheckedPages);
      expect((stopped as UncheckedPages).pages.map((p) => p.page)).toEqual([2, 3]);
      expect((stopped as UncheckedPages).message).toMatch(/drawn\.pdf: pages 2, 3/);
      await expect(render([{ content: TEXT }, page, page], [2])).rejects.toThrow(/pages 3/);
      const images = await render([{ content: TEXT }, page, page], [2, 3]);
      expect((stopped as UncheckedPages).pages[0]?.png).toBe(images.get(2));
    }
  });

  it('still stops on a page that cannot be drawn, even when it is listed as checked', async () => {
    const bad: DrawnPage = { content: SCAN, image: { dict: `${GRAY} /Filter /JPXDecode`, data: JUNK } };
    await expect(render([bad], [1])).rejects.toThrow(/page 1: part of it could not be drawn/);
  });

  it('still sees the damage when another file is read at the same time', async () => {
    const bad: DrawnPage = { content: TEXT + SCAN, image: { dict: `${GRAY} /Filter /JPXDecode`, data: JUNK } };
    const drawn = render([GOOD, bad]);
    const results = await Promise.allSettled([drawn, ...Array.from({ length: 8 }, () => extractPageTexts(pdfPath))]);
    expect(results.map((r) => r.status)).toEqual(['rejected', ...Array<string>(8).fill('fulfilled')]);
  });

  it('puts the console back after a failure, and when two files are drawn at once', async () => {
    const original = [console.log, console.warn];
    await expect(render([{ content: '/Logo Do' }])).rejects.toThrow(/page 1/);
    expect([console.log, console.warn]).toEqual(original);
    // The first starts and ends first: without taking turns, the second would put back the first one's listener.
    await Promise.all([renderPdfPages(pdfPath, [1]), renderPdfPages(pdfPath, [1, 2, 3])]);
    expect([console.log, console.warn]).toEqual(original);
  });
});

it('reads text in a font that needs a character map', async () => {
  const path = join(dir, 'map.pdf');
  const font = '<< /Type /Font /Subtype /Type0 /BaseFont /Gothic /Encoding /90ms-RKSJ-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Gothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /Gothic /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>';
  writeDrawnPdf(path, [{ content: 'BT /F1 11 Tf 40 700 Td (Base rent 5000) Tj ET', font }]);
  expect((await extractPageTexts(path))[0]).toContain('Base rent 5000');
});

describe('mayHoldFax', () => {
  const stream = (data: Buffer) => Buffer.concat([Buffer.from('1 0 obj << /Filter /FlateDecode >>\nstream\r\n'), data, Buffer.from('\nendstream')]);

  /** One segment: its number, its type, no references, page 1, its length. */
  const jbig2 = (type: number, data: number[]) =>
    Buffer.concat([Buffer.from('1 0 obj << /Filter /JBIG2Decode >>\nstream\n'), Buffer.from([0, 0, 0, 0, type, 0, 1, 0, 0, 0, data.length, ...data]), Buffer.from('\r\nendstream')]);
  const hex = (data: Buffer) => Buffer.from(`1 0 obj << /Filter /ASCIIHexDecode >>stream\r\n${data.toString('hex')}\r\nendstream`);

  it.each<[string, Buffer]>([
    ['a fax picture', Buffer.from('<< /Filter /CCITTFaxDecode >>')],
    ['a fax picture under its short name', Buffer.from('BI /W 16 /F /CCF ID x EI')],
    ['compressed content packed again inside', stream(deflateSync(deflateSync('BI /F /CCF ID x EI')))],
    ['content packed under a short name', Buffer.from('<< /Filter [ /RL ] >>')],
    ['a name written with codes', Buffer.from('<< /Filter /CCITT#46axDecode >>')],
    ['a fax picture inside compressed page content', stream(deflateSync('BI /W 16 /F /CCF ID x EI'))],
    ['compressed content it cannot open', stream(deflateSync('x'.repeat(5000)).subarray(0, 6))],
    ['a fax picture behind a loose stream keyword', Buffer.concat([Buffer.from('1 0 obj << /Filter /FlateDecode >>\nstream \n'), deflateSync('BI /F /CCF ID x EI'), Buffer.from('\nendstream')])],
    ['a fax picture behind a lone return', Buffer.concat([Buffer.from('1 0 obj << /Filter /FlateDecode >>\nstream\r'), deflateSync('BI /F /CCF ID x EI'), Buffer.from('\nendstream')])],
    ['a compressed part it never found', Buffer.from('1 0 obj << /Filter /FlateDecode >> endobj')],
    ['hex inside compressed content', Buffer.concat([Buffer.from('1 0 obj << /Filter [/FlateDecode /ASCIIHexDecode] >>\nstream\n'), deflateSync(Buffer.from('BI /F /CCF ID x EI').toString('hex')), Buffer.from('\nendstream')])],
    ['hex it cannot read, next to an empty part', Buffer.from('1 0 obj << /Filter /ASCIIHexDecode >>\nstream\nzz\nendstream\n2 0 obj << /Length 0 >>\nstream\n\nendstream')],
    ['a JBIG2 picture that uses fax coding', jbig2(38, [...Array<number>(17).fill(0), 1])],
    ['a JBIG2 picture named only inside compressed content', stream(deflateSync('9 0 /JBIG2Decode'))],
    ['compressed content with its bytes rearranged', Buffer.concat([Buffer.from('1 0 obj << /Filter /FlateDecode /DecodeParms << /Predictor 10 /Columns 3 >> >>\nstream\n'), deflateSync('\0BI \0/F \0/CC\0F I'), Buffer.from('\nendstream')])],
    ['a compressed part under its short name that it never found', Buffer.from('1 0 obj << /Filter /Fl >> endobj')],
    ['a JBIG2 picture cut short', Buffer.concat([jbig2(6, Array<number>(40).fill(0)).subarray(0, -15), Buffer.from('\nendstream')])],
    ['a JBIG2 picture that shares parts kept elsewhere', Buffer.from('<< /JBIG2Globals 9 0 R >>')],
    ['a JBIG2 picture it cannot read', Buffer.from('1 0 obj << /Filter /JBIG2Decode >>\nstream\nnot an image at all\nendstream')],
    ['a fax picture inside hex', hex(Buffer.from('BI /F /CCF ID x EI'))],
    ['a fax picture inside compressed hex', hex(deflateSync('BI /F /CCF ID x EI'))],
    ['hex it cannot read', Buffer.from('<< /Filter /ASCIIHexDecode >>\nstream\nzz\nendstream')],
    ['content packed another way', Buffer.from('<< /Filter /LZWDecode >>')],
    ['an encrypted file', Buffer.from('trailer << /Encrypt 9 0 R >>')],
  ])('says yes to %s', (_, bytes) => {
    expect(mayHoldFax(bytes)).toBe(true);
  });

  it('says no to other pictures, and to the hex font Acrobat adds to a scan', () => {
    expect(mayHoldFax(hex(Buffer.from([1, 0, 4, 2])))).toBe(false);
    expect(mayHoldFax(jbig2(38, Array<number>(18).fill(0)))).toBe(false);
    expect(mayHoldFax(Buffer.from('1 0 obj << /Filter /FlateDecode /Length 0 >>\nstream\n\nendstream'))).toBe(false);
    expect(mayHoldFax(Buffer.concat([Buffer.from('1 0 obj << /Filter /FlateDecode >>\nstream \r'), deflateSync('/Im0 Do'), Buffer.from('\nendstream')]))).toBe(false);
    for (const kind of ['/Type /XRef', '/Subtype /Image']) {
      const head = `1 0 obj << ${kind} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> >>\nstream\n`;
      expect(mayHoldFax(Buffer.concat([Buffer.from(head), deflateSync('abcd'), Buffer.from('\nendstream')]))).toBe(false);
    }
    expect(mayHoldFax(stream(deflateSync('80 207 92 078 ')))).toBe(false);
    expect(mayHoldFax(Buffer.from('1 0 obj << /Filter /ASCIIHexDecode >>stream\r\n01000402\r\n0C14>\r\nendstr\r\nendstream'))).toBe(false);
    expect(mayHoldFax(Buffer.concat([Buffer.from('<< /Filter /JPXDecode >>\n'), stream(deflateSync('/Im0 Do'))]))).toBe(false);
  });
});

describe('isTextless', () => {
  it('separates a scanned page from a typed one', () => {
    expect(isTextless('  \n 12 \n')).toBe(true);
    expect(isTextless('DocuSign Envelope ID: 1A2B3C4D-1111-2222-3333-444455556666')).toBe(true); // a stamp is not the page
    expect(isTextless(FIXTURE_PAGES[1]!)).toBe(false);
  });
});

describe('normalizeForMatch', () => {
  it('collapses whitespace and newlines', () => {
    expect(normalizeForMatch('not  later\nthan   one')).toBe('not later than one');
  });

  it('repairs hyphenation across a line break', () => {
    expect(normalizeForMatch('commence-\nment date')).toBe('commencement date');
  });

  it('folds smart quotes, dashes and ligatures to ASCII', () => {
    expect(normalizeForMatch('“Landlord’s” — oﬃce')).toBe('"landlord\'s" - office');
  });

  it('lowercases so a quote matches regardless of case', () => {
    expect(normalizeForMatch('RENEWAL Option')).toBe('renewal option');
  });
});
