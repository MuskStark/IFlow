/**
 * Pure helpers for the Web Kiosk control panel: memory-guard level, DOM-node level, the
 * save-payload assembly rules, and the auto-enter step list (sanitizing, result display).
 * Kept free of Vue so `kioskState.test.ts` can pin the behaviour without mounting Vuetify
 * under jsdom.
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

/** Seconds since the kiosk started as a locale-neutral H:MM:SS clock. */
export function uptimeClock(seconds: number | null | undefined): string {
  const total = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${Math.floor(total / 3600)}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`
}

// ---- auto-enter steps ----------------------------------------------------------------------

/** One editable auto-enter step (mirrors the worker's EnterStep after validation). */
export interface EnterStepForm {
  selector: string
  waitMs: number
  required: boolean
}

/** Structural bounds — mirrored by the worker's KioskSettings validation. */
export const MAX_ENTER_STEPS = 20
export const WAIT_MS_DEFAULT = 500
export const WAIT_MS_MIN = 0
export const WAIT_MS_MAX = 60_000

/**
 * Clamp/clean a step list the way the worker does before sending it: blank selectors dropped,
 * waitMs clamped into 0–60000 (invalid → the 500 default), required strictly boolean. Used both
 * by the editor (add/move) and by the save-payload assembly.
 */
export function sanitizeEnterSteps(raw: unknown): EnterStepForm[] {
  const list = Array.isArray(raw) ? raw.slice(0, MAX_ENTER_STEPS) : []
  const steps: EnterStepForm[] = []
  for (const item of list) {
    const record = (item ?? {}) as Partial<EnterStepForm>
    const selector = typeof record.selector === 'string' ? record.selector.trim() : ''
    if (!selector) continue
    const wait = Number(record.waitMs)
    steps.push({
      selector,
      waitMs: Number.isFinite(wait)
        ? Math.min(WAIT_MS_MAX, Math.max(WAIT_MS_MIN, Math.round(wait)))
        : WAIT_MS_DEFAULT,
      required: record.required === true,
    })
  }
  return steps
}

/** How the panel displays a `lastEnterResult` value from the worker status. */
export interface EnterResultView {
  key: string
  /** Positional {0} argument (1-based step number for a failure). */
  arg?: number
}

/** Maps `not-run | running | done | failed:<0-based index>` onto an i18n key (+ 1-based arg). */
export function enterResultView(result: string | null | undefined): EnterResultView {
  if (result === 'running') return { key: 'wk.enter.state.running' }
  if (result === 'done') return { key: 'wk.enter.state.done' }
  const failed = /^failed:(\d+)$/.exec(result ?? '')
  if (failed) return { key: 'wk.enter.state.failed', arg: Number(failed[1]) + 1 }
  return { key: 'wk.enter.state.notRun' }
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
  enterSteps: EnterStepForm[]
  enterStepsEnabled: boolean
  enterDoneUrlPattern: string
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
    enterSteps: (config.enterSteps ?? []).map((step) => ({
      selector: step.selector ?? '',
      waitMs: step.waitMs,
      required: step.required === true,
    })),
    enterStepsEnabled: config.enterStepsEnabled === true,
    enterDoneUrlPattern: config.enterDoneUrlPattern ?? '',
  }
}

type NumericKey = 'heapLimitMb' | 'nodeLimit' | 'maxSessionMinutes' | 'checkIntervalSeconds' | 'minReloadIntervalSeconds'
type AdvancedKey = 'userSelector' | 'passwordSelector' | 'submitSelector' | 'loginUrlPattern'

const ADVANCED_KEYS: readonly AdvancedKey[] = ['userSelector', 'passwordSelector', 'submitSelector', 'loginUrlPattern']

/**
 * Assemble the save request. Ordinary fields are always sent (the worker keeps the stored
 * value for blanks and clamps numbers); the password is only sent when the user typed one,
 * `clearPassword` only when checked, and the four advanced selector/pattern fields (plus the
 * done-URL pattern) are omitted when both the form and the stored settings are blank (stored
 * defaults then stay untouched). A blank value is still sent for such a field when the stored
 * one is set, so clearing it actually clears it. The enter-step list is only sent when the
 * form or the stored settings have one — a null list keeps the worker's saved list.
 */
export function buildSavePayload(form: KioskForm, saved: GetSettingsOutput | null): SaveSettingsInput {
  const payload: SaveSettingsInput = {
    url: form.url,
    autoRelaunch: form.autoRelaunch,
    autoLoginEnabled: form.autoLoginEnabled,
    loginUsername: form.loginUsername,
    enterStepsEnabled: form.enterStepsEnabled === true,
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

  const steps = sanitizeEnterSteps(form.enterSteps)
  if (steps.length > 0 || (saved?.enterSteps ?? []).length > 0) {
    payload.enterSteps = steps
  }
  const donePattern = (form.enterDoneUrlPattern ?? '').trim()
  if (donePattern !== '' || (saved?.enterDoneUrlPattern ?? '').trim() !== '') {
    payload.enterDoneUrlPattern = donePattern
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
