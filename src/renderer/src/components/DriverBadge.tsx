import { FileSpreadsheet } from 'lucide-react'
import type { DriverKind } from '../../../shared/types'
import { DRIVER_COLOR, DRIVER_LABEL, DRIVER_SHORT } from '../format'
import { DB_LOGOS } from './dbLogos'

/** 밝은 브랜드 색(노랑)이면 로고를 어둡게 */
function inkOn(hex: string): string {
  const n = parseInt(hex, 16)
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255
  return lum > 0.6 ? '#1c1c1c' : '#ffffff'
}

/** 접속 종류 표시: 브랜드 색 네모 + 실제 로고 (simple-icons에 로고가 없는 Oracle·SQL Server는 색 네모 + 두 글자) */
export function DriverBadge({ driver, size = 18 }: { driver: DriverKind; size?: number }) {
  const logo = DB_LOGOS[driver]
  const radius = Math.round(size * 0.28)
  // 파일 폴더 접속: 표 모양 파일 아이콘
  if (driver === 'files') {
    const pad = Math.max(2, Math.round(size * 0.14))
    return (
      <span className="driver-badge logo" title={DRIVER_LABEL[driver]} style={{ background: DRIVER_COLOR[driver], width: size, height: size, borderRadius: radius, padding: pad }}>
        <FileSpreadsheet width={size - pad * 2} height={size - pad * 2} color="#ffffff" strokeWidth={2.2} aria-hidden="true" />
      </span>
    )
  }
  if (logo) {
    const pad = Math.max(2, Math.round(size * 0.16))
    return (
      <span className="driver-badge logo" title={DRIVER_LABEL[driver]} style={{ background: '#' + logo.hex, width: size, height: size, borderRadius: radius, padding: pad }}>
        <svg viewBox="0 0 24 24" width={size - pad * 2} height={size - pad * 2} aria-hidden="true" fill={inkOn(logo.hex)}>
          <path d={logo.path} />
        </svg>
      </span>
    )
  }
  return (
    <span className="driver-badge" title={DRIVER_LABEL[driver]} style={{ background: DRIVER_COLOR[driver], width: size, height: size, fontSize: Math.round(size * 0.42), borderRadius: radius }}>
      {DRIVER_SHORT[driver]}
    </span>
  )
}
