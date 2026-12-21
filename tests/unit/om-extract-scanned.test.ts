// @vitest-environment node
// Uses the real pdfToText (no pdfParseFn stub): its text carries a "-- 1 of 2 --" marker per page even
// when no page has any text.
import { it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractOmFields } from '../../server/warehouse/om-extract';
import { writeFixturePdf } from '../fixtures/leases/make-fixture';

async function extractPages(pages: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ora-om-scan-'));
  const sent: string[] = [];
  try {
    const path = join(dir, 'om.pdf');
    writeFixturePdf(path, pages);
    const result = await extractOmFields(readFileSync(path), {
      apiKey: 'test-key',
      confidentialScan: () => null,
      fetchImpl: (async (_url: unknown, init: { body: string }) => {
        sent.push(init.body);
        return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: '{}' }] }), text: async () => '{}' };
      }) as unknown as typeof fetch,
    });
    return { result, sent };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('returns 422 and sends nothing to the model when no page has text', async () => {
  const { result, sent } = await extractPages(['', '']);
  expect(result).toMatchObject({ ok: false, status: 422, error: expect.stringMatching(/No extractable text/) });
  expect(sent).toEqual([]);
});

it('still extracts when only one page has text', async () => {
  const { result, sent } = await extractPages(['', 'Unit 3 of 12']);
  expect(result.ok).toBe(true);
  expect(sent[0]).toContain('Unit 3 of 12');
});
