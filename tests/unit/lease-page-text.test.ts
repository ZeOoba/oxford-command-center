// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractPageTexts, isTextless, normalizeForMatch, renderPdfPages } from '../../server/warehouse/lease-page-text';
import { writeFixturePdf, FIXTURE_PAGES } from '../fixtures/leases/make-fixture';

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
