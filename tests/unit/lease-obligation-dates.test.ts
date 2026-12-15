// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  buildObligations,
  coversThrough,
  mergeSchedules,
  nextBusinessDay,
  noticeDeadline,
  previousBusinessDay,
} from '../../server/warehouse/lease-obligation-dates';

const days = (count: number) => ({ count, unit: 'days' as const });
const months = (count: number) => ({ count, unit: 'months' as const });
const step = (from: string, to: string, annualRent: number) => ({ from, to, annualRent });

describe('noticeDeadline', () => {
  it.each([
    ['2029-01-31', days(180), '2028-08-04'],
    ['2028-03-01', days(1), '2028-02-29'],
    ['2027-01-15', days(30), '2026-12-16'],
    ['2029-01-31', months(6), '2028-07-31'], // 180 days would be four days late
    ['2028-08-31', months(6), '2028-02-29'],
    ['2027-08-31', months(6), '2027-02-28'],
    ['2028-12-31', { count: 1, unit: 'years' as const }, '2027-12-31'], // 365 days would be a day late
    ['2028-02-29', { count: 1, unit: 'years' as const }, '2027-02-28'],
  ])('%s less %o is %s', (expiration, notice, expected) => {
    expect(noticeDeadline(expiration, notice)).toBe(expected);
  });

  it('rejects a non-positive period and a malformed date', () => {
    expect(() => noticeDeadline('2029-01-31', days(0))).toThrow(/positive/);
    expect(() => noticeDeadline('01/31/2029', days(180))).toThrow(/YYYY-MM-DD/);
  });
});

describe('business days', () => {
  it('moves a weekend back for a notice and forward for a bill', () => {
    expect(previousBusinessDay('2026-09-19')).toBe('2026-09-18');
    expect(previousBusinessDay('2026-09-20')).toBe('2026-09-18');
    expect(nextBusinessDay('2026-09-19')).toBe('2026-09-21');
    expect(previousBusinessDay('2026-09-17')).toBe('2026-09-17');
  });
});

describe('mergeSchedules', () => {
  const original = [step('2024-02-01', '2026-01-31', 100), step('2026-02-01', '2029-01-31', 110)];

  it('appends an extension without losing the earlier steps', () => {
    const extension = [step('2029-02-01', '2031-01-31', 120)];
    expect(mergeSchedules([original, extension])).toEqual([...original, ...extension]);
  });

  it('replaces only the dates an amendment covers, and resumes the old rent after', () => {
    expect(mergeSchedules([original, [step('2027-01-01', '2027-06-30', 50)]])).toEqual([
      original[0],
      step('2026-02-01', '2026-12-31', 110),
      step('2027-01-01', '2027-06-30', 50),
      step('2027-07-01', '2029-01-31', 110),
    ]);
  });
});

describe('coversThrough', () => {
  const steps = [step('2024-02-01', '2026-01-31', 100), step('2026-02-01', '2029-01-31', 110)];
  it('needs the steps to reach the end date without a gap', () => {
    expect(coversThrough(steps, '2029-01-31')).toBe(true);
    expect(coversThrough(steps, '2034-01-31')).toBe(false);
    expect(coversThrough([steps[0]!, step('2026-03-01', '2029-01-31', 110)], '2029-01-31')).toBe(false);
    expect(coversThrough([], '2029-01-31')).toBe(false);
  });
});

describe('buildObligations', () => {
  const expiration = { value: '2029-01-31', factId: 'f-exp' };

  it('puts a weekend notice deadline on the Friday before', () => {
    // 179 days before 2029-01-31 is Saturday 2028-08-05.
    const facts = { expiration_date: expiration, renewal_notice: { value: days(179), factId: 'f-notice' } };
    expect(buildObligations({ facts })).toEqual([
      {
        kind: 'renewal_notice',
        responsibleParty: 'tenant',
        triggerDate: '2029-01-31',
        dueDate: '2028-08-04',
        recurrence: null,
        sourceFactIds: ['f-exp', 'f-notice'],
      },
    ]);
  });

  it('takes rent bumps from dated steps: one each, none where rent is flat', () => {
    const steps = [
      step('2024-02-01', '2025-01-31', 100),
      step('2025-02-01', '2026-01-31', 110), // a Saturday, billed on the Monday
      step('2026-02-01', '2027-01-31', 110),
    ];
    const out = buildObligations({ facts: { expiration_date: expiration }, rentSteps: { steps, factId: 'f-rent' } });
    expect(out.map((o) => [o.kind, o.triggerDate, o.dueDate, o.sourceFactIds])).toEqual([
      ['escalation', '2025-02-01', '2025-02-03', ['f-exp', 'f-rent']],
    ]);
  });

  it('never turns the free-text escalation clause into a date', () => {
    const facts = {
      commencement_date: { value: '2024-02-01', factId: 'f-com' },
      expiration_date: expiration,
      escalations: { value: '3% each anniversary', factId: 'f-esc' },
    };
    expect(buildObligations({ facts })).toEqual([]);
  });

  it('emits nothing when the required facts are absent, rather than guessing', () => {
    expect(buildObligations({ facts: {} })).toEqual([]);
    expect(buildObligations({ facts: { renewal_notice: { value: days(180), factId: 'f' } } })).toEqual([]);
  });
});
