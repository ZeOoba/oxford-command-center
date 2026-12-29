import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { Lock } from 'lucide-react';
import ExcelJS from 'exceljs';
import { buildXlsx, columnLetter, excelDate, type XlsxCell } from '../../src/lib/xlsx';
import { toCell, readTable, tableName, tableWorkbook, exportFilename } from '../../src/lib/table-export';
import { DataTable, type Column } from '../../src/primitives/DataTable';
import { TableExport } from '../../src/primitives/TableExport';

const num = (c: XlsxCell) => (c?.t === 'n' ? c.v : c);
const open = async (bytes: Uint8Array) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes.buffer as ArrayBuffer);
  return wb;
};
const tableOf = (html: string) => {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  return host.querySelector('table')!;
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('toCell: what is shown decides, the sort value only adds hidden digits', () => {
  it.each([
    ['$1,234', undefined, 1234],
    ['-$1,234', undefined, -1234],
    ['$-1,234', undefined, -1234],
    ['−$1,234', undefined, -1234],
    ['($1,234)', undefined, -1234],
    ['12.3%', undefined, 0.123],
    ['+5.0%', undefined, 0.05],
    ['▼ 5.0%', undefined, -0.05],
    ['▲ 5.0%', undefined, 0.05],
    ['▲ +$5k', undefined, 5000],
    ['▼ -$5k', undefined, -5000],
    ['1.25x', undefined, 1.25],
    ['12,000 SF', undefined, 12000],
    ['45d', undefined, 45],
    ['2025', undefined, 2025],
    ['0', undefined, 0],
    ['$1.2M', undefined, 1_200_000],
  ])('%s reads as a number', (text, raw, want) => {
    expect(num(toCell(text, raw))).toBeCloseTo(want, 10);
  });

  it.each([
    ['$1,234', 1234.49, 1234.49],
    ['$1.2M', 1_234_567, 1_234_567],
    ['$1.90M', 1900738.8999999997, 1900738.9],
    ['12.3%', 0.12345, 0.12345],
    ['12.3%', 12.345, 0.12345],
    ['-4.0%', -0.0399, -0.0399],
  ])('%s takes the unrounded %s behind it', (text, raw, want) => {
    expect(num(toCell(text, raw))).toBeCloseTo(want, 10);
  });

  it('a sort value that disagrees with the screen is ignored: rank orders, stand-ins, flipped signs', () => {
    expect(toCell('—', -1)).toBeNull();
    expect(toCell('—', 99999)).toBeNull();
    expect(toCell('High', 2)).toEqual({ t: 's', v: 'High' });
    expect(num(toCell('$500', 7))).toBe(500);
    expect(num(toCell('$500', -500))).toBe(500);
  });

  it.each(['n/m', '0042', '3 / 5', 'v2', '101-B', '▼ $5', '($5', '12345678901234567', 'Mar 2027', 'Q3 2026', '95th', '105B', '2B', '4M', '12K', '=1+1', '1,23'])('%s stays text', (text) => {
    expect(toCell(text)).toEqual({ t: 's', v: text });
  });

  it('full dates become dates; an impossible one stays text', () => {
    expect(toCell('2027-03-09')).toEqual({ t: 'd', v: '2027-03-09' });
    expect(toCell('Mar 9, 2027')).toEqual({ t: 'd', v: '2027-03-09' });
    expect(toCell('9 Mar 2027')).toEqual({ t: 'd', v: '2027-03-09' });
    expect(toCell('3/9/2027')).toEqual({ t: 'd', v: '2027-03-09' });
    expect(toCell('2027-02-30')).toEqual({ t: 's', v: '2027-02-30' });
  });

  it('a rounded figure keeps showing its rounding; an exact one shows in full', () => {
    expect(toCell('$1.2M')).toMatchObject({ fmt: '"$"#,##0.0,,"M";-"$"#,##0.0,,"M"' });
    expect(toCell('$1.2M', 1_234_567)).toMatchObject({ fmt: '"$"#,##0;-"$"#,##0' });
    expect(toCell('1.25x')).toMatchObject({ fmt: '#,##0.00"x";-#,##0.00"x"' });
  });
});

describe('readTable', () => {
  it('keeps badges apart from names, drops control columns and opened panels, and spans group headers', () => {
    const t = tableOf(`<table>
      <thead><tr><th></th><th colspan="2">NOI</th><th>Actions</th></tr><tr><th>Property</th><th>2025 ↓</th><th>2026</th><th>Actions</th></tr></thead>
      <tbody>
        <tr><td>Alpha<span>Watch</span><button>Edit</button></td><td>$10</td><td>—</td><td><button>Resolve</button></td></tr>
        <tr><td colspan="4"><table><tbody><tr><td>detail</td></tr></tbody></table></td></tr>
        <tr><td><button>Beta</button></td><td colspan="2">not reported</td><td></td></tr>
      </tbody>
      <tfoot><tr><td>Total</td><td>$10</td><td>$0</td><td></td></tr></tfoot></table>`);
    const d = readTable(t);
    expect(d.header).toEqual(['Property', 'NOI / 2025', 'NOI / 2026']);
    expect(d.rows.map((r) => r.map((c) => c && c.v))).toEqual([
      ['Alpha Watch', 10, null],
      ['Beta', 'not reported', null],
      ['Total', 10, 0],
    ]);
    expect(d.footerRows).toBe(1);
  });

  it('a blank-header column is kept only when it says something', () => {
    const row = (a: string, b: string) => tableOf(`<table><thead><tr><th>A</th><th></th></tr></thead><tbody><tr><td>${a}</td><td>${b}</td></tr></tbody></table>`);
    expect(readTable(row('x', '<button>Open</button>')).header).toEqual(['A']);
    expect(readTable(row('x', '<span>inactive</span>')).header).toEqual(['A', 'Note']);
  });

  it('a figure with a note beside it splits in two, so the figure still adds up', () => {
    const t = tableOf(`<table><thead><tr><th>Property</th><th>2025</th><th>Margin</th></tr></thead><tbody>
      <tr><td><button><span aria-hidden="true">+</span><span>3034 Westerville Rd</span></button></td><td>$275,023 <span>▲ 12.6%</span></td><td><span>51%<span class="sr-only"> Amber</span></span></td></tr>
      <tr><td><span>1100</span> <span>Rarig</span></td><td>$288,596</td><td><span>n/m<span class="sr-only"> not meaningful</span></span></td></tr>
      <tr><td>Alpha</td><td>—</td><td>60%</td></tr></tbody></table>`);
    const d = readTable(t);
    expect(d.header).toEqual(['Property', '2025', '2025 (note)', 'Margin', 'Margin (note)']);
    expect(d.rows.map((r) => r.map((c) => c && c.v))).toEqual([
      ['3034 Westerville Rd', 275023, '▲ 12.6%', 0.51, 'Amber'],
      ['1100 Rarig', 288596, null, 'n/m', null],
      ['Alpha', null, null, 0.6, null],
    ]);
  });

  it('a value drawn in two parts, or a unit in its own element, does not split', () => {
    const t = tableOf('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>12 <span>/ 20</span></td><td>1,234 <span>SF</span></td></tr></tbody></table>');
    expect(readTable(t)).toMatchObject({ header: ['A', 'B'], rows: [[{ t: 's', v: '12 / 20' }, { t: 'n', v: 1234 }]] });
  });

  it('a unit, suite or account column is names, whatever its digits look like', () => {
    const t = tableOf('<table><thead><tr><th>Unit</th><th>Suite</th><th>GL</th><th>Unit cost</th></tr></thead><tbody><tr><td>105B</td><td>12d</td><td>5010</td><td>$4</td></tr><tr><td>101 <span>rear</span></td><td>3x</td><td>—</td><td>$5</td></tr></tbody></table>');
    const d = readTable(t);
    expect(d.header).toEqual(['Unit', 'Suite', 'GL', 'Unit cost']);
    expect(d.rows).toEqual([
      [{ t: 's', v: '105B' }, { t: 's', v: '12d' }, { t: 's', v: '5010' }, expect.objectContaining({ v: 4 })],
      [{ t: 's', v: '101 rear' }, { t: 's', v: '3x' }, null, expect.objectContaining({ v: 5 })],
    ]);
  });

  it('a status word survives a column that is mostly n/m', () => {
    const nm = '<tr><td>x</td><td><span>n/m</span></td></tr>';
    const t = tableOf(`<table><thead><tr><th>P</th><th>Recovery</th></tr></thead><tbody><tr><td>a</td><td><span>35%<span class="sr-only"> Red</span></span></td></tr>${nm}${nm}${nm}</tbody></table>`);
    expect(readTable(t).rows[0]!.map((c) => c && c.v)).toEqual(['a', 0.35, 'Red']);
  });

  it('a locked deal stays marked confidential, and an action button is not data', () => {
    render(<table><thead><tr><th>Deal</th><th>Appeals</th></tr></thead><tbody><tr><td><span>Alpha</span><Lock size={11} /></td><td><button aria-label="File appeal for Alpha">File Appeal</button></td></tr><tr><td>Beta</td><td>FY2026 Filed <button aria-label="File appeal for Beta">File Appeal</button></td></tr></tbody></table>);
    expect(readTable(screen.getByRole('table')).rows.map((r) => r.map((c) => c && c.v))).toEqual([['Alpha (Confidential)', null], ['Beta', 'FY2026 Filed']]);
  });

  it('a table grouped by heading rows gets no filter, and the headings are not counted', async () => {
    const t = tableOf('<table><thead><tr><th>Tenant</th><th>Rent</th></tr></thead><tbody><tr><td colspan="2">0–12 months</td></tr><tr><td>a</td><td>$1</td></tr></tbody></table>');
    const d = readTable(t);
    expect(d).toMatchObject({ sectionRows: 1, rows: [[{ v: '0–12 months' }, null], [{ v: 'a' }, { v: 1 }]] });
    const wb = await open(tableWorkbook('Ladder', d, '/p', new Date(2026, 0, 1)));
    expect(wb.worksheets[0]!.autoFilter).toBeFalsy();
    expect(wb.worksheets[1]!.getCell('B5').value).toBe(1);
  });

  it('an empty box exports as blank, not as its hidden label; a filled one as its value', () => {
    const t = tableOf('<table><thead><tr><th>P</th><th>Budget</th></tr></thead><tbody><tr><td>a</td><td><input aria-label="Budget for a"></td></tr><tr><td>b</td><td><input aria-label="Budget for b" value="120000"></td></tr></tbody></table>');
    expect(readTable(t).rows.map((r) => r[1] && r[1].v)).toEqual([null, 120000]);
  });

  it('sort values still line up with their rows when a panel is open above them', () => {
    const t = tableOf('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td colspan="2"><input></td></tr><tr><td>x</td><td>$1</td></tr></tbody></table>');
    expect(readTable(t, (r, c) => (r === 1 && c === 1 ? 1.25 : undefined)).rows).toMatchObject([[{ v: 'x' }, { v: 1.25 }]]);
  });

  it('is named by its label, else the nearest heading above it', () => {
    const t = tableOf('<h1>Page</h1><section><h3>Rent Roll</h3><div><table></table></div></section><h3>Later</h3>');
    expect(tableName(t)).toBe('Rent Roll');
    t.setAttribute('aria-label', 'Own name');
    expect(tableName(t)).toBe('Own name');
  });
});

describe('the workbook opens and holds what was read', () => {
  it('types, formats, filter range, frozen header and awkward text survive a real reader', async () => {
    const data = {
      header: ['Name', 'Rent', 'Ends'],
      rows: [
        [toCell('A & B <"LLC">\u0001'), toCell('$1,234', 1234.4), toCell('2027-03-09')],
        [toCell('=HYPERLINK("x")'), null, null],
        [toCell('Total'), toCell('$1,234'), null],
      ],
      footerRows: 1,
      sectionRows: 0,
    };
    const wb = await open(tableWorkbook('Rent: roll / 2026', data, '/leases', new Date(2026, 11, 29, 9, 5)));
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Rent roll 2026', 'About']);
    const ws = wb.worksheets[0]!;
    expect(ws.getCell('A1').value).toBe('Name');
    expect(ws.getCell('A2').text).toBe('A & B <"LLC">');
    expect(ws.getCell('B2').value).toBe(1234.4);
    expect(ws.getCell('B2').numFmt).toContain('#,##0');
    expect((ws.getCell('C2').value as Date).toISOString()).toBe('2027-03-09T00:00:00.000Z');
    // Text that looks like a formula stays text.
    expect(ws.getCell('A3').type).not.toBe(ExcelJS.ValueType.Formula);
    expect(ws.getCell('B3').value).toBeNull();
    expect(ws.autoFilter).toBe('A1:C3');
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(wb.worksheets[1]!.getCell('B4').value).toBe('2026-12-29 09:05');
    expect(wb.worksheets[1]!.getCell('B5').value).toBe(2);
  });

  it('sheet names are legal and never repeat; columns pass Z', async () => {
    const s = (name: string) => ({ name, header: ['a'], rows: [] });
    const long = 'x'.repeat(40);
    const wb = await open(buildXlsx([s(long), s(long.toUpperCase()), s("'[]'")]));
    const names = wb.worksheets.map((w) => w.name);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(3);
    expect(names.every((n) => n.length <= 31)).toBe(true);
    expect([0, 25, 26, 701, 702].map(columnLetter)).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
    expect(excelDate('1900-03-01')).toBe(61);
  });

  it('files are named for the table and the local day', () => {
    expect(exportFilename('Budget vs. Actual NOI', new Date(2026, 0, 5))).toBe('ORA_BudgetVsActualNOI_2026-01-05.xlsx');
    expect(exportFilename(`${'Long deal name '.repeat(9)}sale comps (Confidential)`, new Date(2026, 0, 5))).toMatch(/^ORA_Long\w{56}_CONFIDENTIAL_2026-01-05\.xlsx$/);
    expect(exportFilename('—', new Date(2026, 0, 5))).toBe('ORA_Table_2026-01-05.xlsx');
  });
});

describe('the button', () => {
  interface Row { id: string; rent: number }
  const cols: Column<Row>[] = [
    { key: 'id', header: 'Id', render: (r) => r.id, sortValue: (r) => r.id },
    { key: 'rent', header: 'Rent', render: (r) => `$${Math.round(r.rent).toLocaleString('en-US')}`, sortValue: (r) => r.rent },
  ];
  /** Clicks Excel and returns the first sheet of the file it saved. */
  const press = async () => {
    let blob: Blob | undefined;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => ((blob = b), 'blob:x'), revokeObjectURL: () => {} }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Export table to Excel' }));
    const bytes = await new Promise<ArrayBuffer>((res) => {
      const r = new FileReader();
      r.onload = () => res(r.result as ArrayBuffer);
      r.readAsArrayBuffer(blob!);
    });
    return (await open(new Uint8Array(bytes))).worksheets[0]!;
  };

  it('exports every row of a long table, not only the ones scrolled into view, in the order shown', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, rent: i + 0.25 }));
    render(<DataTable columns={cols} rows={rows} getRowId={(r) => r.id} maxHeight={300} initialSort={{ key: 'rent', dir: 'desc' }} />);
    const drawn = () => document.querySelectorAll('tbody tr:not([aria-hidden])').length;
    const before = drawn();
    expect(before).toBeLessThan(200);
    const ws = await press();
    expect(ws.actualRowCount).toBe(201);
    expect(ws.getCell('A2').text).toBe('r199');
    expect(ws.getCell('B2').value).toBe(199.25);
    expect(ws.getCell('B201').value).toBe(0.25);
    expect(drawn()).toBe(before);
  });

  it('an empty table, or one that opts out, has no button', () => {
    render(<DataTable columns={cols} rows={[]} getRowId={(r) => r.id} />);
    render(<DataTable columns={cols} rows={[{ id: 'a', rent: 1 }]} getRowId={(r) => r.id} exportable={false} />);
    expect(screen.queryByRole('button', { name: 'Export table to Excel' })).toBeNull();
  });

  it('above a hand-written table it exports that table', async () => {
    render(
      <div>
        <TableExport />
        <div><table><thead><tr><th>P</th></tr></thead><tbody><tr><td>Alpha</td></tr></tbody></table></div>
        <table><tbody><tr><td>Other</td></tr></tbody></table>
      </div>,
    );
    expect((await press()).getCell('A2').text).toBe('Alpha');
  });
});
