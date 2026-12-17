// SQL Server 로그인 방식 실제 서버 시험 (npm run test:db): 방식을 적은 SQL 로그인, Windows 계정(NTLM)은 서버까지 가서
// 거절 이유를 알아듣게 돌려받는지 (시험 서버는 도메인에 들어 있지 않아 NTLM 로그인은 늘 거절된다)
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
      // 18452: 신뢰할 수 없는 도메인 로그인 — SQL 로그인 오류(18456)가 아니라 Windows 로그인으로 갔다는 뜻
      expect(e!.message).toMatch(/untrusted domain|18452/i)
    } finally {
      await m.disconnectAll()
    }
  }, 60_000)

  // 이 PC의 Windows 계정으로 SSPI: 서버가 보낸 NTLM 도전에 Windows가 답하고, 도메인 없는 시험 서버가 거절해야 한다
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
