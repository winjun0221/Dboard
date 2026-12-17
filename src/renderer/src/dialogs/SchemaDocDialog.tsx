// Schema documentation: tables, views, columns, indexes, relations, comments plus an ER diagram, saved as one HTML file or Markdown (Mermaid)
// Reads columns, indexes and foreign keys table by table (with progress). Dialog, so no useWs: connections via props
import { useState } from 'react'
import { BookText, LoaderCircle } from 'lucide-react'
import { docHtml, docMarkdown, type DocTable } from '../../../shared/schemadoc'
import type { ConnectionInfo } from '../../../shared/types'
import { api, errorText } from '../api'
import { Check, Dialog, Field, Tabs } from '../components/Dialog'
import { autoLayout, boxSize, fkColumns, toSvg, visibleColumns, type Box } from '../views/erGeometry'
import { useUi } from '../ui'
import { t } from '../i18n'

const canvas = document.createElement('canvas').getContext('2d')
const measure = (text: string, bold = false) => {
  if (!canvas) return text.length * 7
  canvas.font = `${bold ? 700 : 400} 12px "Segoe UI", "Malgun Gothic", sans-serif`
  return canvas.measureText(text).width
}

const stamp = () => {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function SchemaDocDialog({ conn, db, schema, onClose }: { conn: ConnectionInfo; db: string; schema: string; onClose: () => void }) {
  const ui = useUi()
  const [format, setFormat] = useState<'html' | 'md'>('html')
  const [er, setEr] = useState(true)
  const [views, setViews] = useState(true)
  const [title, setTitle] = useState(() => [schema || db, t('스키마 문서')].filter(Boolean).join(' '))
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState('')
  const place = [conn.name, db, schema].filter(Boolean).join(' · ')

  const make = async () => {
    setError('')
    setProgress({ done: 0, total: 0 })
    try {
      const objs = (await api.objects(conn.id, db, schema)).filter((o) => o.kind === 'table' || (views && o.kind === 'view'))
      setProgress({ done: 0, total: objs.length })
      const tables: DocTable[] = []
      for (const [i, o] of objs.entries()) {
        const ref = { db, schema, table: o.name }
        const columns = await api.columns(conn.id, ref)
        const isTable = o.kind === 'table'
        tables.push({
          name: o.name,
          kind: o.kind,
          comment: o.comment,
          columns,
          indexes: isTable ? await api.indexes(conn.id, ref).catch(() => []) : [],
          foreignKeys: isTable ? await api.foreignKeys(conn.id, ref).catch(() => []) : [],
          ddl: !isTable ? await api.ddl(conn.id, ref, 'view').catch(() => '') : '',
        })
        setProgress({ done: i + 1, total: objs.length })
      }
      const model = { title: title.trim() || t('스키마 문서'), place, generated: stamp(), tables }
      let text: string
      if (format === 'html') {
        let svg = ''
        if (er) {
          const m = await api.erModel(conn.id, db, schema)
          const fks = fkColumns(m)
          const sizes = new Map(m.tables.map((x) => [x.name, boxSize(x, visibleColumns(x, fks.get(x.name), 'all'), measure)]))
          const pos = autoLayout(m, sizes)
          const boxes = new Map<string, Box>(m.tables.map((x) => [x.name, { ...(pos.get(x.name) ?? { x: 0, y: 0 }), ...sizes.get(x.name)! }]))
          svg = m.tables.length ? toSvg(m, boxes, 'all').replace(/^<\?xml[^>]*>\s*/, '') : ''
        }
        text = docHtml(model, svg)
      } else text = docMarkdown(model, er)
      const file = await api.saveDoc(`${conn.name}_${[db, schema].filter(Boolean).join('_')}_schema`, format, text)
      if (file) {
        ui.notify(t('스키마 문서를 저장했어요: {file}', { file }), 'success')
        onClose()
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setProgress(null)
    }
  }

  return (
    <Dialog title={t('스키마 문서 만들기 — {place}', { place: [db, schema].filter(Boolean).join('.') })} icon={BookText} width={520} submitLabel={t('만들어 저장…')} disabled={!!progress} onClose={() => { if (!progress) onClose() }} onSubmit={make} className="doc-dialog">
      <Field label={t('형식')}>
        <Tabs value={format} onChange={setFormat} tabs={[{ value: 'html', label: t('HTML (한 파일, 인쇄·PDF용)') }, { value: 'md', label: 'Markdown' }]} />
      </Field>
      <Field label={t('제목')}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Check checked={er} onChange={setEr}>{format === 'html' ? t('ER 다이어그램 넣기') : t('ER 다이어그램 넣기 (Mermaid — GitHub 등에서 그림으로 보임)')}</Check>
      <Check checked={views} onChange={setViews}>{t('뷰와 그 정의도 넣기')}</Check>
      <p className="muted small">{t('표마다 열·타입·NULL·기본값·설명, 인덱스, 외래 키(참조하는 표·참조되는 표)를 담아요.')}</p>
      {progress && <p className="with-icon muted"><LoaderCircle className="spin" />{progress.total ? t('표 정보를 읽는 중… {done} / {total}', progress) : t('표 목록을 읽는 중…')}</p>}
      {error && <div className="banner error inline">{error}</div>}
    </Dialog>
  )
}
