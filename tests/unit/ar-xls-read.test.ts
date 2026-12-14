import { describe, it, expect } from 'vitest';
import { decodeBiffText, sheetsToWorkbook } from '../../server/ar/xls-read';

/** The reader hands back UTF-16LE text one byte per character ("A\0b\0"). */
const padded = (s: string): string => [...Buffer.from(s, 'utf16le')].map((b) => String.fromCharCode(b)).join('');

describe('decodeBiffText', () => {
  it('decodes NUL-padded text and leaves ordinary text alone', () => {
    expect(decodeBiffText(padded('Sample Tenant LLC'))).toBe('Sample Tenant LLC');
    expect(decodeBiffText('Sample Tenant LLC')).toBe('Sample Tenant LLC');
  });
  it('rebuilds a non-ASCII character rather than dropping its high byte', () => {
    expect(decodeBiffText(padded('Café’s'))).toBe('Café’s');
    // U+2019 is bytes 19 20; a byte of 0x92 arrives as the cp1252 character U+2019, not as 0x92
    expect(decodeBiffText('A\0’\0')).toBe('A\u0092');
  });
  it('throws on padded text it cannot decode, never returning a guess', () => {
    expect(() => decodeBiffText('A\0B')).toThrow(/decode/i);
    expect(() => decodeBiffText('A\0語\0')).toThrow(/decode/i);
  });
});

describe('sheetsToWorkbook', () => {
  it('places each value at its own row and column, dates at UTC midnight', () => {
    const d = new Date('2026-10-01T00:00:00.000Z');
    const ws = sheetsToWorkbook([{ name: 'Sheet1', rows: [['a', null, 2.5], [null, d, null]] }]).worksheets[0]!;
    expect(ws.getCell(1, 1).value).toBe('a');
    expect(ws.getCell(1, 2).value).toBeNull();
    expect(ws.getCell(1, 3).value).toBe(2.5);
    expect(ws.getCell(2, 2).value).toEqual(d);
  });
});
