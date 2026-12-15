import { describe, it, expect } from 'vitest';
import { LEASE_FIELDS, FIELD_IDS, validateFieldValue } from '../../server/warehouse/lease-fact-fields';

describe('LEASE_FIELDS', () => {
  it('covers exactly the twelve P1 fields', () => {
    expect(FIELD_IDS).toEqual([
      'commencement_date', 'expiration_date', 'rent_schedule', 'escalations',
      'renewal_options', 'renewal_notice', 'termination_rights', 'rofr_rofo',
      'security_deposit', 'guaranty', 'insurance_requirements', 'maintenance_split',
    ]);
  });

  it('marks the economically consequential fields, which drive mandatory human verification', () => {
    const economic = LEASE_FIELDS.filter((f) => f.economic).map((f) => f.id);
    expect(economic).toContain('expiration_date');
    expect(economic).toContain('renewal_notice');
    expect(economic).toContain('escalations');
    expect(economic).not.toContain('insurance_requirements');
  });

  it('gives every field a prompt line for the extractor', () => {
    for (const f of LEASE_FIELDS) expect(f.prompt.length).toBeGreaterThan(20);
  });
});

describe('validateFieldValue', () => {
  it('accepts an ISO date for a date field', () => {
    expect(validateFieldValue('expiration_date', '2029-01-31')).toEqual({ ok: true, value: '2029-01-31' });
  });

  it('rejects a US-format date, which is the classic silent corruption', () => {
    const r = validateFieldValue('expiration_date', '01/31/2029');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/YYYY-MM-DD/);
  });

  it('keeps a notice period in its own unit, and rejects a bare number', () => {
    const value = { count: 6, unit: 'months' };
    expect(validateFieldValue('renewal_notice', value)).toEqual({ ok: true, value });
    expect(validateFieldValue('renewal_notice', 180).ok).toBe(false);
    expect(validateFieldValue('renewal_notice', { count: -30, unit: 'days' }).ok).toBe(false);
  });

  it('rejects a date that is not on the calendar', () => {
    expect(validateFieldValue('expiration_date', '2029-02-31').ok).toBe(false);
  });

  it('rejects rent steps that overlap or run backwards', () => {
    const step = (from: string, to: string) => ({ from, to, annualRent: 1 });
    expect(validateFieldValue('rent_schedule', [step('2024-01-01', '2025-06-30'), step('2025-01-01', '2025-12-31')]).ok).toBe(false);
    expect(validateFieldValue('rent_schedule', [step('2025-01-01', '2024-01-01')]).ok).toBe(false);
  });

  it('accepts a rent schedule of dated steps', () => {
    const value = [{ from: '2024-02-01', to: '2025-01-31', annualRent: 96000 }];
    expect(validateFieldValue('rent_schedule', value)).toEqual({ ok: true, value });
  });

  it('rejects a rent schedule step missing its end date', () => {
    expect(validateFieldValue('rent_schedule', [{ from: '2024-02-01', annualRent: 96000 }]).ok).toBe(false);
  });

  it('rejects an unknown field id', () => {
    const r = validateFieldValue('favourite_colour', 'blue');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/unknown field/);
  });
});
