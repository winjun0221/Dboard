import { Save, TriangleAlert } from 'lucide-react'
import type { DriverKind } from '../../../shared/types'
import { Dialog } from '../components/Dialog'
import { SqlEditor } from '../components/SqlEditor'
import { api } from '../api'
import { t } from '../i18n'

/** Show the SQL to run before saving (values are inlined as text for readability; the real call sends placeholders plus values) */
export function PreviewDialog({ driver, sql, summary, warn, onClose, onSubmit }: {
  driver: DriverKind
  sql: string
  summary: string
  warn?: string
  onClose: () => void
  onSubmit: () => Promise<void>
}) {
  return (
    <Dialog title={t('저장 전 미리 보기')} icon={Save} width={760} submitLabel={t('저장 (한 트랜잭션)')} onClose={onClose} onSubmit={onSubmit}
      footer={<button type="button" className="btn" onClick={() => void api.copyText(sql)}>{t('SQL 복사')}</button>}>
      <p className="preview-summary"><b>{summary}</b><span className="muted small">{t('하나라도 실패하면 전부 되돌려요.')}</span></p>
      {warn && <div className="banner warn inline"><TriangleAlert />{warn}</div>}
      <div className="preview-sql">
        <SqlEditor initial={sql} driver={driver} fontSize={12.5} readOnly />
      </div>
    </Dialog>
  )
}
