// Master password lock screen: covers the whole window at startup (if enabled) and after inactivity (auto-lock)
// While locked, main blocks connecting and saving secrets. Already open connections and unsaved editor text stay intact
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, LoaderCircle, LockKeyhole } from 'lucide-react'
import { api, errorText } from '../api'
import { useUi } from '../ui'
import { t } from '../i18n'

export function LockGate({ autoLockMinutes, children }: { autoLockMinutes: number; children: ReactNode }) {
  const ui = useUi()
  const qc = useQueryClient()
  const state = useQuery({ queryKey: ['lock-state'], queryFn: () => api.lockState(), staleTime: 0 })
  const locked = !!state.data?.locked
  const [pw, setPw] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const last = useRef(Date.now())

  const lock = useCallback(async () => {
    await api.lockNow()
    await qc.invalidateQueries({ queryKey: ['lock-state'] })
  }, [qc])

  useEffect(() => {
    if (!state.data?.enabled || !autoLockMinutes) return
    const touch = () => {
      last.current = Date.now()
    }
    window.addEventListener('mousemove', touch)
    window.addEventListener('keydown', touch)
    const id = window.setInterval(() => {
      if (!locked && Date.now() - last.current > autoLockMinutes * 60_000) void lock()
    }, 15_000)
    return () => {
      window.removeEventListener('mousemove', touch)
      window.removeEventListener('keydown', touch)
      window.clearInterval(id)
    }
  }, [state.data?.enabled, autoLockMinutes, locked, lock])

  const unlock = async () => {
    setBusy(true)
    setError('')
    try {
      if (await api.unlock(pw)) {
        setPw('')
        last.current = Date.now()
        await qc.invalidateQueries({ queryKey: ['lock-state'] })
        await qc.invalidateQueries({ queryKey: ['connections'] })
      } else setError(t('마스터 비밀번호가 맞지 않아요'))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const forgot = async () => {
    const ok = await ui.confirm({
      title: t('마스터 비밀번호를 잊었어요'),
      message: t('저장된 접속 비밀번호를 모두 지우고 마스터 비밀번호를 꺼요. 접속 정보(호스트·사용자 등)는 그대로고, 다음에 연결할 때 비밀번호를 다시 넣으면 돼요. 되돌릴 수 없어요.'),
      confirm: t('비밀번호 지우고 풀기'),
      danger: true,
    })
    if (!ok) return
    await api.resetMaster()
    await qc.invalidateQueries()
    ui.notify(t('저장된 비밀번호를 지우고 잠금을 풀었어요'), 'info')
  }

  return (
    <>
      {children}
      {locked && (
        <div className="lock-screen" role="dialog" aria-modal="true" aria-label={t('잠김')}>
          <form className="lock-box" onSubmit={(e) => { e.preventDefault(); void unlock() }}>
            <LockKeyhole className="lock-icon" />
            <h2>{t('DBoard가 잠겨 있어요')}</h2>
            <p className="muted small">{t('마스터 비밀번호를 넣으면 저장된 접속 비밀번호를 쓸 수 있어요.')}</p>
            <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t('마스터 비밀번호')} aria-label={t('마스터 비밀번호')} autoComplete="current-password" />
            {error && <p className="error small" role="alert">{error}</p>}
            <button type="submit" className="btn primary" disabled={busy || !pw}>{busy ? <LoaderCircle className="spin" /> : <KeyRound />}{t('풀기')}</button>
            <button type="button" className="link small" onClick={() => void forgot()}>{t('비밀번호를 잊었어요')}</button>
          </form>
        </div>
      )}
    </>
  )
}

export function MasterPasswordSection({ autoLockMinutes, onAutoLock }: { autoLockMinutes: number; onAutoLock: (m: number) => void }) {
  const ui = useUi()
  const qc = useQueryClient()
  const state = useQuery({ queryKey: ['lock-state'], queryFn: () => api.lockState(), staleTime: 0 })
  const on = !!state.data?.enabled
  const [mode, setMode] = useState<'' | 'set' | 'off'>('')
  const [old, setOld] = useState('')
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [busy, setBusy] = useState(false)
  const reset = () => {
    setMode('')
    setOld('')
    setPw('')
    setPw2('')
  }
  const apply = async () => {
    setBusy(true)
    try {
      if (mode === 'set') {
        if (pw !== pw2) throw new Error(t('두 비밀번호가 달라요'))
        await api.setMasterPassword(pw, old)
        ui.notify(on ? t('마스터 비밀번호를 바꿨어요') : t('마스터 비밀번호를 켰어요. 다음에 DBoard를 열면 물어봐요.'), 'success')
      } else {
        await api.disableMaster(old)
        ui.notify(t('마스터 비밀번호를 껐어요'), 'info')
      }
      reset()
      await qc.invalidateQueries({ queryKey: ['lock-state'] })
    } catch (e) {
      ui.notify(errorText(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="master-section">
      <div className="section-label">{t('마스터 비밀번호')}</div>
      <p className="muted small">{on
        ? t('켜져 있어요. 저장된 접속 비밀번호를 Windows 암호화 위에 마스터 비밀번호로 한 번 더 감싸 두고, DBoard를 열 때 물어봐요.')
        : t('꺼져 있어요. 켜면 저장된 접속 비밀번호를 마스터 비밀번호로 한 번 더 감싸고, DBoard를 열 때마다 물어봐요. 잊으면 저장된 비밀번호는 되찾을 수 없어요.')}</p>
      {!mode && (
        <div className="row-btns">
          <button type="button" className="btn" onClick={() => setMode('set')}><KeyRound />{on ? t('바꾸기…') : t('켜기…')}</button>
          {on && <button type="button" className="btn" onClick={() => setMode('off')}>{t('끄기…')}</button>}
          {on && <button type="button" className="btn" onClick={() => void api.lockNow().then(() => qc.invalidateQueries({ queryKey: ['lock-state'] }))}><LockKeyhole />{t('지금 잠그기')}</button>}
        </div>
      )}
      {mode && (
        <div className="master-form">
          {(on || mode === 'off') && <input type="password" value={old} onChange={(e) => setOld(e.target.value)} placeholder={t('지금 마스터 비밀번호')} aria-label={t('지금 마스터 비밀번호')} autoComplete="current-password" />}
          {mode === 'set' && (
            <>
              <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t('새 마스터 비밀번호 (4자 이상)')} aria-label={t('새 마스터 비밀번호')} autoComplete="new-password" />
              <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder={t('한 번 더')} aria-label={t('새 마스터 비밀번호 확인')} autoComplete="new-password" />
            </>
          )}
          <div className="row-btns">
            <button type="button" className="btn primary" disabled={busy || (mode === 'set' ? pw.length < 4 || !pw2 : !old)} onClick={() => void apply()}>{busy && <LoaderCircle className="spin" />}{mode === 'set' ? t('적용') : t('끄기')}</button>
            <button type="button" className="btn" onClick={reset}>{t('취소')}</button>
          </div>
        </div>
      )}
      {on && (
        <label className="auto-lock">{t('손대지 않으면 잠그기')}
          <select value={autoLockMinutes} onChange={(e) => onAutoLock(Number(e.target.value))} aria-label={t('자동 잠금')}>
            {[0, 5, 15, 30, 60].map((m) => <option key={m} value={m}>{m ? t('{n}분 뒤', { n: m }) : t('안 함')}</option>)}
          </select>
        </label>
      )}
    </div>
  )
}
