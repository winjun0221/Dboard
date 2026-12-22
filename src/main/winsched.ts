// Windows Task Scheduler: one entry per user starts DBoard with --scheduled at the times of the tasks that should run while the app is closed.
// The started app decides which tasks are due (shared/schedule.ts dueInBackground)
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SavedTask } from '../shared/types'
import { t } from '../shared/i18n'

export const SCHEDULED_ARG = '--scheduled'
/** Limit of one Windows task */
const MAX_TRIGGERS = 48

/** The uninstaller deletes the same name (build/installer.nsh) */
export const entryName = (user = os.userInfo().username) => `DBoard scheduled tasks (${user})`

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const p2 = (n: number) => String(n).padStart(2, '0')
const local = (d: Date, time = `${p2(d.getHours())}:${p2(d.getMinutes())}`) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${time}:00`
const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function trigger(task: SavedTask): string {
  const s = task.schedule!
  // savedAt stays the same until the schedule changes, so the entry does too
  const from = new Date(task.savedAt ?? 0)
  if (s.kind === 'interval') {
    const n = Math.max(5, Math.min(1440, s.minutes || 60))
    return `<TimeTrigger><Repetition><Interval>PT${n}M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>${local(from)}</StartBoundary><Enabled>true</Enabled></TimeTrigger>`
  }
  const [h, m] = s.time.split(':').map(Number)
  const at = local(from, `${p2(Math.min(23, h))}:${p2(Math.min(59, m))}`)
  const by = s.kind === 'daily'
    ? '<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>'
    : `<ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek>${[...new Set(s.days)].sort().map((x) => `<${DAY[x]} />`).join('')}</DaysOfWeek></ScheduleByWeek>`
  return `<CalendarTrigger><StartBoundary>${at}</StartBoundary><Enabled>true</Enabled>${by}</CalendarTrigger>`
}

export const inBackground = (x: SavedTask) => !!x.schedule?.background && x.schedule.kind !== 'off' && (x.schedule.kind !== 'weekly' || x.schedule.days.length > 0)

export interface Command {
  file: string
  args: string
}

/** null when no task runs in the background */
export function entryXml(tasks: SavedTask[], cmd: Command, user: string): string | null {
  const list = tasks.filter(inBackground)
  if (!list.length) return null
  const triggers = [...new Set(list.map(trigger))]
  if (triggers.length > MAX_TRIGGERS) throw new Error(t('꺼져 있어도 실행하는 예약은 {n}개까지 둘 수 있어요', { n: MAX_TRIGGERS }))
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(t('DBoard가 꺼져 있을 때 예약 작업을 실행해요. DBoard의 "작업" 탭에서 바꿀 수 있어요.'))}</Description></RegistrationInfo>
  <Triggers>${triggers.join('')}</Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>${list.some((x) => x.schedule!.catchUp)}</StartWhenAvailable>
    <ExecutionTimeLimit>P1D</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xml(cmd.file)}</Command><Arguments>${xml(cmd.args)}</Arguments></Exec></Actions>
</Task>
`
}

/** Runs schtasks.exe; rejects with its message */
export type Schtasks = (args: string[]) => Promise<void>

/** schtasks writes in the console's code page, which is not UTF-8 on Korean Windows */
function consoleText(b: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b)
  } catch {
    return new TextDecoder('euc-kr').decode(b)
  }
}

export const schtasks: Schtasks = (args) => new Promise((ok, fail) => {
  execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'schtasks.exe'), args, { windowsHide: true, timeout: 20_000, encoding: 'buffer' }, (e, out, err) => {
    if (e) fail(new Error((consoleText(err).trim() || consoleText(out).trim() || e.message).replace(/\s+/g, ' ')))
    else ok()
  })
})

export class WinSchedule {
  private queue: Promise<void> = Promise.resolve()

  constructor(private o: { stateFile: string; command: Command; user: string; name: string; run: Schtasks }) {}

  /** Makes Windows match the tasks. `verify` also puts back an entry deleted outside the app */
  sync(tasks: SavedTask[], verify = false): Promise<void> {
    const next = this.queue.then(() => this.apply(tasks, verify))
    this.queue = next.catch(() => undefined)
    return next
  }

  private async apply(tasks: SavedTask[], verify: boolean): Promise<void> {
    const { stateFile, name, run } = this.o
    const want = entryXml(tasks, this.o.command, this.o.user)
    let had = ''
    try {
      had = fs.readFileSync(stateFile, 'utf8').trim()
    } catch {
      // Never registered
    }
    if (!want) {
      if (!had) return
      const gone = await run(['/Delete', '/TN', name, '/F']).then(() => true, () => run(['/Query', '/TN', name]).then(() => false, () => true))
      if (!gone) throw new Error(t('Windows 작업 스케줄러에서 "{name}"을(를) 지우지 못했어요', { name }))
      fs.rmSync(stateFile, { force: true })
      return
    }
    const id = crypto.createHash('sha256').update(name + '\n' + want).digest('hex')
    if (had === id && (!verify || (await run(['/Query', '/TN', name]).then(() => true, () => false)))) return
    const file = stateFile + '.xml'
    try {
      fs.writeFileSync(file, '\ufeff' + want, 'utf16le')
      await run(['/Create', '/TN', name, '/XML', file, '/F'])
      fs.writeFileSync(stateFile, id)
    } finally {
      fs.rmSync(file, { force: true })
    }
  }
}
