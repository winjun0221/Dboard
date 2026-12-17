// SQL Server login methods against a real server; the test server is not domain-joined, so NTLM logins are always rejected
import { describe, expect, it } from 'vitest'
import { Manager } from '../src/main/conn'
import { config, memoryKeys, resolved } from './exercise'

const ON = process.env.DBOARD_TEST_DBS === '1'

describe.skipIf(!ON)('SQL Server login methods (server)', () => {
  it('SQL login with the method set', async () => {
    const m = new Manager(memoryKeys())
    try {
      const live = await m.connect('sql', resolved(config('mssql', { mssqlAuth: 'sql' })))
      expect(live.version).toMatch(/SQL Server/)
    } finally {
      await m.disconnectAll()
    }
  }, 60_000)

  it('Windows account goes through NTLM and the refusal is readable', async () => {
    const m = new Manager(memoryKeys())
    try {
      const e = await m.connect('ntlm', resolved(config('mssql', { mssqlAuth: 'windows', user: 'CORP\\kim' }), { password: 'not-a-password' })).then(() => null, (x: Error) => x)
      expect(e).toBeInstanceOf(Error)
      // 18452 (untrusted domain) rather than SQL login error 18456 means it went down the Windows login path
      expect(e!.message).toMatch(/untrusted domain|18452/i)
    } finally {
      await m.disconnectAll()
    }
  }, 60_000)

  it.skipIf(process.platform !== 'win32')('Windows authentication goes through the SSPI handshake', async () => {
    const m = new Manager(memoryKeys())
    try {
      const e = await m.connect('sspi', resolved(config('mssql', { mssqlAuth: 'integrated', user: '' }), { password: '' })).then(() => null, (x: Error) => x)
      expect(e).toBeInstanceOf(Error)
      expect(e!.message).toMatch(/untrusted domain|18452/i)
    } finally {
      await m.disconnectAll()
    }
  }, 60_000)
})
