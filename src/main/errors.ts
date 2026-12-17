// 화면에 보여 줄 오류 글. Node는 주소가 여럿인 이름(localhost → ::1·127.0.0.1)에 차례로 붙다 모두 실패하면
// 글이 빈 AggregateError(code ECONNREFUSED 등)를 던진다 → 안쪽 오류를 모으고 무슨 뜻인지 한 줄 붙인다.
// 그래도 글이 비면 코드·이름이라도 (빈 알림이 뜨지 않게)
import { t, tk } from '../shared/i18n'

type Coded = Error & { code?: string; errors?: unknown[] }

const NET_HINT: Record<string, string> = {
  ECONNREFUSED: tk('서버에 연결하지 못했어요. 서버가 켜져 있는지, 주소·포트가 맞는지 확인해 주세요.'),
  ETIMEDOUT: tk('서버가 응답하지 않아요(시간 초과). 주소·포트와 방화벽을 확인해 주세요.'),
  EHOSTUNREACH: tk('서버에 닿을 수 없어요. 주소와 네트워크를 확인해 주세요.'),
  ENETUNREACH: tk('서버에 닿을 수 없어요. 주소와 네트워크를 확인해 주세요.'),
}

const UNKNOWN = tk('알 수 없는 오류예요 (자세한 내용이 없어요)')

export function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    const err = e as Coded
    // 주소 하나로 붙다 실패한 것(connect ECONNREFUSED 127.0.0.1:5432)에도 같은 안내 줄
    if (/^connect E[A-Z]+ /.test(err.message) && err.code && NET_HINT[err.code]) return `${t(NET_HINT[err.code])}\n${err.message}`
    if (err.message.trim()) return err.message
    // 안쪽 오류는 글 그대로 (안내 줄은 맨 위에 한 번만)
    const raw = (x: unknown) => (x instanceof Error && x.message.trim() ? x.message : errorMessage(x))
    const inner = Array.isArray(err.errors) ? [...new Set(err.errors.map(raw).filter((x) => x !== t(UNKNOWN)))] : []
    const hint = err.code && NET_HINT[err.code] ? t(NET_HINT[err.code]) : ''
    if (inner.length || hint) return [hint, ...inner].filter(Boolean).join('\n')
    if (err.code) return `${err.name}: ${err.code}`
    return err.name && err.name !== 'Error' ? err.name : t(UNKNOWN)
  }
  const s = String(e ?? '').trim()
  return s || t(UNKNOWN)
}
