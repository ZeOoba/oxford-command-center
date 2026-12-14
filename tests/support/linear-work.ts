// Load-independent linearity check for the roster matcher.
//
// The wall-clock ratio it replaces failed on a busy machine (11.48x against a 10x bound on
// 2026-12-14, passing alone). This counts the work instead: while fn runs, the built-ins the
// matcher is made of are wrapped, and each call is charged the characters or elements it can
// touch. The count is the same on an idle and a saturated machine.
//
// What the count cannot see: time spent INSIDE one native call (a backtracking regex, whole-string
// exec), index loops that call no wrapped built-in, repeated flattening of a string grown with +=,
// object spread, and any built-in not listed below. For those there is only the CPU ceiling,
// several times the matcher's normal cost, so it catches a severe slowdown and not a mild one. It
// is CPU time: waiting for a core does not count against it.
import { expect } from 'vitest';

type Fn = (...args: unknown[]) => unknown;
type Cost = (self: unknown, args: unknown[], result: unknown) => number;

const len = (x: unknown): number => (typeof x === 'string' || Array.isArray(x) ? x.length : 0);
const whole: Cost = (self) => 1 + len(self);
const produced: Cost = (_self, _args, result) => 1 + len(result);
const once: Cost = () => 1;
const searched: Cost = (self, args, result) => {
  const from = typeof args[1] === 'number' ? args[1] : 0;
  const end = typeof result === 'number' && result >= 0 ? result : len(self);
  return 1 + Math.max(0, end - from);
};

// The shared prototype behind for-of, spread and destructuring over each kind of collection.
const iteratorOf = (x: Iterable<unknown>): object => Object.getPrototypeOf(x[Symbol.iterator]()) as object;
const size: Cost = (self) => 1 + (self as Set<unknown> | Map<unknown, unknown>).size;

const COSTS: [object, Record<string, Cost>][] = [
  [String.prototype, {
    replace: whole, replaceAll: whole, normalize: whole, split: whole, toLowerCase: whole, toUpperCase: whole,
    trim: whole, includes: whole, match: whole, matchAll: whole, search: whole, lastIndexOf: whole,
    startsWith: (_s, args) => 1 + len(args[0]), endsWith: (_s, args) => 1 + len(args[0]),
    indexOf: searched, slice: produced, substring: produced, charCodeAt: once, codePointAt: once,
  }],
  // Not exec: once it is replaced, every global String.replace calls it again for each match.
  // A sticky regex is charged 1: the matcher's only one reads a single character at lastIndex. A
  // sticky pattern with a quantifier would be undercounted.
  [RegExp.prototype, { test: (self, args) => ((self as RegExp).sticky ? 1 : 1 + len(args[0])) }],
  [Array.prototype, {
    push: once, pop: once, shift: whole, unshift: whole, splice: whole, includes: whole, indexOf: searched,
    slice: produced, concat: produced, join: produced, map: whole, filter: whole, forEach: whole,
    some: whole, every: whole, find: whole, findIndex: whole, findLast: whole, reduce: whole, flatMap: whole,
    sort: whole, reverse: whole, flat: produced,
  }],
  [Set.prototype, { add: once, has: once, delete: once, forEach: size }],
  [Map.prototype, { get: once, set: once, has: once, delete: once, forEach: size }],
  [Object, { keys: produced, values: produced, entries: produced }],
  [iteratorOf([]), { next: once }],
  [iteratorOf(new Set()), { next: once }],
  [iteratorOf(new Map()), { next: once }],
  [iteratorOf(''), { next: once }],
];
const WRAPPED = COSTS.flatMap(([target, costs]) => Object.entries(costs).map(([name, cost]) => ({ target, name, cost })));

/** Characters and elements the wrapped built-ins were asked to touch while fn ran. */
export function countWork(fn: () => void): number {
  let work = 0;
  const restore: (() => void)[] = [];
  try {
    WRAPPED.forEach(({ target, name, cost }) => {
      const descriptor = Object.getOwnPropertyDescriptor(target, name)!;
      const original = descriptor.value as Fn;
      restore[restore.length] = () => Object.defineProperty(target, name, descriptor);
      Object.defineProperty(target, name, {
        ...descriptor,
        value(this: unknown, ...args: unknown[]) {
          const result = Reflect.apply(original, this, args);
          work += cost(this, args, result);
          return result;
        },
      });
    });
    fn();
  } finally {
    for (let i = restore.length - 1; i >= 0; i--) restore[i]!();
  }
  return work;
}

/** `large` must be 4x the input of `small`: linear work is about 4x, quadratic about 16x. */
export function expectLinearWork(small: () => void, large: () => void): void {
  // Timed before this check wraps anything: the engine keeps slower iteration paths afterwards.
  const start = process.cpuUsage();
  large();
  const used = process.cpuUsage(start);

  const ws = countWork(small);
  const wl = countWork(large);
  expect(ws).toBeGreaterThan(0);
  expect(wl / ws).toBeLessThan(4.5);
  expect((used.user + used.system) / 1000).toBeLessThan(12_000);
}
