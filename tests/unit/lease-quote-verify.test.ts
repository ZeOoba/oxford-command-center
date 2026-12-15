// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { findQuotePages, quoteSupports } from '../../server/warehouse/lease-quote-verify';

const PAGES = [
  'LEASE AGREEMENT between LANDLORD LLC and EXAMPLE TENANT INC.',
  'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.',
  'Section 9. Renewal Option. Tenant shall deliver written notice not later than one hundred eighty (180) days prior to expiration.',
];

describe('findQuotePages', () => {
  it('finds the page a verbatim quote came from', () => {
    expect(findQuotePages('expires January 31, 2029', PAGES)).toEqual([2]);
  });

  it('matches across whitespace, case, smart quotes, dashes and line-break hyphens', () => {
    expect(findQuotePages('NOT LATER  THAN\nONE HUNDRED EIGHTY', PAGES)).toEqual([3]);
    expect(findQuotePages('The "Commencement Date" - as defined', ['The “Commencement Date” — as defined herein'])).toEqual([1]);
    expect(findQuotePages('the commencement date is fixed', ['the commence-\nment date is fixed'])).toEqual([1]);
  });

  it('reports nothing for a quote that appears nowhere — the hallucination signal', () => {
    expect(findQuotePages('Tenant shall pay a termination fee of $50,000', PAGES)).toEqual([]);
    expect(findQuotePages('   ', PAGES)).toEqual([]);
  });

  it('returns every page the quote is on, because one of them may be struck by hand', () => {
    expect(findQuotePages('common clause', ['common clause', 'other', 'common clause'])).toEqual([1, 3]);
  });
});

describe('quoteSupports', () => {
  it.each([
    ['expires January 31, 2029'],
    ['ending on the 31st day of January, 2029'],
    ['Expiration Date: 1/31/2029'],
    ['Expiration Date: 01-31-29'],
    ['expires Jan. 31, 2029'],
  ])('reads the date in "%s"', (quote) => {
    expect(quoteSupports('date', '2029-01-31', quote)).toBe(true);
    expect(quoteSupports('date', '2034-01-31', quote)).toBe(false);
  });

  it('rejects a quote with two dates, or none', () => {
    expect(quoteSupports('date', '2029-01-31', 'commences February 1, 2024 and expires January 31, 2029')).toBe(false);
    expect(quoteSupports('date', '2029-01-31', 'the last day of the sixtieth month')).toBe(false);
  });

  it.each([
    [{ count: 180, unit: 'days' }, 'one hundred eighty (180) days', true],
    [{ count: 6, unit: 'months' }, 'at least six (6) months prior', true],
    [{ count: 6, unit: 'months' }, 'at least six months prior', true],
    [{ count: 1, unit: 'years' }, 'one year prior', true],
    [{ count: 180, unit: 'days' }, 'at least six (6) months prior', false], // a conversion, not the lease's words
    [{ count: 90, unit: 'days' }, 'one hundred ninety days prior', false],
    [{ count: 1, unit: 'years' }, 'at least one (1) year and six months prior', false],
    [{ count: 12, unit: 'months' }, 'not less than six (6) nor more than twelve (12) months prior', false],
    [{ count: 6, unit: 'months' }, 'no earlier than twelve months and no later than six months prior', false],
    [{ count: 12, unit: 'months' }, 'nine to twelve months prior', false],
    [{ count: 270, unit: 'days' }, '180 to 270 days', false],
    [{ count: 270, unit: 'days' }, '180-270 days', false],
    [{ count: 5, unit: 'days' }, 'forty five days prior', false],
    [{ count: 10, unit: 'days' }, 'ten (10) business days prior', false],
    [{ count: 6, unit: 'months' }, 'not more than 12 months nor less than 6 months', false],
    [{ count: 12, unit: 'months' }, 'not less than 6, nor over 12 months', false],
    [{ count: 12, unit: 'months' }, 'minimum of 6 and maximum of 12 months', false],
    [{ count: 12, unit: 'months' }, '9 through 12 months', false],
    [{ count: 270, unit: 'days' }, 'not less than 180 nor greater than 270 days', false],
    [{ count: 6, unit: 'months' }, 'not sooner than six (6) months prior', false],
    [{ count: 12, unit: 'months' }, 'up to twelve (12) months prior', false],
    [{ count: 180, unit: 'days' }, 'within 180 days prior to expiration', false],
    [{ count: 6, unit: 'months' }, 'during the six months before expiration', false],
    [{ count: 2, unit: 'years' }, '2 1/2 years', false],
    [{ count: 5, unit: 'years' }, '1.5 years', false],
    [{ count: 60, unit: 'days' }, 'one hundred, sixty days', false],
    [{ count: 6, unit: 'months' }, 'a year and six months prior', false],
    [{ count: 12, unit: 'months' }, 'six (12) months prior', false], // the words and the figure disagree
    [{ count: 2, unit: 'years' }, 'two and one-half (2) years', false],
    [{ count: 6, unit: 'months' }, 'six and one-half (6) months', false],
    [{ count: 5, unit: 'days' }, 'fourty-five days prior', false],
    [{ count: 5, unit: 'days' }, 'ninty five days prior', false],
    [{ count: 12, unit: 'months' }, 'nine-twelve (12) months prior', false],
    [{ count: 120, unit: 'days' }, 'one hundred eighty (120) days prior', false],
    [{ count: 15, unit: 'days' }, 'forty-five (15) days prior', false],
    [{ count: 12, unit: 'months' }, 'not before twelve (12) months prior', false],
    [{ count: 5, unit: 'years' }, '.5 years', false],
    [{ count: 2, unit: 'years' }, 'two and a quarter (2) years', false],
    [{ count: 2, unit: 'years' }, 'two and a third (2) years', false],
    [{ count: 2, unit: 'years' }, 'two and \u00bd (2) years', false],
    [{ count: 5, unit: 'days' }, 'fourty-five (5) days prior', false],
    [{ count: 80, unit: 'days' }, 'l80 days prior', false],
    [{ count: 12, unit: 'months' }, 'beginning 12 months prior', false],
    [{ count: 12, unit: 'months' }, 'not prior to 12 months before expiration', false],
    [{ count: 12, unit: 'months' }, 'at the earliest twelve months prior', false],
    [{ count: 12, unit: 'months' }, 'not more then 12 months prior', false],
    [{ count: 120, unit: 'days' }, 'one hundred twenty (120) days prior', true],
    [{ count: 90, unit: 'days' }, 'not later than ninety (90) days prior to the expiration of the Term', true],
    [{ count: 180, unit: 'days' }, 'one hundred and eighty (180) calendar days prior', true],
    [{ count: 25, unit: 'days' }, 'twenty-five (25) days prior', true],
  ])('%o against "%s" is %s', (value, quote, expected) => {
    expect(quoteSupports('duration', value, quote)).toBe(expected);
  });

  it('matches money, and rejects a quote that does not state it', () => {
    expect(quoteSupports('money', 1000, 'a security deposit of $1,000.00')).toBe(true);
    expect(quoteSupports('money', 99999, 'term')).toBe(false);
    expect(quoteSupports('money', 1000, '$1,000.00 of the $2,000.00')).toBe(false);
  });

  it('needs every rent step in the quote, as an annual or a monthly figure', () => {
    const step = (annualRent: number) => ({ from: '2024-01-01', to: '2024-12-31', annualRent });
    expect(quoteSupports('schedule', [step(12000), step(12360)], '$1,000.00 per month, then $12,360.00 per year')).toBe(true);
    expect(quoteSupports('schedule', [step(60000)], 'Annual Rent Monthly Rent $60,000.00 $5,000.00')).toBe(true);
    expect(quoteSupports('schedule', [step(60000)], 'monthly installments of $5,000.00')).toBe(true);
    expect(quoteSupports('schedule', [step(5000)], '$5,000.00 per month')).toBe(false);
    expect(quoteSupports('schedule', [step(720000)], '$60,000.00 per year')).toBe(false);
    const three = '$60,000 per year; $61,800 per year; $63,654 per year';
    expect(quoteSupports('schedule', [step(60000), step(61800), step(63654)], three)).toBe(true);
    expect(quoteSupports('schedule', [step(60000), step(63654)], three)).toBe(false); // a dropped step
    expect(quoteSupports('schedule', [step(60000)], '$60,000.00 per year ($5.00 per square foot)')).toBe(true);
    const unclear = 'annual rent of $60,000.00 ($5,000.00 per month) for the first year and $61,800.00 for the second year';
    expect(quoteSupports('schedule', [step(60000)], unclear)).toBe(false);
    const firstYear = 'Monthly rent: $5,000.00 during the first year of the Term';
    expect(quoteSupports('schedule', [step(5000)], firstYear)).toBe(false);
    expect(quoteSupports('schedule', [step(5000)], '$5,000/mo. during the first year')).toBe(false);
    expect(quoteSupports('schedule', [step(60000)], '$5,000/mo. during the first year')).toBe(true);
    const perFoot = '$.50 per square foot per year, being $5,000 per month';
    expect(quoteSupports('schedule', [step(60000)], perFoot)).toBe(true);
    expect(quoteSupports('schedule', [step(5000)], perFoot)).toBe(false);
    expect(quoteSupports('schedule', [step(5000)], 'Rent: $5,000.00')).toBe(false); // a month or a year?
    expect(quoteSupports('schedule', [step(12000), step(13000)], '$1,000.00 per month')).toBe(false);
  });
});
