// tests/unit/property-negative-debt-service.test.ts
//
// A Debt Service cell typed as a negative number on the Property NOI sheet dropped the row (NOI and
// all) out of portfolio DSCR, so a 1.00x portfolio read 2.00x, and a blank sheet DSCR beside it raised
// no alert at all. The parser now stores the magnitude, flags the cell and works out the row's DSCR.
// Every case runs the real parser -> scenario -> DSCR tile -> alerts. Synthetic fixtures only.
import ExcelJS from 'exceljs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RATIFIED_GOVERNORS, type PortfolioSnapshot, type ScenarioName } from '@contracts/index';
import { parseWorkbook } from '../../server/workbook/parse';
import { applyScenario } from '../../src/analytics/engine';
import { dscrHeadroom } from '../../src/analytics/governor-headroom';
import { DEBT_SERVICE_SIGN_FIELD, blankGovernorInputs } from '../../src/analytics/governor-inputs';
import { evaluateConditions } from '../../src/analytics/conditions';
import { briefDscrSummary } from '../../server/brief/run';

type Cell = number | string | Date | null;
interface Row { noi: Cell; ds: Cell; dscr: Cell; loan?: Cell; ltv?: Cell }
const cells = (i: number, name: string, o: Row): Cell[] => [
  i, name, 'Industrial', 10000, 1, 1, new Date('2020-01-01'), 10_000_000, 1, 10_000_000, 900_000, 100_000, o.noi, o.noi, o.ds, null,
  null, o.dscr, 'Fixture Bank', o.loan === undefined ? 3_000_000 : o.loan, o.ltv === undefined ? 0.3 : o.ltv, null, null, 100000, null, null,
];

const ALPHA: Row = { noi: 400_000, ds: 200_000, dscr: 2 };
async function parse(rows: Record<string, Row>): Promise<PortfolioSnapshot> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Property NOI');
  Object.entries(rows).forEach(([name, r], i) => ws.addRow(cells(i + 1, name, r)));
  for (const n of ['Master Tenant Rent Roll', 'Loan Index', 'Cash Balances', 'Insurance Renewals', 'Monthly Checklist', 'Assumptions']) wb.addWorksheet(n);
  const dir = mkdtempSync(join(tmpdir(), 'negative-ds-'));
  try {
    const file = join(dir, 'fixture.xlsx');
    await wb.xlsx.writeFile(file);
    return { ...(await parseWorkbook(file)).snapshot, governors: RATIFIED_GOVERNORS } as unknown as PortfolioSnapshot;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function read(base: PortfolioSnapshot, scenario: ScenarioName = 'Base') {
  const s = applyScenario(base, scenario);
  const tile = dscrHeadroom(s.properties, RATIFIED_GOVERNORS.dscrFloor);
  return {
    tile,
    dscr: s.properties.find((p) => p.id === 'bravo')!.dscr,
    alerts: evaluateConditions(s, { now: Date.parse('2026-12-12') }).filter((c) => c.id.startsWith('dscr')).map((c) => c.id),
  };
}
const signFlags = (s: PortfolioSnapshot) => s.dataQuality.filter((f) => f.field === DEBT_SERVICE_SIGN_FIELD);

describe('a negative Debt Service cell counts at its full size', () => {
  it('shows the 1.00x portfolio breach that used to read 2.00x', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 200_000, ds: -400_000, dscr: -0.5 } }));
    expect(r.tile.portfolio).toBe(1);
    expect(r.tile.breached).toBe(true);
    expect(r.tile.leveredCount).toBe(2);
    expect(r.tile.weakest).toMatchObject({ id: 'bravo', dscr: 0.5 });
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
  });

  it('shows the 1.20x Downside breach that used to read 1.80x', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 200_000, ds: -250_000, dscr: -0.8 } }), 'Downside');
    expect(r.tile.portfolio).toBeCloseTo(1.2, 10);
    expect(r.tile.breached).toBe(true);
  });

  it('fires the 1.17x Downside warning that used to stay at the sheet 1.30x', async () => {
    const base = await parse({ Alpha: ALPHA, Bravo: { noi: 130_000, ds: -100_000, dscr: 1.3 } });
    expect(read(base).alerts).toEqual([]);
    const down = read(base, 'Downside');
    expect(down.dscr).toBeCloseTo(1.17, 10);
    expect(down.alerts).toEqual(['dscr-bravo']);
  });

  it.each(['Base', 'Downside', 'Upside'] as const)('gives the same DSCR, tile and alerts as the positive cell (%s)', async (scenario) => {
    const at = async (ds: number, dscr: number | null) => read(await parse({ Alpha: ALPHA, Bravo: { noi: 200_000, ds, dscr } }), scenario);
    const positive = await at(250_000, 0.8);
    for (const sheet of [-0.8, 0.8, 0, null]) expect(await at(-250_000, sheet)).toEqual(positive);
  });

  it('alerts when the sheet DSCR is blank and the row is the only levered property', async () => {
    const r = read(await parse({ Bravo: { noi: 200_000, ds: -400_000, dscr: null } }));
    expect(r.tile).toMatchObject({ portfolio: 0.5, breached: true, leveredCount: 1 });
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
  });

  it('drops the false alarm a negative sheet DSCR raised on a healthy row', async () => {
    const base = await parse({ Alpha: ALPHA, Bravo: { noi: 500_000, ds: -250_000, dscr: -2 } });
    expect(read(base)).toMatchObject({ dscr: 2, alerts: [] });
    expect(briefDscrSummary(base.properties)).toBe('min 2.00x');
  });

  it('keeps a true negative DSCR when NOI itself is negative (the sheet formula reads +0.2x)', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: -50_000, ds: -250_000, dscr: 0.2 } }));
    expect(r.dscr).toBe(-0.2);
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
  });

  it('treats a typed $0 balance beside it as unknown, as it does beside a positive payment', async () => {
    const at = async (ds: number) => blankGovernorInputs((await parse({ Bravo: { noi: 200_000, ds, dscr: null, loan: 0, ltv: 0 } })).properties[0]!);
    expect(await at(100_000)).toEqual(['loanBalance']);
    expect(await at(-100_000)).toEqual(['loanBalance']);
  });
});

describe('a sheet DSCR that disagrees with NOI / debt service', () => {
  // A sheet formula divides by the negative cell, so its figure is negative: -0.80x is 0.80x (refute 2026-12-13).
  it.each([
    ['Base', 0.8, 0.8], ['Downside', 0.8, 0.72], ['Upside', 0.8, 0.8],
    ['Base', -0.8, 0.8], ['Downside', -0.8, 0.72], ['Upside', -0.8, 0.8],
  ] as const)('never loses the breach a lower sheet DSCR shows (%s, sheet %s)', async (scenario, dscr, want) => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 350_000, ds: -250_000, dscr } }), scenario);
    expect(r.dscr).toBeCloseTo(want, 10);
    expect(r.tile.weakest).toMatchObject({ id: 'bravo' });
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
  });

  it('keeps a sheet figure just under the floor, however close NOI / debt service is (1.248x vs 1.251x)', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 312_750, ds: -250_000, dscr: 1.248 } }));
    expect(r.dscr).toBe(1.248);
    expect(r.alerts).toEqual(['dscr-bravo']);
  });

  // NOI / debt service is 1.20x. Only a gap past rounding is a disagreement that Upside must not lift.
  it.each([[1.19, 1.19], [1.197, 1.32]])('Upside holds a sheet %sx at %sx', async (dscr, want) => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 300_000, ds: -250_000, dscr } }), 'Upside');
    expect(r.dscr).toBeCloseTo(want, 10);
  });

  it('uses the recomputed figure when the sheet reads higher', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 200_000, ds: -250_000, dscr: 1.4 } }));
    expect(r.dscr).toBe(0.8);
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
  });
});

describe('a blank NOI beside it', () => {
  it.each(['Base', 'Downside', 'Upside'] as const)('keeps a sheet DSCR below the floor, so its alert is not lost (%s)', async (scenario) => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: null, ds: -250_000, dscr: 0.8 } }), scenario);
    expect(r.dscr).toBe(0.8);
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
    expect(r.tile).toMatchObject({ portfolio: null, breached: false });
    expect(r.tile.incomplete.map((i) => i.id)).toEqual(['bravo']);
  });

  it.each(['Base', 'Downside', 'Upside'] as const)('keeps a negative sheet DSCR as it is, never its size, so its alert is not cleared (%s)', async (scenario) => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: null, ds: -250_000, dscr: -2 } }), scenario);
    expect(r.dscr).toBe(-2);
    expect(r.alerts).toEqual(['dscr-floor-bravo']);
  });

  it('leaves DSCR unknown when the sheet has none, never 0x', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: null, ds: -250_000, dscr: 0 } }));
    expect(r.dscr).toBeNull();
    expect(r.tile.portfolio).toBeNull();
  });
});

describe('the data-quality flag', () => {
  it('names the typed figure, what was used, and the cells it did not correct', async () => {
    const s = await parse({ Alpha: ALPHA, Bravo: { noi: 200_000, ds: -250_000, dscr: -0.8 } });
    expect(signFlags(s)).toEqual([{
      entity: 'bravo', field: DEBT_SERVICE_SIGN_FIELD, rawValue: '-250000', severity: 'warn',
      issue: 'negative Debt Service: read as its positive amount. DSCR is the lower of the sheet figure (ignoring its sign) and NOI / Debt Service. Net Cash Flow and Cash-on-Cash still come from the sheet and may be overstated. Correct the sign in the workbook',
    }]);
    const p = s.properties.find((x) => x.id === 'bravo')!;
    expect(p.debtService).toBe(250_000);
    expect(p.flags).toContainEqual(signFlags(s)[0]);
  });

  it.each([
    ['disagree', { noi: 350_000, dscr: 0.8 }, 'The sheet DSCR (0.800x) and NOI / Debt Service (1.400x) disagree, so the lower is used (ignoring the sheet sign).'],
    ['disagree, negative sheet', { noi: 350_000, dscr: -0.8 }, 'The sheet DSCR (-0.800x) and NOI / Debt Service (1.400x) disagree, so the lower is used (ignoring the sheet sign).'],
    ['a gap past rounding', { noi: 300_000, dscr: 1.19 }, 'The sheet DSCR (1.190x) and NOI / Debt Service (1.200x) disagree'],
    ['a gap within rounding', { noi: 300_000, dscr: 1.197 }, 'DSCR is the lower of the sheet figure (ignoring its sign) and NOI / Debt Service.'],
    ['a negative NOI the sheet already agrees with', { noi: -50_000, dscr: -0.2 }, 'DSCR matches NOI / Debt Service (-0.200x).'],
    ['a blank sheet DSCR', { noi: 300_000, dscr: null }, 'DSCR is worked out from NOI.'],
    ['a zero sheet DSCR', { noi: 300_000, dscr: 0 }, 'DSCR is worked out from NOI.'],
    ['blank NOI', { noi: null, dscr: 0.8 }, 'NOI is blank, so DSCR cannot be checked and the sheet figure is shown as it stands.'],
    ['blank NOI and blank DSCR', { noi: null, dscr: null }, 'DSCR is unknown while NOI is blank.'],
    ['blank NOI and a zero DSCR', { noi: null, dscr: 0 }, 'DSCR is unknown while NOI is blank.'],
  ])('says how DSCR was reached: %s', async (_label, o, want) => {
    const [f] = signFlags(await parse({ Bravo: { ...o, ds: -250_000 } }));
    expect(f!.issue).toContain(want);
  });

  it.each([[250_000, 0.5], [250_000, 2], [250_000, null], [0, null], [null, null]])('leaves a positive, zero or blank cell exactly as it was (%s, sheet DSCR %s)', async (ds, dscr) => {
    const s = await parse({ Alpha: ALPHA, Bravo: { noi: 200_000, ds, dscr } });
    expect(signFlags(s)).toEqual([]);
    // 200K / 250K is 0.8x: beside a positive cell the sheet DSCR is still trusted, whatever it reads.
    expect(s.properties.find((p) => p.id === 'bravo')).toMatchObject({ debtService: ds ?? 0, dscr });
  });

  it('still recomputes a positive row from shocked NOI, whatever its sheet DSCR reads', async () => {
    const r = read(await parse({ Alpha: ALPHA, Bravo: { noi: 350_000, ds: 250_000, dscr: 0.8 } }), 'Upside');
    expect(r.dscr).toBeGreaterThan(1.4);
  });
});
