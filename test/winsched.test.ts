import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { entryXml, WinSchedule, type Schtasks } from '../src/main/winsched'
import { dueInBackground, NO_SCHEDULE, type TaskSchedule } from '../src/shared/schedule'
import type { SavedTask } from '../src/shared/types'

const at = (h: number, m = 0, s = 0, day = 7) => new Date(2026, 11, day, h, m, s).getTime()
const task = (id: string, s: Partial<TaskSchedule>, savedAt = at(8)): SavedTask => ({ id, name: id, kind: 'dump', savedAt, schedule: { ...NO_SCHEDULE, background: true, ...s } })
const cmd = { file: 'C:\\Program Files\\A&B\\DBoard.exe', args: '--scheduled' }
const user = `${process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : ''}${os.userInfo().username}`

describe('background schedule', () => {
  it('writes one entry with the triggers of all background tasks', () => {
    expect(entryXml([task('a', { kind: 'daily', background: false }), task('b', { kind: 'off' }), task('c', { kind: 'weekly', days: [] })], cmd, user)).toBeNull()
    const x = entryXml([task('a', { kind: 'daily', time: '9:05' }), task('same', { kind: 'daily', time: '09:05' }), task('w', { kind: 'weekly', time: '23:00', days: [5, 1] }), task('i', { kind: 'interval', minutes: 15 }, at(8, 7, 31))], cmd, user)!
    expect(x.match(/<CalendarTrigger>/g)).toHaveLength(2)
    expect(x).toContain('<StartBoundary>2026-12-07T09:05:00</StartBoundary>')
    expect(x).toContain('<DaysOfWeek><Monday /><Friday /></DaysOfWeek>')
    expect(x).toContain('<Interval>PT15M</Interval>')
    expect(x).toContain('<StartBoundary>2026-12-07T08:07:00</StartBoundary>')
    expect(x).toContain('A&amp;B')
    expect(x).toContain('<StartWhenAvailable>true</StartWhenAvailable>')
    expect(entryXml([task('a', { kind: 'daily', catchUp: false })], cmd, user)).toContain('<StartWhenAvailable>false</StartWhenAvailable>')
    expect(() => entryXml(Array.from({ length: 49 }, (_, i) => task('t' + i, { kind: 'daily', time: `10:${String(i).padStart(2, '0')}` })), cmd, user)).toThrow(/48/)
  })

  // TASK_VALIDATE_ONLY: Windows checks the definition without registering anything
  it.skipIf(process.platform !== 'win32')('is accepted by Windows', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-ws-')), 'x.xml')
    const check = (xml: string) => {
      fs.writeFileSync(file, '\ufeff' + xml, 'utf16le')
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$s = New-Object -ComObject Schedule.Service; $s.Connect(); try { [void]$s.GetFolder('\\').RegisterTask('dboard-validate', [IO.File]::ReadAllText('${file}'), 1, $null, $null, 3); 'ok' } catch { 'bad' }`], { encoding: 'utf8' }).trim()
    }
    try {
      const xml = entryXml([task('a', { kind: 'daily' }), task('w', { kind: 'weekly' }), task('i', { kind: 'interval', minutes: 1440 })], cmd, user)!
      expect(check(xml)).toBe('ok')
      expect(check(xml.replace('<DaysInterval>1<', '<DaysInterval>x<'))).toBe('bad')
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true })
    }
  }, 30_000)

  it('decides what is due when Windows starts the app', () => {
    const daily: TaskSchedule = { ...NO_SCHEDULE, kind: 'daily', time: '09:00', background: true }
    const ran = (t: number, ms = 1000) => ({ at: t, ms })
    expect(dueInBackground({ ...daily, background: false }, undefined, at(8), at(9))).toBe(false)
    expect(dueInBackground(daily, undefined, at(8), at(8, 59))).toBe(false)
    expect(dueInBackground(daily, undefined, at(8), at(9))).toBe(true)
    expect(dueInBackground(daily, ran(at(9, 0, 5)), at(8), at(9, 1))).toBe(false)
    // The PC was off at 9
    expect(dueInBackground(daily, ran(at(9, 0, 5)), at(8), at(13, 0, 0, 8))).toBe(true)
    expect(dueInBackground({ ...daily, catchUp: false }, ran(at(9, 0, 5)), at(8), at(13, 0, 0, 8))).toBe(false)
    expect(dueInBackground({ ...daily, catchUp: false }, ran(at(9, 0, 5)), at(8), at(9, 0, 2, 8))).toBe(true)
    // Every 5 minutes on Windows' grid, though a run takes 4 minutes and starts a few seconds late
    const five: TaskSchedule = { ...NO_SCHEDULE, kind: 'interval', minutes: 5, background: true }
    expect(dueInBackground(five, ran(at(10, 4, 3), 240_000), at(8), at(10, 5, 1))).toBe(true)
    expect(dueInBackground(five, ran(at(10, 3)), at(8), at(10, 5))).toBe(false)
  })

  describe('keeps Windows in step', () => {
    let dir = ''
    let calls: string[][] = []
    let entry = false
    let fail = ''
    const run: Schtasks = async (args) => {
      calls.push(args)
      if (fail) throw new Error(fail)
      if (args[0] === '/Create') {
        expect(fs.readFileSync(args[args.indexOf('/XML') + 1]).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]))
        entry = true
      } else if (!entry) throw new Error('not found')
      if (args[0] === '/Delete') entry = false
    }
    const make = (file = cmd.file) => new WinSchedule({ stateFile: path.join(dir, 's.txt'), command: { ...cmd, file }, user, name: 'n', run })
    const did = () => calls.splice(0).map((x) => x[0])

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dboard-ws-'))
      calls = []
      entry = false
      fail = ''
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    it('registers, changes and removes only when needed', async () => {
      const w = make()
      const a = task('a', { kind: 'daily' })
      await w.sync([])
      expect(did()).toEqual([])
      await w.sync([a])
      await w.sync([{ ...a, name: 'renamed' }])
      expect(did()).toEqual(['/Create'])
      // At startup: still there, deleted by hand, app moved
      await make().sync([a], true)
      expect(did()).toEqual(['/Query'])
      entry = false
      await make().sync([a], true)
      expect(did()).toEqual(['/Query', '/Create'])
      await make('D:\\DBoard.exe').sync([a])
      expect(did()).toEqual(['/Create'])
      await w.sync([])
      await w.sync([])
      expect(did()).toEqual(['/Delete'])
      expect(fs.readdirSync(dir)).toEqual([])
    })

    it('reports a failure and tries again next time', async () => {
      const w = make()
      fail = 'Access is denied.'
      await expect(w.sync([task('a', { kind: 'daily' })])).rejects.toThrow('Access is denied.')
      fail = ''
      await w.sync([task('a', { kind: 'daily' })])
      expect(entry).toBe(true)
      // Already gone from Windows
      entry = false
      await w.sync([])
      expect(fs.readdirSync(dir)).toEqual([])
    })
  })
})
