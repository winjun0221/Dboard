import { FileSpreadsheet } from 'lucide-react'
import type { DriverKind } from '../../../shared/types'
import { DRIVER_COLOR, DRIVER_LABEL, DRIVER_SHORT } from '../format'
import { DB_LOGOS } from './dbLogos'

function inkOn(hex: string): string {
  const n = parseInt(hex, 16)
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255
  return lum > 0.6 ? '#1c1c1c' : '#ffffff'
}

/** Connection type badge: brand-colored square with the real logo (Oracle and SQL Server have no simple-icons logo, so a colored square with two letters) */
export function DriverBadge({ driver, size = 18 }: { driver: DriverKind; size?: number }) {
  const logo = DB_LOGOS[driver]
  const radius = Math.round(size * 0.28)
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
