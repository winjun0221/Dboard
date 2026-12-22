// Result/table export: CSV, Excel (xlsx), JSON, Markdown, HTML, XML, text (TXT), SQL (INSERT); large results are written in chunks
// xlsx is zipped directly with fflate, no big library (strings as inlineStr, first row bold and frozen)
import fs from 'node:fs'
import { Zip, ZipDeflate, strToU8 } from 'fflate'
import { csvLine } from '../shared/csv'
import { literal, quoteIdent } from '../shared/dialect'
import { t } from '../shared/i18n'
import { isBin, type Cell, type CsvWriteOptions } from '../shared/types'

export type RowSource = (onColumns: (names: string[]) => void, onRows: (rows: Cell[][]) => Promise<void>) => Promise<number>

/** Max rows per Excel sheet (including header) */
const XLSX_MAX_ROWS = 1_048_576
const XLSX_MAX_TEXT = 32_767

export const EXTENSIONS: Record<CsvWriteOptions['format'], string> = { csv: 'csv', xlsx: 'xlsx', json: 'json', md: 'md', sql: 'sql', html: 'html', xml: 'xml', txt: 'txt' }

const htmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const HTML_HEAD = (title: string) => `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${htmlText(title)}</title>
<style>
body { font: 13px/1.45 system-ui, "Segoe UI", "Malgun Gothic", sans-serif; margin: 16px; color: #1c2028; }
table { border-collapse: collapse; }
th, td { border: 1px solid #dde0e6; padding: 4px 8px; text-align: left; vertical-align: top; white-space: pre-wrap; }
th { background: #f4f5f7; position: sticky; top: 0; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
td.null { color: #9aa1ad; font-style: italic; }
</style>
</head>
<body>
<table>
`

/** Display width in fixed-width text (Korean/CJK/full-width = 2 columns) */
export function textWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1
  }
  return w
}
/** Text (TXT) table: column widths come from the header and first batch, up to 40 (longer values are written as is and shift only that line) */
const TXT_MAX_WIDTH = 40
const padText = (s: string, w: number, right: boolean) => {
  const gap = ' '.repeat(Math.max(0, w - textWidth(s)))
  return right ? gap + s : s + gap
}

function fileWriter(file: string) {
  const out = fs.createWriteStream(file)
  let failed: Error | null = null
  out.on('error', (e) => {
    failed = e
  })
  const write = (s: string | Uint8Array) => new Promise<void>((resolve, reject) => {
    if (failed) return reject(failed)
    if (out.write(s)) return resolve()
    const done = (e?: Error) => {
      out.off('drain', done)
      out.off('error', done)
      if (e) reject(e)
      else resolve()
    }
    out.on('drain', done)
    out.on('error', done)
  })
  const end = () => new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
  return { write, end, destroy: () => out.destroy() }
}

const binText = (v: Cell) => (v !== null && isBin(v) ? '0x' + v.bin.toUpperCase() : v)

/** Duplicate column names get _2, _3 (JSON keys) */
function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>()
  return names.map((n) => {
    const k = (seen.get(n) ?? 0) + 1
    seen.set(n, k)
    return k === 1 ? n : `${n}_${k}`
  })
}

const XML_BAD = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g
const xmlText = (s: string) => s.replace(XML_BAD, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** Strings safe to write as numbers (no leading zero, up to 15 digits) */
const SAFE_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/

function xlsxCell(v: Cell, style = ''): string {
  if (v === null) return '<c/>'
  if (typeof v === 'number' && Number.isFinite(v)) return `<c${style}><v>${v}</v></c>`
  if (typeof v === 'boolean') return `<c${style} t="b"><v>${v ? 1 : 0}</v></c>`
  const s = String(binText(v))
  if (!style && SAFE_NUMBER.test(s) && s.replace(/[-.]/g, '').length <= 15) return `<c><v>${s}</v></c>`
  return `<c${style} t="inlineStr"><is><t xml:space="preserve">${xmlText(s.length > XLSX_MAX_TEXT ? s.slice(0, XLSX_MAX_TEXT) : s)}</t></is></c>`
}

const NS = 'http://schemas.openxmlformats.org'
const XLSX_STATIC: Record<string, string> = {
  '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
  '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${NS}/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${NS}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${NS}/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`,
}

async function writeXlsx(file: string, o: CsvWriteOptions, run: RowSource): Promise<number> {
  const out = fileWriter(file)
  let pending: Promise<void> = Promise.resolve()
  let zipError: Error | null = null
  const zip = new Zip((err, chunk, final) => {
    if (err) {
      zipError = err
      return
    }
    const w = out.write(chunk)
    w.catch(() => undefined)
    pending = pending.then(() => w)
    if (final) pending = pending.then(() => out.end())
    pending.catch(() => undefined)
  })
  const push = async (entry: ZipDeflate, s: string, final = false) => {
    entry.push(strToU8(s), final)
    if (zipError) throw zipError
    await pending
  }
  try {
    for (const [name, xml] of Object.entries(XLSX_STATIC)) {
      const e = new ZipDeflate(name, { level: 6 })
      zip.add(e)
      await push(e, xml, true)
    }
    const sheet = new ZipDeflate('xl/worksheets/sheet1.xml', { level: 6 })
    zip.add(sheet)
    const freeze = o.header ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : ''
    await push(sheet, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS}/spreadsheetml/2006/main">${freeze}<sheetData>`)
    let lines = 0
    let header = ''
    let written = 0
    const n = await run(
      (names) => {
        if (o.header) {
          header = '<row>' + names.map((x) => xlsxCell(x, ' s="1"')).join('') + '</row>'
          lines = 1
        }
      },
      async (rows) => {
        let xml = header
        header = ''
        for (const r of rows) {
          if (lines >= XLSX_MAX_ROWS) break
          xml += '<row>' + r.map((v) => xlsxCell(v)).join('') + '</row>'
          lines++
          written++
        }
        if (xml) await push(sheet, xml)
      },
    )
    await push(sheet, header + '</sheetData></worksheet>', true)
    zip.end()
    await pending
    if (written < n) throw new Error(t('엑셀은 한 시트에 {n}행까지라 {written}행만 썼어요. 전부 필요하면 CSV로 내보내 주세요.', { n: XLSX_MAX_ROWS - 1, written }))
    return n
  } catch (e) {
    zip.terminate()
    out.destroy()
    throw e
  }
}

/** A JSON array of values that are JSON text already, one per line */
export async function writeJsonLines(file: string, run: (onLines: (lines: string[]) => Promise<void>) => Promise<number>): Promise<number> {
  const out = fileWriter(file)
  try {
    let first = true
    await out.write('[')
    const n = await run(async (lines) => {
      await out.write((first ? '\n' : ',\n') + lines.join(',\n'))
      first = false
    })
    await out.write('\n]\n')
    await out.end()
    return n
  } catch (e) {
    out.destroy()
    throw e
  }
}

/** Format is o.format; returns the number of rows written */
export async function writeExport(file: string, o: CsvWriteOptions, run: RowSource): Promise<number> {
  if (o.format === 'xlsx') return writeXlsx(file, o, run)
  const out = fileWriter(file)
  try {
    let names: string[] = []
    let first = true
    let header: Promise<void> = Promise.resolve()
    const start = (cols: string[]) => {
      names = cols
      if (o.format === 'csv') {
        if (o.bom) header = out.write('﻿')
        if (o.header) header = header.then(() => out.write(csvLine(cols, o.delimiter) + '\r\n'))
      } else if (o.format === 'json') {
        names = uniqueNames(cols)
        header = out.write('[\n')
      } else if (o.format === 'md') {
        const esc = (s: string) => s.replace(/\|/g, '\\|')
        header = out.write(`| ${cols.map(esc).join(' | ')} |\n| ${cols.map(() => '---').join(' | ')} |\n`)
      } else if (o.format === 'html') {
        header = out.write(HTML_HEAD(o.table.trim() || 'DBoard') + (o.header ? `<thead><tr>${cols.map((c) => `<th>${htmlText(c)}</th>`).join('')}</tr></thead>\n` : '') + '<tbody>\n')
      } else if (o.format === 'xml') {
        header = out.write(`<?xml version="1.0" encoding="UTF-8"?>\n<export${o.table.trim() ? ` table="${xmlText(o.table.trim()).replace(/"/g, '&quot;')}"` : ''}>\n`)
      }
      // Awaited with the first rows, which may come after the write has failed
      header.catch(() => undefined)
    }
    let widths: number[] | null = null
    const txtCell = (v: Cell) => (v === null ? o.nullText : String(binText(v))).replace(/\r?\n/g, '↵').replace(/\t/g, ' ')
    const isNum = (v: Cell) => typeof v === 'number' || (typeof v === 'string' && SAFE_NUMBER.test(v))
    const table = o.table.trim() || 'result'
    const target = table.split('.').map((x) => quoteIdent(o.dialect, x)).join('.')
    const n = await run(start, async (rows) => {
      await header
      let text = ''
      if (o.format === 'csv') text = rows.map((r) => csvLine(r, o.delimiter, o.nullText)).join('\r\n') + '\r\n'
      else if (o.format === 'json') {
        text = rows.map((r) => {
          const obj: Record<string, unknown> = {}
          r.forEach((v, i) => {
            obj[names[i]] = binText(v)
          })
          return (first ? '  ' : ',\n  ') + (first = false, JSON.stringify(obj))
        }).join('')
      } else if (o.format === 'md') {
        const cell = (v: Cell) => (v === null ? o.nullText : String(binText(v))).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
        text = rows.map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n') + '\n'
      } else if (o.format === 'html') {
        const td = (v: Cell) => (v === null ? `<td class="null">${htmlText(o.nullText || 'NULL')}</td>` : `<td${typeof v === 'number' ? ' class="num"' : ''}>${htmlText(String(binText(v)))}</td>`)
        text = rows.map((r) => `<tr>${r.map(td).join('')}</tr>`).join('\n') + '\n'
      } else if (o.format === 'xml') {
        const attr = (s: string) => xmlText(s).replace(/"/g, '&quot;')
        text = rows.map((r) => '  <row>\n' + r.map((v, i) => (v === null ? `    <value column="${attr(names[i])}" null="true"/>` : `    <value column="${attr(names[i])}">${xmlText(String(binText(v)))}</value>`)).join('\n') + '\n  </row>').join('\n') + '\n'
      } else if (o.format === 'txt') {
        const cells = rows.map((r) => r.map(txtCell))
        if (!widths) {
          widths = names.map((n, i) => Math.min(TXT_MAX_WIDTH, Math.max(o.header ? textWidth(n) : 1, ...cells.map((r) => textWidth(r[i] ?? '')))))
          if (o.header) text += names.map((n, i) => padText(n, widths![i], false)).join(' | ').trimEnd() + '\n' + widths.map((w) => '-'.repeat(w)).join('-+-') + '\n'
        }
        const right = rows[0]?.map(isNum) ?? []
        text += cells.map((r, k) => r.map((v, i) => padText(v, widths![i], rows[k][i] !== null && (right[i] || isNum(rows[k][i])))).join(' | ').trimEnd()).join('\n') + '\n'
      } else {
        const cols = names.map((x) => quoteIdent(o.dialect, x)).join(', ')
        text = rows.map((r) => `INSERT INTO ${target} (${cols}) VALUES (${r.map((v) => literal(o.dialect, v)).join(', ')});`).join('\n') + '\n'
      }
      await out.write(text)
    })
    await header
    if (o.format === 'json') await out.write(first ? ']\n' : '\n]\n')
    if (o.format === 'html') await out.write('</tbody>\n</table>\n</body>\n</html>\n')
    if (o.format === 'xml') await out.write('</export>\n')
    if (o.format === 'txt' && !widths && o.header) await out.write(names.join(' | ') + '\n')
    await out.end()
    return n
  } catch (e) {
    out.destroy()
    throw e
  }
}
