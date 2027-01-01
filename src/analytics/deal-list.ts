// Can the served deal list be trusted to be whole? Shared by the server's name gates and the client.
import type { DataQualityFlag } from '../contracts/index';

/** Did the live deal pipeline fail? (server/sources/notion-deals.ts writes this flag and documents it.) */
export function hasDealsPipelineFailure(flags: readonly DataQualityFlag[]): boolean {
  return flags.some((f) => f.severity === 'error' && f.entity === 'deals' && f.field === 'pipeline');
}

/** Can the served deal list be missing a deal? In a Notion outage Brain serves the seed-only list; after
 *  a failed workbook read (meta.fallback) it serves the last list it had, which can miss a newer deal. */
export const dealListIncomplete = (s: { meta?: { fallback?: boolean }; dataQuality?: readonly DataQualityFlag[] }): boolean =>
  s.meta?.fallback === true || hasDealsPipelineFailure(s.dataQuality ?? []);
