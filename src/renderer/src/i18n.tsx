// Translation that embeds elements (bold, code) inside a sentence
import { Fragment, type ReactNode } from 'react'
import { template } from '../../shared/i18n'

export { getLang, resolveLang, setLang, t, tk } from '../../shared/i18n'

export function tx(ko: string, vars: Record<string, ReactNode>): ReactNode {
  const parts = template(ko).split(/\{(\w+)\}/)
  return parts.map((p, i) => (i % 2 === 0 ? p : <Fragment key={i}>{p in vars ? vars[p] : `{${p}}`}</Fragment>))
}
