// Planted quadratic scans fail the linearity check, linear ones pass, and the built-ins it wraps are
// always put back. linear-work.ts lists the shapes a count cannot see.
import { describe, it, expect } from 'vitest';
import { countWork, expectLinearWork } from '../support/linear-work';

const at = (n: number) => 'ab '.repeat(n);

const linear = (s: string) => {
  const seen = new Set<number>();
  let from = s.indexOf(' ');
  while (from !== -1) {
    seen.add(from);
    from = s.indexOf(' ', from + 1);
  }
  s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').split(' ');
};

describe('expectLinearWork', () => {
  it('passes a linear scan', () => {
    expectLinearWork(() => linear(at(2_000)), () => linear(at(8_000)));
  });

  it.each<[string, (s: string) => void]>([
    ['rescanning the whole string per token', (s) => { for (const w of s.split(' ')) s.includes(`${w}#`); }],
    ['re-slicing the remainder per token', (s) => { let rest = s; while (rest) rest = rest.slice(3); }],
    ['re-normalising a growing prefix', (s) => { let acc = ''; for (const w of s.split(' ')) { acc += w; acc.normalize('NFKC'); } }],
    ['testing a regex on the whole string per token', (s) => { for (const w of s.split(' ')) if (w !== '#') /#$/.test(s); }],
    ['searching a growing list per token', (s) => { const seen: string[] = []; for (const w of s.split(' ')) { seen.includes('#'); seen.push(w); } }],
    ['a callback search of a growing list per token', (s) => { const seen: string[] = []; for (const w of s.split(' ')) { seen.some((x) => x === '#'); seen.push(w); } }],
    ['a for-of loop over a growing list per token', (s) => {
      const seen: string[] = [];
      let hits = 0;
      for (const w of s.split(' ')) { for (const x of seen) if (x === '#') hits++; seen.push(w); }
      expect(hits).toBe(0);
    }],
    ['copying a growing list per token', (s) => { let seen: string[] = []; for (const w of s.split(' ')) seen = [...seen, w]; }],
    ['copying a growing Set per token', (s) => { let seen = new Set<number>(); s.split(' ').forEach((_w, i) => { seen = new Set([...seen, i]); }); }],
    ['listing a growing object per token', (s) => { const seen: Record<string, 1> = {}; s.split(' ').forEach((_w, i) => { Object.keys(seen); seen[`k${i}`] = 1; }); }],
  ])('fails a quadratic scan: %s', (_n, scan) => {
    expect(() => expectLinearWork(() => scan(at(500)), () => scan(at(2_000)))).toThrow();
  });

  it('counts the same work every time', () => {
    const s = at(1_000);
    expect(countWork(() => linear(s))).toBe(countWork(() => linear(s)));
  });

  it('restores the built-ins, including when the scan throws', () => {
    const iterator = Object.getPrototypeOf([][Symbol.iterator]()) as { next: unknown };
    const builtIns = () => [
      String.prototype.replace, RegExp.prototype.test, Array.prototype.push, Set.prototype.add, Object.keys, iterator.next,
    ];
    const before = builtIns();
    expect(() => countWork(() => { throw new Error('scan failed'); })).toThrow('scan failed');
    builtIns().forEach((fn, i) => expect(fn).toBe(before[i]));
    expect(Object.getOwnPropertyDescriptor(String.prototype, 'replace')?.enumerable).toBe(false);
  });
});
