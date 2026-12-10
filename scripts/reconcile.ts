import ExcelJS from 'exceljs';
import { findRentRollColumns, inferType, parseWorkbook, rentTotalColumns } from '../server/workbook/parse';
import { annualRentGapIsExplainedByAbatement, checkCashInvariants } from '../server/reconcile-runtime';
import { loadEnvFile } from '../server/load-env';
import { workbookPath } from '../server/config';
import { loadCache } from '../server/ar/mapping-cache';
import { checkMappingCache } from '../server/ar/mapping-cache-basis';
import { arOnlyOutsideRoster, loadArOnlyLeases } from '../server/ar/ar-only-leases';

loadEnvFile();

type CellValue = ExcelJS.CellValue;
const cv = (v: CellValue | undefined): unknown => {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('result' in v) return (v as { result?: unknown }).result ?? null;
  }
  return v ?? null;
};
const num = (v: unknown): number | null => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = parseFloat(v.replace(/[$,%\s]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

interface Check {
  label: string;
  expected: number;
  actual: number;
  tol: number;
  note?: string;
}

async function main() {
  const { snapshot, excludedHoldings } = await parseWorkbook(workbookPath());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(workbookPath());

  const find = (sheet: string, pred: (c1: string) => boolean, col: number, fromRow = 1): number | null => {
    const ws = wb.getWorksheet(sheet);
    if (!ws) return null;
    for (let r = fromRow; r <= ws.rowCount; r++) {
      const c1 = String(cv(ws.getRow(r).getCell(1).value) ?? '');
      const c2 = String(cv(ws.getRow(r).getCell(2).value) ?? '');
      if (pred(`${c1} ${c2}`)) return num(cv(ws.getRow(r).getCell(col).value));
    }
    return null;
  };

  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  // Workbook's own totals cells (independent re-read).
  const wbNoi = find('Property NOI', (c) => /portfolio total/i.test(c), 13) ?? NaN;
  const wbValue = find('Property NOI', (c) => /portfolio total/i.test(c), 10) ?? NaN;
  // The rent roll's Portfolio Total sits in the "Annual Rent" column. Locate it by header (the same
  // rule parse.ts uses) so a column insert cannot make the gate and the runtime read different cells;
  // col 14 is only the fallback for a sheet with no recognisable header.
  // Same candidate columns, in the same order, as parseLeases (rentTotalColumns): the header column, plus
  // the one-column-right offset ONLY for the documented pre-2026-10 layout.
  const rentRollWs = wb.getWorksheet('Master Tenant Rent Roll');
  const rentRollCols = rentRollWs ? findRentRollColumns(rentRollWs) : null;
  const rentTotalCols = rentTotalColumns(rentRollCols?.annualCol ?? null, rentRollCols?.abatedCol ?? null);
  const wbRent =
    rentTotalCols
      // Start below the header row: a Portfolio Total line at/above it is a summary line (same rule as parseLeases).
      .map((col) => find('Master Tenant Rent Roll', (c) => /portfolio total/i.test(c), col, (rentRollCols?.headerRow ?? 0) + 1))
      .find((v) => v !== null) ??
    // Totals-on-top: no numeric total below the header, so fall back to the one above it (as parseLeases does).
    rentTotalCols
      .map((col) => find('Master Tenant Rent Roll', (c) => /portfolio total/i.test(c), col))
      .find((v) => v !== null) ??
    NaN;

  const annualRentSum = sum(snapshot.leases.map((l) => l.annualRent));
  const monthlyX12Sum = sum(snapshot.leases.map((l) => l.monthlyRent * 12));
  const annualRentExplained = annualRentGapIsExplainedByAbatement(snapshot.leases);

  // The residence is removed from the snapshot at parse (ruling 2026-10-30), but the workbook's
  // Portfolio Total row still includes it, so the independent re-read is restated net of it.
  const propertyNoiWs = wb.getWorksheet('Property NOI');
  let workbookResidenceRows = 0;
  for (let r = 1; propertyNoiWs && r <= propertyNoiWs.rowCount; r++) {
    const row = propertyNoiWs.getRow(r);
    const isPropertyRow = num(cv(row.getCell(1).value)) !== null && String(cv(row.getCell(2).value) ?? '').trim() !== '';
    // Same classifier as the parser (flex > retail > indust > residen), so a mixed type label such as
    // "Residential / Flex" cannot make the gate and the parser disagree (refute wf_b6010683-4be).
    const typeText = cv(row.getCell(3).value);
    if (isPropertyRow && inferType(typeText == null ? null : String(typeText)) === 'Residence') workbookResidenceRows++;
  }
  const excludedNote = excludedHoldings.count ? `net of ${excludedHoldings.count} excluded non-investment row(s)` : undefined;

  const checks: Check[] = [
    {
      label: 'Property NOI (Oxford) total',
      expected: wbNoi - excludedHoldings.noi,
      actual: sum(snapshot.properties.map((p) => p.noi)),
      tol: 1,
      note: excludedNote,
    },
    {
      label: 'Oxford value total',
      expected: wbValue - excludedHoldings.oxfordValue,
      actual: sum(snapshot.properties.map((p) => p.oxfordValue)),
      tol: 1,
      note: excludedNote,
    },
    {
      label: 'Annualized rent total',
      expected: wbRent - excludedHoldings.annualRent,
      actual: sum(snapshot.leases.map((l) => l.annualRent)),
      tol: 1,
      note: excludedNote,
    },
    {
      // Independent of the parser: count Residence-typed rows on the sheet itself, so a parse that
      // silently stopped excluding (or excluded the wrong rows) cannot agree with its own output.
      label: 'Residence rows excluded = residence rows on Property NOI',
      expected: workbookResidenceRows,
      actual: excludedHoldings.count,
      tol: 0,
      note: `snapshot carries ${snapshot.properties.filter((p) => p.type === 'Residence').length} residence row(s)`,
    },
    {
      label: 'Cash total = Σ entities',
      expected: snapshot.cash.totalCash,
      actual: sum(snapshot.cash.entities.map((e) => e.currentBalance)),
      tol: 2,
    },
    {
      label: 'Cash history latest = current total',
      expected: snapshot.cash.totalCash,
      actual: snapshot.cash.history.at(-1)?.total ?? NaN,
      tol: 2,
    },
    {
      label: 'Σ(monthly rent × 12) = Σ annual rent',
      expected: annualRentSum,
      // Abated months make Σ annual rent legitimately lower than Σ(monthly × 12). The gap is excused
      // only when EVERY lease's own annual rent is possible under an abatement (0 up to monthly × 12),
      // so an overstatement above 12 months or a negative still fails here even if the workbook's
      // total (a SUM of the same cells) contains it. In-range typos are caught per lease at parse
      // time (see parseLeases). Otherwise the strict check stands.
      actual: annualRentExplained ? annualRentSum : monthlyX12Sum,
      tol: 5,
      note: annualRentExplained && Math.abs(annualRentSum - monthlyX12Sum) > 5
        ? `gap vs Σ monthly×12 (${Math.round(monthlyX12Sum - annualRentSum).toLocaleString()}) is abated months; every lease's annual rent is within 0..monthly×12`
        : undefined,
    },
  ];

  let failed = 0;
  console.log('── RECONCILIATION GATE ($0 tolerance unless noted) ─────');
  for (const c of checks) {
    const diff = Math.abs(c.expected - c.actual);
    const pass = Number.isFinite(c.expected) && diff <= c.tol;
    if (!pass) failed++;
    console.log(
      `${pass ? '✓ PASS' : '✗ FAIL'}  ${c.label.padEnd(42)} exp ${Math.round(c.expected).toLocaleString()} · got ${Math.round(c.actual).toLocaleString()} · Δ ${diff.toFixed(2)}${c.note ? ` (${c.note})` : ''}`,
    );
  }

  // Date-aware cash invariants (2026-09-14 sweep). The "Cash history latest = current total" row
  // above is value-only and PASSES on the exact failure it should catch: a history slot clobbered
  // with the current total agrees with the headline because it was clobbered (found live: cash.asOf
  // 2026-09-10 over a history ending 2026-07-10, July's total bit-identical to September's). These
  // are boolean assertions, not expected/actual/tol rows, so they print as their own block. Shared
  // with checkSnapshot via checkCashInvariants -- one detector, not a copy that can drift; the
  // workbook re-read above is for the dollar totals, and these are about the parsed history array.
  // Only 'error' (cash.asOf later than generatedAt -- structurally impossible) fails the gate; the
  // rest print as WARN and never block, per the report-don't-refuse rule for plausible events.
  for (const f of checkCashInvariants(snapshot)) {
    const isError = f.severity === 'error';
    if (isError) failed++;
    console.log(`${isError ? '✗ FAIL' : '⚠ WARN'}  ${`Cash: ${f.field}`.padEnd(42)} ${f.issue}`);
  }

  // Count floor (non-zero, not exact-match): a parse that silently emptied a sheet must still
  // fail loudly. This was previously an EXACT count against hardcoded baselines (Properties 14 /
  // Leases 138 / Cash entities 16) captured on 2026-06-05 — a false-fail waiting on the next
  // genuine lease signing, property acquisition, or entity onboarding, and it was never the check
  // that actually caught anything: the phantom-vacancy-lease incident (2026-08-03, PR #250, +10
  // leases / a six-figure annualized-rent overstatement) shipped with the Lease count at exactly... 148, which this WOULD have
  // caught by luck of a stale baseline, but only because nobody had bumped the "138" since. The
  // "Annualized rent total" check above is the real, non-time-bombed assertion for exactly this
  // failure mode — it compares the snapshot's own derived total against the workbook's declared
  // total, which drifts with genuine business changes on its own and needs no hand-maintained
  // constant.
  const floors = [
    ['Properties', snapshot.properties.length],
    ['Leases', snapshot.leases.length],
    ['Cash entities', snapshot.cash.entities.length],
  ] as const;
  for (const [label, got] of floors) {
    const pass = got > 0;
    if (!pass) failed++;
    console.log(`${pass ? '✓ PASS' : '✗ FAIL'}  ${`Non-empty: ${label}`.padEnd(42)} got ${got}`);
  }

  // Entity-graph integrity: every counterparty edge must resolve to a real node.
  const propIds = new Set(snapshot.properties.map((p) => p.id));
  const loanIds = new Set(snapshot.loans.map((l) => l.id));
  const dealIds = new Set(snapshot.deals.map((d) => d.id));
  const insIds = new Set(snapshot.insurance.map((i) => i.id));
  let danglingEdges = 0;
  for (const cp of snapshot.counterparties) {
    danglingEdges += cp.links.properties.filter((id) => !propIds.has(id)).length;
    danglingEdges += cp.links.loans.filter((id) => !loanIds.has(id)).length;
    danglingEdges += cp.links.deals.filter((id) => !dealIds.has(id)).length;
    danglingEdges += cp.links.insurance.filter((id) => !insIds.has(id)).length;
  }
  const edgesOk = danglingEdges === 0;
  if (!edgesOk) failed++;
  console.log(`${edgesOk ? '✓ PASS' : '✗ FAIL'}  ${'Counterparty edges resolve'.padEnd(42)} ${danglingEdges} dangling`);

  // AR mapping-cache referential integrity (2026-09-22 weekly sweep, finding 6): every non-SKIP
  // value in data/ar-mapping-cache.json must resolve to a lease id in the roster. Same shape as the
  // counterparty-edge check above — a cache entry is an edge from a tenant name to a lease, and a
  // dangling one silently demotes a previously human-confirmed attribution to "needs review". The
  // roster is the FULL leases array (Expired included), matching the importers' allLeaseIds.
  // A synthetic stand-in cache (test-seeded worktree) is checked against the synthetic snapshot, not
  // the real workbook — see server/ar/mapping-cache-basis.ts.
  // AR-only (former-tenant) leases (server/ar/ar-only-leases.ts) join the roster for this check only: a
  // vacated tenant who still owes rent keeps its confirmed mapping without a placeholder roster row.
  // An id the workbook carries again is a stale registry entry: reported, never a failure (roster wins).
  const rosterIds = snapshot.leases.map((l) => l.id);
  const arOnly = arOnlyOutsideRoster(loadArOnlyLeases(), rosterIds);
  const cacheCheck = checkMappingCache(process.cwd(), [...rosterIds, ...arOnly.active.map((l) => l.id)], loadCache());
  if (cacheCheck.failed) failed++;
  for (const line of cacheCheck.lines) console.log(line);
  // A registry propertyId must name a real property: a typo would silently disable the Format B
  // re-let guard for that entry (arOnlyUnitLeases scopes units by propertyId).
  const propertyIds = new Set(snapshot.properties.map((p) => p.id));
  const badProperty = arOnly.active.filter((l) => l.propertyId !== null && !propertyIds.has(l.propertyId));
  if (badProperty.length) {
    failed++;
    console.log(`✗ FAIL  ${'AR-only lease registry propertyIds'.padEnd(42)} unknown: ${badProperty.map((l) => `${l.id} → ${l.propertyId}`).join(', ')}`);
  }
  if (arOnly.active.length || arOnly.collisions.length) {
    console.log(`– INFO  ${'AR-only lease registry'.padEnd(42)} ${arOnly.active.length} in use${arOnly.collisions.length ? `, ${arOnly.collisions.length} stale (back on roster: ${arOnly.collisions.join(', ')})` : ''}`);
  }

  const peopleSeeded = snapshot.counterparties.filter((c) => c.source === 'memory').length;
  const peopleOk = peopleSeeded >= 4;
  if (!peopleOk) failed++;
  console.log(`${peopleOk ? '✓ PASS' : '✗ FAIL'}  ${'People-layer seed present (≥4)'.padEnd(42)} got ${peopleSeeded}`);

  console.log('───────────────────────────────────────────────────────');
  if (failed > 0) {
    console.error(`✗ Reconciliation FAILED: ${failed} check(s) off.`);
    process.exit(1);
  }
  console.log('✓ Reconciliation passed — derived totals match the workbook to tolerance.');
}

main().catch((err) => {
  console.error('✗ Reconciliation error:', err);
  process.exit(1);
});
