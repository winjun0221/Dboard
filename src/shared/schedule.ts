// Task schedule: daily, weekly or every N minutes; computes the next run (local time)
import { t, tk } from './i18n'

export interface TaskSchedule {
  kind: 'off' | 'daily' | 'weekly' | 'interval'
  /** HH:MM (daily, weekly) */
  time: string
  /** 0 = Sunday ... 6 = Saturday (weekly) */
  days: number[]
  /** Minutes (5 to 1440), interval only */
  minutes: number
  /** Run once on startup for runs missed while the app was off */
  catchUp: boolean
  /** Also run while the app is closed (Windows Task Scheduler starts it) */
  background?: boolean
}

export const NO_SCHEDULE: TaskSchedule = { kind: 'off', time: '09:00', days: [1, 2, 3, 4, 5], minutes: 60, catchUp: true }

const hm = (s: string): [number, number] => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim())
  const h = m ? Math.min(23, Number(m[1])) : 9
  const mm = m ? Math.min(59, Number(m[2])) : 0
  return [h, mm]
}

/** Next run after `after` (equal time excluded); null if unscheduled. unit = ms per minute (only tests shorten it) */
export function nextRun(s: TaskSchedule | undefined, after: Date, unit = 60_000): Date | null {
  if (!s || s.kind === 'off') return null
  if (s.kind === 'interval') return new Date(after.getTime() + Math.max(5, Math.min(1440, s.minutes || 60)) * unit)
  const [h, m] = hm(s.time)
  const days = s.kind === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : s.days.filter((d) => d >= 0 && d <= 6)
  if (!days.length) return null
  for (let i = 0; i <= 7; i++) {
    const d = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i, h, m, 0, 0)
    if (d.getTime() > after.getTime() && days.includes(d.getDay())) return d
  }
  return null
}

const LATE = 10 * 60_000
const EARLY = 90_000

/**
 * Started by Windows: is this task due? Windows keeps its own time grid, so an interval counts from the start of the last run with some slack.
 * Without catch-up a daily or weekly run is skipped when Windows starts the app much later (the PC was off)
 */
export function dueInBackground(s: TaskSchedule | undefined, last: { at: number; ms: number } | undefined, savedAt: number, now: number): boolean {
  if (!s?.background || s.kind === 'off') return false
  if (s.kind === 'interval') return now >= Math.max(last ? last.at - last.ms : 0, savedAt) + Math.max(5, Math.min(1440, s.minutes || 60)) * 60_000 - EARLY
  const next = nextRun(s, new Date(Math.max(last?.at ?? 0, savedAt, s.catchUp ? 0 : now - LATE)))
  return !!next && next.getTime() <= now
}

const DAY = [tk('일'), tk('월'), tk('화'), tk('수'), tk('목'), tk('금'), tk('토')]

export function describeSchedule(s: TaskSchedule | undefined): string {
  if (!s || s.kind === 'off') return ''
  if (s.kind === 'interval') return s.minutes % 60 === 0 ? t('{n}시간마다', { n: s.minutes / 60 }) : t('{n}분마다', { n: s.minutes })
  const [h, m] = hm(s.time)
  const time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
  if (s.kind === 'daily') return t('매일 {time}', { time })
  return t('매주 {days} {time}', { days: [...s.days].sort().map((d) => t(DAY[d])).join('·'), time })
}
