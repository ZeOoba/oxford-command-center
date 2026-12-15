// server/ar/report-label.ts
//
// The audience tag inside a provenance label (written by rm-report-series.ts, stored as a record's
// `sourceFile`): "Sepich Portfolio Delinquency [All tenants, Delinquency_2026....xls] 2026-10-13.xls".

import type { ReportAudience } from './rent-manager-delinquency';

export const AUDIENCE_TAG_RE = /\s*\[(All|Current) tenants\b[^\]]*\]/;

/** This tag marks a record that includes a past tenant's account. */
const PAST_ACCOUNT_TAG = '[All tenants + past account';

export function withPastAccountTag(label: string): string {
  return label.replace('[All tenants', PAST_ACCOUNT_TAG);
}

export function withoutPastAccountTag(label: string): string {
  return label.replace(PAST_ACCOUNT_TAG, '[All tenants');
}

export function hasPastAccountTag(sourceFile: string): boolean {
  return sourceFile.includes(PAST_ACCOUNT_TAG);
}

/** "<series name> <date>", the date being the last thing before the extension. */
export const DATED_NAME_RE = /^(.*?)[\s_-]+(?:\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})$/;

/** True when the name ends in a report date, so its series is recognizable. A browser's "(1)" copy is not. */
export function hasReportDate(sourceFile: string): boolean {
  return DATED_NAME_RE.test(sourceFile.replace(/\.[^./\\]+$/, ''));
}

/** The audience a provenance label records, or null for a plain filename. */
export function labelAudience(sourceFile: string): ReportAudience | null {
  const m = sourceFile.match(AUDIENCE_TAG_RE);
  return m ? (m[1] === 'All' ? 'all' : 'current') : null;
}
