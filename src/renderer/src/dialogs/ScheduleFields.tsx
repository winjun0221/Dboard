// Schedule form: used by the schedule dialog and the SQL task dialog
import { useQuery } from '@tanstack/react-query'
import { TriangleAlert } from 'lucide-react'
import { nextRun, type TaskSchedule } from '../../../shared/schedule'
import { Check, Field } from '../components/Dialog'
import { api } from '../api'
import { t, tk } from '../i18n'

const DAYS = [tk('일'), tk('월'), tk('화'), tk('수'), tk('목'), tk('금'), tk('토')]

/** A weekly schedule without a day never runs */
export const scheduleOk = (s: TaskSchedule) => s.kind !== 'weekly' || s.days.length > 0

export function ScheduleFields({ value: s, onChange }: { value: TaskSchedule; onChange: (s: TaskSchedule) => void }) {
  const set = (p: Partial<TaskSchedule>) => onChange({ ...s, ...p })
  const next = nextRun(s, new Date())
  const lock = useQuery({ queryKey: ['lock-state'], queryFn: () => api.lockState() })
  return (
    <>
      <Field label={t('언제')}>
        <select value={s.kind} onChange={(e) => set({ kind: e.target.value as TaskSchedule['kind'] })} aria-label={t('예약 종류')}>
          <option value="off">{t('예약 안 함 (직접 실행만)')}</option>
          <option value="daily">{t('매일')}</option>
          <option value="weekly">{t('매주')}</option>
          <option value="interval">{t('몇 분마다')}</option>
        </select>
      </Field>
      {(s.kind === 'daily' || s.kind === 'weekly') && (
        <Field label={t('시각')}>
          <input type="time" value={s.time} onChange={(e) => set({ time: e.target.value })} aria-label={t('시각')} />
        </Field>
      )}
      {s.kind === 'weekly' && (
        <Field label={t('요일')}>
          <div className="sched-days">
            {DAYS.map((d, i) => (
              <Check key={i} checked={s.days.includes(i)} onChange={(v) => set({ days: v ? [...s.days, i] : s.days.filter((x) => x !== i) })}>{t(d)}</Check>
            ))}
          </div>
        </Field>
      )}
      {s.kind === 'interval' && (
        <Field label={t('간격 (분)')} hint={t('5분 ~ 1440분(하루)')}>
          <input type="number" min={5} max={1440} value={s.minutes} onChange={(e) => set({ minutes: Math.max(5, Math.min(1440, Number(e.target.value) || 60)) })} style={{ width: 120 }} />
        </Field>
      )}
      {s.kind !== 'off' && (
        <Check checked={s.background === true} onChange={(v) => set({ background: v })}>{t('DBoard가 꺼져 있어도 실행하기')}</Check>
      )}
      {s.kind !== 'off' && s.background && (lock.data?.enabled
        ? <div className="banner warn inline"><TriangleAlert />{t('마스터 비밀번호를 켜 두면 저장된 비밀번호를 읽을 수 없어서 DBoard가 켜져 있을 때만 실행해요')}</div>
        : <p className="muted small">{t('Windows 작업 스케줄러에 등록해요. PC가 켜져 있고 Windows에 로그인한 상태여야 해요.')}</p>)}
      {s.kind !== 'off' && <Check checked={s.catchUp} onChange={(v) => set({ catchUp: v })}>{s.background ? t('PC가 꺼져 있어서 놓친 실행은 나중에 한 번 하기') : t('앱이 꺼져 있던 동안 놓친 실행은 켤 때 한 번 하기')}</Check>}
      {s.kind !== 'off' && next && <p className="muted small">{t('다음 실행: {when}', { when: next.toLocaleString() })}</p>}
    </>
  )
}
