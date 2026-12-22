// Settings tab: the user's own code templates
import { Plus, Trash2 } from 'lucide-react'
import { MAX_TEMPLATES, TEMPLATE_NAME, type CodeTemplate } from '../../../shared/types'
import { templatesFor } from '../components/sqlComplete'
import { t } from '../i18n'

/** First problem in the list, or null */
export function templateProblem(list: CodeTemplate[]): string | null {
  const seen = new Set<string>()
  for (const x of list) {
    const name = x.name.trim()
    if (!name && !x.sql.trim()) continue
    if (!TEMPLATE_NAME.test(name)) return t('템플릿 이름은 글자로 시작하고 글자·숫자·_만 쓸 수 있어요: {name}', { name: name || t('(이름 없음)') })
    if (!x.sql.trim()) return t('템플릿 내용이 비어 있어요: {name}', { name })
    if (seen.has(name.toLowerCase())) return t('이름이 같은 템플릿이 있어요: {name}', { name })
    seen.add(name.toLowerCase())
  }
  return null
}

export const cleanTemplates = (list: CodeTemplate[]) => list.map((x) => ({ name: x.name.trim(), sql: x.sql })).filter((x) => x.name && x.sql.trim())

export function TemplatesSection({ list, onChange }: { list: CodeTemplate[]; onChange: (list: CodeTemplate[]) => void }) {
  const set = (i: number, patch: Partial<CodeTemplate>) => onChange(list.map((x, k) => (k === i ? { ...x, ...patch } : x)))
  return (
    <div className="tpl-section">
      <p className="muted small">{t('편집기에서 이름을 치고 고르면 내용이 들어가요. 채울 자리는 {slot}처럼 쓰고, Tab으로 다음 자리로 가요.', { slot: '${' + t('표') + '}' })}</p>
      {list.map((x, i) => (
        <div key={i} className="tpl-row">
          <input value={x.name} onChange={(e) => set(i, { name: e.target.value })} placeholder={t('이름')} aria-label={t('템플릿 이름')} spellCheck={false} autoFocus={!x.name && !x.sql} />
          <textarea className="mono" value={x.sql} onChange={(e) => set(i, { sql: e.target.value })} rows={Math.min(8, Math.max(2, x.sql.split('\n').length))} placeholder={'SELECT * FROM ${table} WHERE ${condition}'} aria-label={t('템플릿 내용')} spellCheck={false} />
          <button type="button" className="icon-btn small" title={t('템플릿 지우기')} onClick={() => onChange(list.filter((_, k) => k !== i))}><Trash2 /></button>
        </div>
      ))}
      <button type="button" className="btn small" disabled={list.length >= MAX_TEMPLATES} onClick={() => onChange([...list, { name: '', sql: '' }])}><Plus />{t('템플릿 추가')}</button>
      <p className="muted small">{t('기본 템플릿: {names} — 같은 이름으로 만들면 내 것이 대신 쓰여요.', { names: templatesFor('sqlite').map(([name]) => name).join(' · ') })}</p>
    </div>
  )
}
