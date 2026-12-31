/**
 * A minimal .xlsx writer for the browser: typed cells, a styled frozen header with filters, and column
 * widths. exceljs is already a dependency, but bundling it would add about 950 kB to an app that
 * precaches its whole shell; this needs six small XML parts and an uncompressed ZIP.
 */
export type XlsxCell =
  | null
  | { t: 's'; v: string }
  /** `fmt` is an Excel number format. */
  | { t: 'n'; v: number; fmt: string }
  /** `v` is YYYY-MM-DD. */
  | { t: 'd'; v: string };

export interface XlsxSheet {
  name: string;
  header: string[];
  rows: XlsxCell[][];
  /** How many rows at the end are totals, kept outside the filter range so sorting never moves them. */
  footerRows?: number;
  /** Leaves out the filter arrows, for sheets whose rows only make sense in order. */
  noFilter?: boolean;
}

/** The last row the filter covers; 1 (the header) when there is nothing to filter. */
const filterEnd = (s: XlsxSheet) => (s.noFilter ? 1 : 1 + s.rows.length - (s.footerRows ?? 0));

const DATE_FMT = 'yyyy-mm-dd';
/** Excel's hard limit on the text in one cell. */
const MAX_TEXT = 32_767;

const esc = (s: string) =>
  s
    // Characters XML 1.0 forbids: Excel refuses the whole file if one gets in.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function columnLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** Days since 1899-12-30, Excel's day zero for every date after February 1900. */
export const excelDate = (iso: string): number => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000);

/** Excel allows 31 characters, none of []:*?/\, no leading or trailing apostrophe, no repeats (case-blind). */
function sheetNames(sheets: XlsxSheet[]): string[] {
  const used = new Set<string>();
  return sheets.map((s) => {
    const base = s.name.replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31).replace(/^'+|'+$/g, '').trim() || 'Sheet';
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, 27)} ${i}`;
    used.add(name.toLowerCase());
    return name;
  });
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006';

export function buildXlsx(sheets: XlsxSheet[]): Uint8Array<ArrayBuffer> {
  const names = sheetNames(sheets);
  const formats: string[] = [];
  /** cellXfs 0 = default, 1 = header, 2+ = one per number format. */
  const styleOf = (fmt: string) => {
    let i = formats.indexOf(fmt);
    if (i < 0) i = formats.push(fmt) - 1;
    return i + 2;
  };

  const text = (ref: string, v: string, style = 0) =>
    `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${esc(v.slice(0, MAX_TEXT))}</t></is></c>`;
  const cell = (c: XlsxCell | undefined, ref: string): string => {
    if (!c) return '';
    if (c.t === 's') return c.v === '' ? '' : text(ref, c.v);
    const v = c.t === 'd' ? excelDate(c.v) : c.v;
    if (!Number.isFinite(v)) return '';
    return `<c r="${ref}" s="${styleOf(c.t === 'd' ? DATE_FMT : c.fmt)}"><v>${v}</v></c>`;
  };

  const sheetXml = sheets.map((s) => {
    const widths = s.header.map((h, i) => {
      const longest = s.rows.reduce((m, r) => {
        const c = r[i];
        return Math.max(m, !c ? 0 : c.t === 'n' ? 13 : c.v.length);
      }, h.length + 3);
      return Math.min(60, Math.max(9, longest + 1));
    });
    const last = columnLetter(Math.max(0, s.header.length - 1));
    const rows = [
      `<row r="1">${s.header.map((h, i) => text(`${columnLetter(i)}1`, h, 1)).join('')}</row>`,
      ...s.rows.map((r, ri) => `<row r="${ri + 2}">${s.header.map((_, ci) => cell(r[ci], `${columnLetter(ci)}${ri + 2}`)).join('')}</row>`),
    ];
    return (
      `${XML}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
      `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` +
      `<sheetData>${rows.join('')}</sheetData>${filterEnd(s) > 1 ? `<autoFilter ref="A1:${last}${filterEnd(s)}"/>` : ''}</worksheet>`
    );
  });

  // Written after the sheets: they decide which number formats exist.
  const styles =
    `${XML}<styleSheet xmlns="${MAIN}">` +
    (formats.length ? `<numFmts count="${formats.length}">${formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${esc(f)}"/>`).join('')}</numFmts>` : '') +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1B2A4A"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${formats.length + 2}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` +
    formats.map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join('') +
    '</cellXfs></styleSheet>';

  const filterNames = sheets
    .map((s, i) => {
      const end = filterEnd(s);
      if (end <= 1) return '';
      const range = `$A$1:$${columnLetter(Math.max(0, s.header.length - 1))}$${end}`;
      return `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${esc(`'${names[i]!.replace(/'/g, "''")}'!${range}`)}</definedName>`;
    })
    .join('');

  return zip([
    [
      '[Content_Types].xml',
      `${XML}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
        '</Types>',
    ],
    ['_rels/.rels', `${XML}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      'xl/workbook.xml',
      `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>` +
        `${filterNames ? `<definedNames>${filterNames}</definedNames>` : ''}</workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${XML}<Relationships xmlns="${PKG}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}` +
        `<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
    ],
    ['xl/styles.xml', styles],
    ...sheetXml.map((x, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, x]),
  ]);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** An uncompressed ZIP. Every part name is ASCII and far below 4 GB, so no ZIP64 or UTF-8 flags. */
function zip(files: [name: string, content: string][]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(content);
    // version 2.0, no flags, stored, 1980-01-01 00:00, crc, both sizes, name length, no extra field
    const shared = new DataView(new ArrayBuffer(26));
    shared.setUint16(0, 20, true);
    shared.setUint16(8, 0x21, true);
    shared.setUint32(10, crc32(data), true);
    shared.setUint32(14, data.length, true);
    shared.setUint32(18, data.length, true);
    shared.setUint16(22, nameBytes.length, true);
    const sharedBytes = new Uint8Array(shared.buffer);
    const tail = new DataView(new ArrayBuffer(14)); // comment, disk, attributes, then the offset
    tail.setUint32(10, offset, true);
    parts.push(Uint8Array.of(0x50, 0x4b, 3, 4), sharedBytes, nameBytes, data);
    central.push(Uint8Array.of(0x50, 0x4b, 1, 2, 20, 0), sharedBytes, new Uint8Array(tail.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  for (const p of [...parts, ...central, new Uint8Array(end.buffer)]) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
