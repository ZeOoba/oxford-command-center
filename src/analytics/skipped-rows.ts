// Rows a workbook reader leaves out although they hold real data. A page that adds a sheet up must not read it as whole.
import type { DataQualityFlag } from '../contracts/index';

/** `DataQualityFlag.field` of such a row; `entity` is `<sheet>-row-<n>`. */
export const ROW_SKIPPED_FIELD = 'rowSkipped';
/** `DataQualityFlag.field` for ended leases with no rent at all, one flag for the sheet; `rawValue` is their total SF. */
export const ENDED_NO_RENT_FIELD = 'endedNoRent';

const SHEETS = { property: 'Property NOI', 'rent-roll': 'the rent roll', loan: 'the Loan Index', cash: 'the cash sheet', insurance: 'Insurance Renewals' } as const;
export type SkippedSheet = keyof typeof SHEETS;

export function skippedRowFlag(sheet: SkippedSheet, row: number, why: string): DataQualityFlag {
  return { entity: `${sheet}-row-${row}`, field: ROW_SKIPPED_FIELD, issue: `row skipped — ${why}`, severity: 'warn' };
}

/** "2 in the rent roll, 1 in the cash sheet", or null when no row was left out of these sheets. */
export function skippedRows(flags: readonly DataQualityFlag[] | undefined, sheets: readonly SkippedSheet[] = Object.keys(SHEETS) as SkippedSheet[]): string | null {
  const counts = sheets.map((sheet) => {
    // Every `rent-roll-row-` flag is a skipped row, whatever its field.
    const n = new Set((flags ?? []).filter((f) => f.entity.startsWith(`${sheet}-row-`) && (f.field === ROW_SKIPPED_FIELD || sheet === 'rent-roll')).map((f) => f.entity)).size;
    return n === 0 ? null : `${n} in ${SHEETS[sheet]}`;
  });
  return counts.filter((c) => c !== null).join(', ') || null;
}
