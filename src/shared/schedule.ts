// 작업 예약: 매일 몇 시 · 매주 무슨 요일 몇 시 · 몇 분마다. 다음 실행 때를 계산한다 (이 PC 시간 기준)
import { t, tk } from './i18n'

export interface TaskSchedule {
  kind: 'off' | 'daily' | 'weekly' | 'interval'
  /** HH:MM (daily·weekly) */
  time: string
  /** 0 = 일요일 … 6 = 토요일 (weekly) */
  days: number[]
  /** interval: 분 (5 ~ 1440) */
  minutes: number
  /** 앱이 꺼져 있던 동안 놓친 실행을 켤 때 한 번 */
  catchUp: boolean
}

export const NO_SCHEDULE: TaskSchedule = { kind: 'off', time: '09:00', days: [1, 2, 3, 4, 5], minutes: 60, catchUp: true }

const hm = (s: string): [number, number] => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim())
  const h = m ? Math.min(23, Number(m[1])) : 9
  const mm = m ? Math.min(59, Number(m[2])) : 0
  return [h, mm]
}

/** after 다음(같은 때는 빼고)의 실행 때. 예약이 없으면 null. unit = 1분의 ms (시험만 줄인다) */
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

const DAY = [tk('일'), tk('월'), tk('화'), tk('수'), tk('목'), tk('금'), tk('토')]

/** 화면 글: "매일 09:00", "매주 월·수·금 18:30", "30분마다" */
export function describeSchedule(s: TaskSchedule | undefined): string {
  if (!s || s.kind === 'off') return ''
  if (s.kind === 'interval') return s.minutes % 60 === 0 ? t('{n}시간마다', { n: s.minutes / 60 }) : t('{n}분마다', { n: s.minutes })
  const [h, m] = hm(s.time)
  const time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
  if (s.kind === 'daily') return t('매일 {time}', { time })
  return t('매주 {days} {time}', { days: [...s.days].sort().map((d) => t(DAY[d])).join('·'), time })
}
