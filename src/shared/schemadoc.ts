// 스키마 문서: 표·뷰·열·인덱스·외래 키(참조하는 표·참조되는 표)·설명을 HTML 한 파일(ER 그림 넣음) 또는 Markdown(Mermaid ER 그림)으로.
// 화면이 정보를 모아 넘기고, 여기서는 글만 만든다 (시험이 그대로 부른다)
import { t } from './i18n'
import type { ColumnInfo, ForeignKeyInfo, IndexInfo, ObjectKind } from './types'

export interface DocTable {
  name: string
  kind: ObjectKind
  comment: string
  columns: ColumnInfo[]
  indexes: IndexInfo[]
  /** 이 표에서 나가는 외래 키 */
  foreignKeys: ForeignKeyInfo[]
  /** 뷰의 정의 (CREATE VIEW …) */
  ddl: string
}

export interface DocModel {
  title: string
  /** 접속 · DB · 스키마 등 */
  place: string
  generated: string
  tables: DocTable[]
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const anchor = (name: string) => 'obj-' + encodeURIComponent(name).replace(/%/g, '_')

/** 들어오는 외래 키 (이 표를 참조하는 표들) */
function incoming(m: DocModel, name: string): { from: string; fk: ForeignKeyInfo }[] {
  return m.tables.flatMap((x) => x.foreignKeys.filter((f) => f.ref.table === name).map((fk) => ({ from: x.name, fk })))
}

export function docHtml(m: DocModel, erSvg = ''): string {
  const tables = m.tables.filter((x) => x.kind === 'table')
  const views = m.tables.filter((x) => x.kind === 'view')
  const toc = (list: DocTable[]) => list.map((x) => `<li><a href="#${anchor(x.name)}">${esc(x.name)}</a>${x.comment ? ` <span class="muted">— ${esc(x.comment)}</span>` : ''}</li>`).join('')
  const section = (x: DocTable) => {
    const fkOf = (col: string) => x.foreignKeys.find((f) => f.columns.includes(col))
    const cols = x.columns.map((c) => {
      const fk = fkOf(c.name)
      const ref = fk ? ` → <a href="#${anchor(fk.ref.table)}">${esc(fk.ref.table)}</a>.${esc(fk.refColumns[fk.columns.indexOf(c.name)] ?? '')}` : ''
      return `<tr><td class="mono">${c.pk ? '🔑 ' : ''}${esc(c.name)}</td><td class="mono">${esc(c.type)}</td><td>${c.nullable ? '' : 'NOT NULL'}</td><td class="mono">${esc(c.default ?? '')}${c.autoIncrement ? ' <span class="tag">auto</span>' : ''}${c.generated ? ' <span class="tag">generated</span>' : ''}</td><td>${esc(c.comment)}${ref}</td></tr>`
    }).join('')
    const idx = x.indexes.length ? `<h4>${esc(t('인덱스'))}</h4><table><thead><tr><th>${esc(t('이름'))}</th><th>${esc(t('열|column'))}</th><th></th></tr></thead><tbody>${x.indexes.map((i) => `<tr><td class="mono">${esc(i.name)}</td><td class="mono">${esc(i.columns.join(', '))}</td><td>${i.primary ? 'PRIMARY KEY' : i.unique ? 'UNIQUE' : ''}</td></tr>`).join('')}</tbody></table>` : ''
    const inc = incoming(m, x.name)
    const refs = x.foreignKeys.length || inc.length
      ? `<h4>${esc(t('관계'))}</h4><ul>${x.foreignKeys.map((f) => `<li>${esc(f.columns.join(', '))} → <a href="#${anchor(f.ref.table)}">${esc(f.ref.table)}</a> (${esc(f.refColumns.join(', '))})</li>`).join('')}${inc.map((r) => `<li><a href="#${anchor(r.from)}">${esc(r.from)}</a> (${esc(r.fk.columns.join(', '))}) → ${esc(r.fk.refColumns.join(', '))}</li>`).join('')}</ul>`
      : ''
    const ddl = x.kind === 'view' && x.ddl ? `<h4>${esc(t('정의'))}</h4><pre class="mono">${esc(x.ddl)}</pre>` : ''
    return `<section id="${anchor(x.name)}"><h3>${x.kind === 'view' ? '👁 ' : ''}${esc(x.name)}</h3>${x.comment ? `<p>${esc(x.comment)}</p>` : ''}
<table><thead><tr><th>${esc(t('열|column'))}</th><th>${esc(t('타입'))}</th><th>NULL</th><th>${esc(t('기본값'))}</th><th>${esc(t('설명'))}</th></tr></thead><tbody>${cols}</tbody></table>${idx}${refs}${ddl}</section>`
  }
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${esc(m.title)}</title>
<style>
body { font: 14px/1.55 system-ui, "Segoe UI", "Malgun Gothic", sans-serif; color: #1c2028; margin: 0; background: #fff; }
main { max-width: 1100px; margin: 0 auto; padding: 32px 24px 80px; }
h1 { margin: 0 0 4px; font-size: 26px; } h2 { margin-top: 40px; border-bottom: 2px solid #dde0e6; padding-bottom: 6px; } h3 { margin: 36px 0 8px; font-size: 18px; } h4 { margin: 16px 0 6px; font-size: 13px; color: #3d4451; }
.muted { color: #7f8796; } .mono { font-family: Consolas, "D2Coding", monospace; font-size: 12.5px; }
table { border-collapse: collapse; width: 100%; margin: 6px 0; } th, td { border: 1px solid #dde0e6; padding: 5px 8px; text-align: left; vertical-align: top; } th { background: #f4f5f7; font-size: 12.5px; }
.tag { font-size: 11px; padding: 0 5px; border: 1px solid #c8cdd5; border-radius: 3px; color: #3d4451; }
pre { background: #f6f7f9; border: 1px solid #dde0e6; border-radius: 6px; padding: 10px 12px; overflow: auto; white-space: pre-wrap; }
.er { overflow: auto; border: 1px solid #dde0e6; border-radius: 8px; padding: 8px; background: #fafbfc; } .er svg { max-width: 100%; height: auto; }
a { color: #2f6bff; text-decoration: none; } a:hover { text-decoration: underline; }
@media print { .er { overflow: visible; } section { break-inside: avoid; } }
</style>
</head>
<body><main>
<h1>${esc(m.title)}</h1>
<p class="muted">${esc(m.place)} · ${esc(t('만든 때'))} ${esc(m.generated)} · ${esc(t('표 {t}개 · 뷰 {v}개', { t: tables.length, v: views.length }))}</p>
<h2>${esc(t('목차'))}</h2>
${tables.length ? `<h4>${esc(t('표'))}</h4><ul>${toc(tables)}</ul>` : ''}${views.length ? `<h4>${esc(t('뷰'))}</h4><ul>${toc(views)}</ul>` : ''}
${erSvg ? `<h2>${esc(t('ER 다이어그램'))}</h2><div class="er">${erSvg}</div>` : ''}
${tables.length ? `<h2>${esc(t('표'))}</h2>${tables.map(section).join('\n')}` : ''}
${views.length ? `<h2>${esc(t('뷰'))}</h2>${views.map(section).join('\n')}` : ''}
</main></body></html>
`
}

/** Mermaid 이름: 글자·숫자·_만 */
const mid = (s: string) => s.replace(/[^\p{L}\p{N}_]/gu, '_') || '_'
const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

export function docMarkdown(m: DocModel, mermaid = true): string {
  const tables = m.tables.filter((x) => x.kind === 'table')
  const views = m.tables.filter((x) => x.kind === 'view')
  const out: string[] = [`# ${m.title}`, '', `${m.place} · ${t('만든 때')} ${m.generated} · ${t('표 {t}개 · 뷰 {v}개', { t: tables.length, v: views.length })}`, '']
  if (mermaid && tables.length) {
    out.push(`## ${t('ER 다이어그램')}`, '', '```mermaid', 'erDiagram')
    for (const x of tables) {
      const fkCols = new Set(x.foreignKeys.flatMap((f) => f.columns))
      out.push(`  ${mid(x.name)} {`)
      for (const c of x.columns) out.push(`    ${mid(c.type.replace(/\(.*$/, '')).toLowerCase() || 'value'} ${mid(c.name)}${c.pk ? ' PK' : fkCols.has(c.name) ? ' FK' : ''}`)
      out.push('  }')
    }
    for (const x of tables) {
      for (const f of x.foreignKeys) {
        if (!tables.some((y) => y.name === f.ref.table)) continue
        out.push(`  ${mid(f.ref.table)} ||--o{ ${mid(x.name)} : "${f.columns.join(', ').replace(/"/g, "'")}"`)
      }
    }
    out.push('```', '')
  }
  const section = (x: DocTable) => {
    out.push(`### ${x.kind === 'view' ? '👁 ' : ''}${x.name}`, '')
    if (x.comment) out.push(x.comment, '')
    out.push(`| ${t('열|column')} | ${t('타입')} | NULL | ${t('기본값')} | ${t('설명')} |`, '| --- | --- | --- | --- | --- |')
    for (const c of x.columns) {
      const fk = x.foreignKeys.find((f) => f.columns.includes(c.name))
      const ref = fk ? ` → ${fk.ref.table}.${fk.refColumns[fk.columns.indexOf(c.name)] ?? ''}` : ''
      out.push(`| ${c.pk ? '🔑 ' : ''}\`${mdCell(c.name)}\` | \`${mdCell(c.type)}\` | ${c.nullable ? '' : 'NOT NULL'} | ${mdCell(c.default ?? '')} | ${mdCell(c.comment + ref)} |`)
    }
    out.push('')
    if (x.indexes.length) {
      out.push(`**${t('인덱스')}**`, '')
      for (const i of x.indexes) out.push(`- \`${i.name}\` (${i.columns.join(', ')})${i.primary ? ' PRIMARY KEY' : i.unique ? ' UNIQUE' : ''}`)
      out.push('')
    }
    const inc = incoming(m, x.name)
    if (x.foreignKeys.length || inc.length) {
      out.push(`**${t('관계')}**`, '')
      for (const f of x.foreignKeys) out.push(`- ${f.columns.join(', ')} → ${f.ref.table} (${f.refColumns.join(', ')})`)
      for (const r of inc) out.push(`- ${r.from} (${r.fk.columns.join(', ')}) → ${r.fk.refColumns.join(', ')}`)
      out.push('')
    }
    if (x.kind === 'view' && x.ddl) out.push('```sql', x.ddl.trim(), '```', '')
  }
  if (tables.length) {
    out.push(`## ${t('표')}`, '')
    tables.forEach(section)
  }
  if (views.length) {
    out.push(`## ${t('뷰')}`, '')
    views.forEach(section)
  }
  return out.join('\n')
}
