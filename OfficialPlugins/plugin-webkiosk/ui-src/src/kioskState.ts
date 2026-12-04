/**
 * Pure helpers for the Web Kiosk control panel: memory-guard level, uptime splitting,
 * browser selection mode, and the save-payload assembly rules. Kept free of Vue so
 * `kioskState.test.ts` can pin the behaviour without mounting Vuetify under jsdom.
 */
import type { GetSettingsOutput, SaveSettingsInput } from './generated/fengyu-rpc'

export type MemoryLevel = 'ok' | 'warning' | 'error'

/** Percentage (0-100, clamped) of the configured reload threshold currently in use. */
export function memoryPercent(heapUsedMb: number, heapLimitMb: number): number {
  if (heapLimitMb <= 0 || heapUsedMb <= 0) return 0
  return Math.min(100, Math.round((heapUsedMb / heapLimitMb) * 100))
}

/** ok below 70% of the threshold, warning below 90%, error at or above 90%. */
export function memoryLevel(heapUsedMb: number, heapLimitMb: number): MemoryLevel {
  if (heapLimitMb <= 0 || heapUsedMb <= 0) return 'ok'
  const ratio = heapUsedMb / heapLimitMb
  if (ratio >= 0.9) return 'error'
  if (ratio >= 0.7) return 'warning'
  return 'ok'
}

export interface UptimeParts {
  hours: number
  minutes: number
  seconds: number
}

/** Split an uptime in seconds into whole hours/minutes/seconds (negative input → zeroed). */
export function splitUptime(totalSeconds: number): UptimeParts {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0
  return {
    hours: Math.floor(safe / 3600),
    minutes: Math.floor((safe % 3600) / 60),
    seconds: safe % 60,
  }
}

export type BrowserMode = 'auto' | 'saved' | 'custom'

/**
 * Pick the browser select value for a saved path: 'auto' when nothing is saved, 'saved'
 * (with the matched path) when the path is one of the detected browsers, 'custom' when a
 * saved path is not among the detected ones — the free-text field then shows it.
 */
export function resolveBrowserMode(
  savedPath: string | null | undefined,
  detectedPaths: readonly string[],
): { mode: BrowserMode; matchedPath: string | null } {
  const saved = (savedPath ?? '').trim()
  if (saved === '') return { mode: 'auto', matchedPath: null }
  if (detectedPaths.includes(saved)) return { mode: 'saved', matchedPath: saved }
  return { mode: 'custom', matchedPath: null }
}

/**
 * Editable copy of the loaded settings. The password never round-trips through the UI:
 * `loginPassword` starts empty and `clearPassword` starts unchecked on every load.
 */
export interface KioskForm {
  url: string
  browserPath: string
  heapLimitMb: number
  nodeLimit: number
  maxSessionMinutes: number
  checkIntervalSeconds: number
  minReloadIntervalSeconds: number
  autoRelaunch: boolean
  extraArgs: string
  autoLoginEnabled: boolean
  loginUsername: string
  loginPassword: string
  clearPassword: boolean
  userSelector: string
  passwordSelector: string
  submitSelector: string
  loginUrlPattern: string
}

/** Copy a worker config into a fresh editable form (blank password, unchecked clear). */
export function formFromSettings(config: GetSettingsOutput): KioskForm {
  const login = config.autoLogin
  return {
    url: config.url ?? '',
    browserPath: config.browserPath ?? '',
    heapLimitMb: config.heapLimitMb,
    nodeLimit: config.nodeLimit,
    maxSessionMinutes: config.maxSessionMinutes,
    checkIntervalSeconds: config.checkIntervalSeconds,
    minReloadIntervalSeconds: config.minReloadIntervalSeconds,
    autoRelaunch: config.autoRelaunch,
    extraArgs: config.extraArgs ?? '',
    autoLoginEnabled: login?.enabled ?? false,
    loginUsername: login?.username ?? '',
    loginPassword: '',
    clearPassword: false,
    userSelector: login?.userSelector ?? '',
    passwordSelector: login?.passwordSelector ?? '',
    submitSelector: login?.submitSelector ?? '',
    loginUrlPattern: login?.loginUrlPattern ?? '',
  }
}

type NumericKey = 'heapLimitMb' | 'nodeLimit' | 'maxSessionMinutes' | 'checkIntervalSeconds' | 'minReloadIntervalSeconds'
type AdvancedKey = 'userSelector' | 'passwordSelector' | 'submitSelector' | 'loginUrlPattern'

const ADVANCED_KEYS: readonly AdvancedKey[] = ['userSelector', 'passwordSelector', 'submitSelector', 'loginUrlPattern']

/**
 * Assemble the save request. Ordinary fields are always sent (the worker keeps the stored
 * value for blanks and clamps numbers); the password is only sent when the user typed one,
 * `clearPassword` only when checked, and the four advanced selector/pattern fields are
 * omitted when both the form and the stored settings are blank (stored defaults then stay
 * untouched). A blank value is still sent for an advanced field when the stored one is set,
 * so clearing a selector actually clears it.
 */
export function buildSavePayload(form: KioskForm, saved: GetSettingsOutput | null): SaveSettingsInput {
  const payload: SaveSettingsInput = {
    url: form.url,
    browserPath: form.browserPath,
    autoRelaunch: form.autoRelaunch,
    autoLoginEnabled: form.autoLoginEnabled,
    loginUsername: form.loginUsername,
    extraArgs: form.extraArgs,
  }

  const numeric: Array<[NumericKey, number]> = [
    ['heapLimitMb', Number(form.heapLimitMb)],
    ['nodeLimit', Number(form.nodeLimit)],
    ['maxSessionMinutes', Number(form.maxSessionMinutes)],
    ['checkIntervalSeconds', Number(form.checkIntervalSeconds)],
    ['minReloadIntervalSeconds', Number(form.minReloadIntervalSeconds)],
  ]
  for (const [key, value] of numeric) {
    if (Number.isFinite(value)) payload[key] = value
  }

  if (form.loginPassword.length > 0) payload.loginPassword = form.loginPassword
  if (form.clearPassword) payload.clearPassword = true

  const storedLogin = saved?.autoLogin
  for (const key of ADVANCED_KEYS) {
    const value = form[key]
    const stored = storedLogin?.[key] ?? ''
    if (value.trim() !== '' || stored.trim() !== '') payload[key] = value
  }
  return payload
}

const REASON_KEYS: Record<string, string> = {
  heap: 'wk.reason.heap',
  nodes: 'wk.reason.nodes',
  age: 'wk.reason.age',
  manual: 'wk.reason.manual',
  'renderer-crashed': 'wk.reason.rendererCrashed',
}

/** i18n key for a known worker reload reason; null for unknown reasons (shown raw). */
export function reloadReasonKey(reason: string | null | undefined): string | null {
  if (!reason) return null
  return REASON_KEYS[reason] ?? null
}
