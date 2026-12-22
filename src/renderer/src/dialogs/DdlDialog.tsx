// Preview of structure-changing statements, then run (table design save, rename, truncate, drop). Dialog, so no useWs: pass what is needed via props
import { ScrollText, TriangleAlert } from 'lucide-react'
import type { DriverKind } from '../../../shared/types'
import { Dialog } from '../components/Dialog'
import { SqlEditor } from '../components/SqlEditor'
import { api } from '../api'
import { t } from '../i18n'

export function DdlDialog({ title, driver, statements, warnings = [], production, danger, submitLabel, onClose, onSubmit }: {
  title: string
  driver: DriverKind
  statements: string[]
  warnings?: string[]
  production?: boolean
  danger?: boolean
  submitLabel?: string
  onClose: () => void
  onSubmit: () => Promise<void>
}) {
  // SQL Server statements are shown separated by GO so pasting into the editor works as-is (each statement has its own DECLARE scope)
  const nosql = driver === 'redis' || driver === 'mongodb'
  const sql = nosql ? statements.join('\n') : statements.join(driver === 'mssql' ? '\nGO\n' : ';\n') + (driver === 'mssql' ? '' : ';')
  return (
    <Dialog title={title} icon={ScrollText} width={760} danger={danger} submitLabel={submitLabel ?? t('실행')} onClose={onClose} onSubmit={onSubmit}
      footer={<button type="button" className="btn" onClick={() => void api.copyText(sql)}>{nosql ? t('복사') : t('SQL 복사')}</button>}>
      <p className="preview-summary"><b>{t('실행할 문장 {n}개', { n: statements.length })}</b>{!nosql && <span className="muted small">{t('오류가 나면 거기서 멈추고 되돌리기를 시도해요.')}</span>}</p>
      {production && <div className="banner error inline"><TriangleAlert />{t('운영 DB예요. 실행하기 전에 한 번 더 확인해 주세요.')}</div>}
      {warnings.map((w) => <div key={w} className="banner warn inline"><TriangleAlert />{w}</div>)}
      <div className="preview-sql">
        <SqlEditor initial={sql} driver={driver} fontSize={12.5} readOnly />
      </div>
    </Dialog>
  )
}
