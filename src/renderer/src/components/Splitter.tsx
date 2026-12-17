// Boundary between panes: drag to resize, double-click to reset. Size is remembered in localStorage (per PC)
import { useCallback, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { t } from '../i18n'

const KEY = (k: string) => 'dboard.pane.' + k

function load(key: string, fallback: number): number {
  try {
    const v = Number(localStorage.getItem(KEY(key)))
    return Number.isFinite(v) && v > 0 ? v : fallback
  } catch {
    return fallback
  }
}

export function usePaneSize(key: string, fallback: number) {
  const [size, setSize] = useState(() => load(key, fallback))
  const set = useCallback((v: number) => {
    setSize(v)
    try {
      localStorage.setItem(KEY(key), String(Math.round(v * 10) / 10))
    } catch {
    }
  }, [key])
  const reset = useCallback(() => {
    setSize(fallback)
    try {
      localStorage.removeItem(KEY(key))
    } catch {
    }
  }, [key, fallback])
  return [size, set, reset] as const
}

export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(Math.max(min, max), v))

/** dir: 'col' = vertical divider dragged left/right, 'row' = horizontal divider dragged up/down. onDrag receives mouse position (clientX, clientY) */
export function Splitter({ dir, onDrag, onReset }: { dir: 'col' | 'row'; onDrag: (x: number, y: number) => void; onReset: () => void }) {
  const start = (e: ReactMouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    const cls = dir === 'col' ? 'resizing-col' : 'resizing-row'
    // Only moves with the left button down (other input does not make the size jump); losing focus ends the drag if the mouse-up was missed outside the window
    const move = (ev: MouseEvent) => {
      if ((ev.buttons & 1) === 1) onDrag(ev.clientX, ev.clientY)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      window.removeEventListener('blur', up)
      document.body.classList.remove(cls)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
    window.addEventListener('blur', up)
    document.body.classList.add(cls)
  }
  return (
    <div
      className={`splitter ${dir}`}
      role="separator"
      aria-orientation={dir === 'col' ? 'vertical' : 'horizontal'}
      title={t('드래그해서 크기 조절 · 더블클릭하면 처음 크기')}
      onMouseDown={start}
      onDoubleClick={onReset}
    />
  )
}
