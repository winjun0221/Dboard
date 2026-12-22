// Translation shared by renderer and main: the Korean sentence is the key, English is in locales/en/*.json. tk() only marks a key; translate with t(value) at render time
// Never call t() at module top level (language not set yet); check with node scripts/i18n-check.mjs
import app from './locales/en/app.json'
import auth from './locales/en/auth.json'
import nosql from './locales/en/nosql.json'
import firebird from './locales/en/firebird.json'
import data from './locales/en/data.json'
import dialogs from './locales/en/dialogs.json'
import main from './locales/en/main.json'
import stage2 from './locales/en/stage2.json'
import stage33 from './locales/en/stage33.json'
import stage41 from './locales/en/stage41.json'
import stage42 from './locales/en/stage42.json'
import stage5 from './locales/en/stage5.json'
import stage6 from './locales/en/stage6.json'
import stage7 from './locales/en/stage7.json'
import stage8 from './locales/en/stage8.json'
import stage9 from './locales/en/stage9.json'

export type Lang = 'ko' | 'en'
export type LangSetting = 'auto' | Lang

const EN: Record<string, string> = { ...main, ...dialogs, ...data, ...app, ...stage2, ...stage33, ...stage41, ...stage42, ...stage5, ...stage6, ...stage7, ...stage8, ...stage9, ...auth, ...nosql, ...firebird }

let current: Lang = 'ko'

export function setLang(l: Lang) {
  current = l
}

export function getLang(): Lang {
  return current
}

/** 'auto' follows the system language (Korean if it starts with ko, otherwise English) */
export function resolveLang(setting: LangSetting | undefined, locale: string): Lang {
  if (setting === 'ko' || setting === 'en') return setting
  return locale.toLowerCase().startsWith('ko') ? 'ko' : 'en'
}

/** When the same Korean text has different meanings, append '|tag' to the key; everything after '|' is not displayed */
const plain = (ko: string) => {
  const i = ko.indexOf('|')
  return i < 0 ? ko : ko.slice(0, i)
}

/** Sentence in the current language (falls back to the Korean key) */
export function template(ko: string): string {
  return current === 'en' ? EN[ko] ?? plain(ko) : plain(ko)
}

export function t(ko: string, vars?: Record<string, string | number>): string {
  const s = template(ko)
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s
}

/** Marks a key only (translate with t(value) when rendering); do not display directly since '|tag' may remain */
export const tk = (ko: string) => ko
