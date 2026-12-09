/**
 * Pure helpers for the Web Kiosk control panel: memory-guard level, DOM-node level, and the
 * save-payload assembly rules. Kept free of Vue so `kioskState.test.ts` can pin the behaviour
 * without mounting Vuetify under jsdom.
 */
import type { GetSettingsOutput, SaveSettingsInput } from './generated/fengyu-rpc'

export type MemoryLevel = 'ok' | 'warning' | 'error'

/** Percentage (0-100, clamped) of a configured limit currently in use. */
export function usagePercent(used: number, limit: number): number {
  if (limit <= 0 || used <= 0) return 0
  return Math.min(100, Math.round((used / limit) * 100))
}

/**
 * The kiosk page's effective zoom as a display percent (1 → 100). A missing value
 * (older shell without the additive field) reads as 100 %.
 */
export function zoomPercent(zoomFactor: number | null | undefined): number {
  const factor = typeof zoomFactor === 'number' && Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  return Math.round(factor * 100)
}

/** ok below 70% of the limit, warning below 90%, error at or above 90%. */
export function usageLevel(used: number, limit: number): MemoryLevel {
  if (limit <= 0 || used <= 0) return 'ok'
  const ratio = used / limit
  if (ratio >= 0.9) return 'error'
  if (ratio >= 0.7) return 'warning'
  return 'ok'
}

/**
 * Editable copy of the loaded settings. The password never round-trips through the UI:
 * `loginPassword` starts empty and `clearPassword` starts unchecked on every load.
 */
export interface KioskForm {
  url: string
  heapLimitMb: number
  nodeLimit: number
  maxSessionMinutes: number
  checkIntervalSeconds: number
  minReloadIntervalSeconds: number
  autoRelaunch: boolean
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
    heapLimitMb: config.heapLimitMb,
    nodeLimit: config.nodeLimit,
    maxSessionMinutes: config.maxSessionMinutes,
    checkIntervalSeconds: config.checkIntervalSeconds,
    minReloadIntervalSeconds: config.minReloadIntervalSeconds,
    autoRelaunch: config.autoRelaunch,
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
    autoRelaunch: form.autoRelaunch,
    autoLoginEnabled: form.autoLoginEnabled,
    loginUsername: form.loginUsername,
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
  session: 'wk.reason.age',
  age: 'wk.reason.age',
  manual: 'wk.reason.manual',
  crash: 'wk.reason.crash',
  'renderer-crashed': 'wk.reason.crash',
}

/** i18n key for a known shell reload reason; null for unknown reasons (shown raw). */
export function reloadReasonKey(reason: string | null | undefined): string | null {
  if (!reason) return null
  return REASON_KEYS[reason] ?? null
}

/** i18n key for the fixed yes/no/unknown login state; unknown reasons map to 'unknown'. */
export function loginStateKey(loggedIn: string | null | undefined): string {
  if (loggedIn === 'yes') return 'wk.login.in'
  if (loggedIn === 'no') return 'wk.login.out'
  return 'wk.login.unknown'
}
