import { useEffect, useRef, useState, type ReactNode } from 'react'
import { LoaderCircle, X, type LucideIcon } from 'lucide-react'
import { t } from '../i18n'

export function Dialog({ title, icon: Icon, onClose, onSubmit, submitLabel = t('확인'), cancelLabel = t('취소'), danger, disabled, width = 520, footer, children, className }: {
  title: ReactNode
  icon?: LucideIcon
  onClose: () => void
  onSubmit?: () => unknown
  submitLabel?: string
  cancelLabel?: string
  danger?: boolean
  disabled?: boolean
  width?: number
  footer?: ReactNode
  children: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLFormElement>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Already used inside, e.g. to close the editor's completion list
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const all = document.querySelectorAll('.dialog')
      if (all[all.length - 1] === ref.current && !busy) onClose()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose, busy])

  useEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[data-autofocus], input:not([type=checkbox]):not([type=radio]), textarea, select')
    el?.focus()
  }, [])

  const submit = async () => {
    if (!onSubmit || disabled || busy) return
    setBusy(true)
    try {
      await onSubmit()
    } finally {
      if (ref.current) setBusy(false)
    }
  }

  return (
    <div className="dialog-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <form
        ref={ref}
        className={`dialog ${className ?? ''}`}
        style={{ width: `min(${width}px, calc(100vw - 40px))` }}
        role="dialog"
        aria-modal="true"
        onSubmit={(e) => { e.preventDefault(); void submit() }}
      >
        <div className="dialog-head">
          {Icon && <span className={`dialog-icon ${danger ? 'danger' : ''}`}><Icon /></span>}
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label={t('닫기')}><X /></button>
        </div>
        <div className="dialog-body">{children}</div>
        <div className="dialog-foot">
          {footer}
          <span className="spacer" />
          {onSubmit ? (
            <>
              <button type="button" className="btn" onClick={onClose} disabled={busy}>{cancelLabel}</button>
              <button type="submit" className={`btn ${danger ? 'danger' : 'primary'}`} disabled={disabled || busy}>
                {busy && <LoaderCircle className="spin" />}{submitLabel}
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={onClose}>{t('닫기')}</button>
          )}
        </div>
      </form>
    </div>
  )
}

export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  )
}

export function Check({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; disabled?: boolean }) {
  return (
    <label className={`check ${disabled ? 'disabled' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  )
}

export function Choice<T extends string>({ value, onChange, options }: {
  value: T
  onChange: (v: T) => void
  options: { value: T; label: string; desc: ReactNode; danger?: boolean }[]
}) {
  return (
    <div className="choices" role="radiogroup">
      {options.map((o) => (
        <label key={o.value} className={`choice ${value === o.value ? 'on' : ''} ${o.danger ? 'danger' : ''}`}>
          <input type="radio" checked={value === o.value} onChange={() => onChange(o.value)} />
          <span>
            <b>{o.label}</b>
            <span className="muted small">{o.desc}</span>
          </span>
        </label>
      ))}
    </div>
  )
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; icon?: LucideIcon }[] }) {
  return (
    <div className="seg" role="tablist">
      {tabs.map((t) => (
        <button key={t.value} type="button" role="tab" aria-selected={value === t.value} className={value === t.value ? 'on' : ''} onClick={() => onChange(t.value)}>
          {t.icon && <t.icon />}{t.label}
        </button>
      ))}
    </div>
  )
}
