// Shared UI primitives: toasts, stacked dialogs, confirm, context menu
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Check, TriangleAlert } from 'lucide-react'
import Toasts, { type Toast } from './components/Toasts'
import { Dialog } from './components/Dialog'
import { t } from './i18n'

export type MenuItem =
  | { label: string; icon?: LucideIcon; onClick: () => void; danger?: boolean; disabled?: boolean; hint?: string; checked?: boolean }
  | { section: string }
  | 'sep'
  | null
  | false
  | undefined
  | ''

export interface Ui {
  notify(text: string, kind?: Toast['kind']): void
  /** Open a dialog; calling the close passed to render closes it */
  open(render: (close: () => void) => ReactNode): void
  confirm(o: { title: string; message: ReactNode; confirm?: string; danger?: boolean }): Promise<boolean>
  /** Menu at the mouse position or given coordinates; onClose fires only when closed, not when replaced by another menu */
  menu(at: MouseEvent | { x: number; y: number }, items: MenuItem[], o?: { onClose?: () => void; className?: string }): void
}

const UiContext = createContext<Ui | null>(null)

export function useUi(): Ui {
  const ui = useContext(UiContext)
  if (!ui) throw new Error(t('UiProvider 밖'))
  return ui
}

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dialogs, setDialogs] = useState<{ id: number; node: ReactNode }[]>([])
  type MenuState = { x: number; y: number; items: MenuItem[]; onClose?: () => void; className?: string }
  const [menu, setMenu] = useState<MenuState | null>(null)
  const menuRef = useRef<MenuState | null>(null)
  const seq = useRef(0)

  const notify = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = ++seq.current
    // Replace an identical toast instead of stacking (e.g. several tabs failing for the same reason)
    setToasts((t) => [...t.filter((x) => !(x.text === text && x.kind === kind)).slice(-4), { id, text, kind }])
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' || kind === 'warn' ? 10000 : 4500)
  }, [])

  const open = useCallback((render: (close: () => void) => ReactNode) => {
    const id = ++seq.current
    const close = () => setDialogs((d) => d.filter((x) => x.id !== id))
    const m = menuRef.current
    menuRef.current = null
    setMenu(null)
    m?.onClose?.()
    // They would cover the buttons of a tall dialog
    setToasts((t) => t.filter((x) => x.kind === 'error' || x.kind === 'warn'))
    setDialogs((d) => [...d, { id, node: render(close) }])
  }, [])

  const confirm = useCallback<Ui['confirm']>((o) => new Promise((resolve) => {
    open((close) => (
      <Dialog
        title={o.title}
        icon={o.danger ? TriangleAlert : undefined}
        danger={o.danger}
        width={440}
        submitLabel={o.confirm ?? t('확인')}
        onSubmit={() => { resolve(true); close() }}
        onClose={() => { resolve(false); close() }}
      >
        <div className="confirm-text">{o.message}</div>
      </Dialog>
    ))
  }), [open])

  const showMenu = useCallback((at: MouseEvent | { x: number; y: number }, items: MenuItem[], o?: { onClose?: () => void; className?: string }) => {
    let x: number
    let y: number
    if ('preventDefault' in at) {
      at.preventDefault()
      at.stopPropagation()
      x = at.clientX
      y = at.clientY
    } else {
      ;({ x, y } = at)
    }
    if (!items.some((i) => i && i !== 'sep' && !('section' in i))) return
    menuRef.current = { x, y, items, ...o }
    setMenu(menuRef.current)
  }, [])
  const closeMenu = useCallback(() => {
    const m = menuRef.current
    menuRef.current = null
    setMenu(null)
    m?.onClose?.()
  }, [])

  const ui = useMemo<Ui>(() => ({ notify, open, confirm, menu: showMenu }), [notify, open, confirm, showMenu])

  return (
    <UiContext.Provider value={ui}>
      {children}
      {dialogs.map((d) => <div key={d.id}>{d.node}</div>)}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} className={menu.className} onClose={closeMenu} />}
      <Toasts toasts={toasts} onClose={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
    </UiContext.Provider>
  )
}

function ContextMenu({ x, y, items, className, onClose }: { x: number; y: number; items: MenuItem[]; className?: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    })
  }, [x, y])

  useEffect(() => {
    const down = (e: globalThis.MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', down, true)
    document.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', down, true)
      document.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  const list = items.filter((i): i is Exclude<MenuItem, null | false | undefined | ''> => !!i)
  const clean = list.filter((it, i) => it !== 'sep' || (i > 0 && i < list.length - 1 && list[i + 1] !== 'sep' && list[i - 1] !== 'sep'))

  return (
    <div className={`ctx-menu ${className ?? ''}`} ref={ref} style={pos} role="menu" onContextMenu={(e) => e.preventDefault()}>
      {clean.map((it, i) => {
        if (it === 'sep') return <div key={i} className="menu-sep" />
        if ('section' in it) return <div key={i} className="menu-label">{it.section}</div>
        const Icon = it.checked ? Check : it.icon
        return (
          <button
            key={i}
            className={`menu-item ${it.danger ? 'danger' : ''}`}
            role="menuitem"
            disabled={it.disabled}
            onClick={() => { onClose(); it.onClick() }}
          >
            {Icon ? <Icon /> : <span className="menu-icon-gap" />}
            <span className="menu-label-text">{it.label}</span>
            {it.hint && <span className="menu-hint">{it.hint}</span>}
          </button>
        )
      })}
    </div>
  )
}
