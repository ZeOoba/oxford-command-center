// server/ar/xls-read.ts
//
// Reader for legacy binary .xls workbooks (the Rent Manager portal's default export). ExcelJS reads
// .xlsx only, so python-calamine does the reading in a subprocess, the same boundary pdf-extract.ts
// uses for pdfplumber (interpreter: ORA_PYTHON, default `python`; needs `pip install python-calamine`).
// The cells are then placed in an in-memory ExcelJS workbook, so every existing detector and parser runs
// unchanged on an .xls.
//
// TEXT DECODING: the real exports (2026-10-13) come back with text split one byte per character
// ("T\0e\0n\0..."): UTF-16LE bytes read as a single-byte code page. Dropping the NULs would be right for
// ASCII and silently wrong for anything else, and a tenant name is a matching key, so decodeBiffText
// rebuilds the UTF-16 units and throws on text it cannot rebuild.

import { spawnSync } from 'node:child_process';
import ExcelJS from 'exceljs';

export type XlsCell = string | number | boolean | Date | null;
export interface XlsSheet {
  name: string;
  rows: XlsCell[][];
}

// Windows-1252 maps bytes 80-9F to characters above FF; this takes them back to the byte.
const CP1252_TO_BYTE: ReadonlyMap<string, number> = new Map(
  Array.from({ length: 32 }, (_, i) => [new TextDecoder('windows-1252').decode(Uint8Array.of(0x80 + i)), 0x80 + i] as const),
);

export function decodeBiffText(raw: string): string {
  if (!raw.includes('\0')) return raw;
  const bytes = Array.from(raw, (ch) => {
    const byte = CP1252_TO_BYTE.get(ch) ?? ch.codePointAt(0)!;
    if (byte > 0xff) throw new Error('Cannot decode .xls text: a NUL-padded cell holds a character that is not a single byte');
    return byte;
  });
  if (bytes.length % 2 !== 0) throw new Error('Cannot decode .xls text: a NUL-padded cell has an odd number of bytes');
  return Buffer.from(bytes).toString('utf16le');
}

/** Build an in-memory ExcelJS workbook from plain cell grids (row 0 = Excel row 1). */
export function sheetsToWorkbook(sheets: readonly XlsSheet[]): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name);
    s.rows.forEach((cells, r) =>
      cells.forEach((v, c) => {
        if (v !== null) ws.getCell(r + 1, c + 1).value = v;
      }),
    );
  }
  return wb;
}

const PY = `
import sys, json, datetime
import python_calamine as pc
def cell(v):
    if isinstance(v, datetime.datetime): return {"date": v.date().isoformat()}
    if isinstance(v, datetime.date): return {"date": v.isoformat()}
    if v is None or isinstance(v, (str, int, float, bool)): return v
    raise ValueError("unsupported cell type " + type(v).__name__)
wb = pc.CalamineWorkbook.from_filelike(open(sys.argv[1], 'rb'))  # by content: portals mislabel extensions
out = [{"name": n, "rows": [[cell(v) for v in r] for r in wb.get_sheet_by_name(n).to_python(skip_empty_area=False)]} for n in wb.sheet_names]
sys.stdout.write(json.dumps(out))
`;

/** Read an .xls from disk. Throws on a missing interpreter or module, an unreadable file, or text that
 *  cannot be decoded: the importer quarantines the file rather than importing a partial read. */
export function readXlsWorkbook(path: string): ExcelJS.Workbook {
  const r = spawnSync(process.env.ORA_PYTHON ?? 'python', ['-c', PY, path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`Cannot read .xls: Python did not run (${r.error.message})`);
  if (r.status !== 0) throw new Error(`Cannot read .xls (needs python-calamine): ${r.stderr.trim().split('\n').pop() ?? 'unknown error'}`);
  const sheets = JSON.parse(r.stdout) as Array<{ name: string; rows: Array<Array<string | number | boolean | null | { date: string }>> }>;
  return sheetsToWorkbook(
    sheets.map((s) => ({
      name: decodeBiffText(s.name),
      rows: s.rows.map((cells) =>
        cells.map((v) => {
          if (typeof v === 'string') return decodeBiffText(v) || null;
          return v !== null && typeof v === 'object' ? new Date(`${v.date}T00:00:00.000Z`) : v;
        }),
      ),
    })),
  );
}
