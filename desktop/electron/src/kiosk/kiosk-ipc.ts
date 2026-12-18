import { KioskManager, type KioskConfig } from './kiosk-manager'
import type { KioskGuardLimits } from './kiosk-guard'
import type { KioskLoginConfig } from './kiosk-autologin'
import {
  INJECTION_MAX_BYTES,
  isValidInjectionName,
  injectionWithinCap,
  type KioskInjection,
} from './kiosk-inject'

/**
 * Strict parameter validation + dispatch for the generic `kiosk_*` op family on the browser
 * bridge. Invalid params never reach the manager: they fail with `{ success: false, summary }`.
 *
 * Error messages name FIELDS, never values — the login password must not leak into any
 * summary, log or response (the manager additionally redacts its envelopes; this layer never
 * puts a value into an error in the first place).
 */

/** Documented clamp ranges for the numeric limits. */
const HEAP_LIMIT_MB = { min: 128, max: 8_192 }
const NODE_LIMIT = { min: 10_000, max: 5_000_000 }
const MAX_SESSION_MINUTES = { min: 0, max: 10_080 }
const CHECK_INTERVAL_SECONDS = { min: 5, max: 600 }
const MIN_RELOAD_INTERVAL_SECONDS = { min: 10, max: 3_600 }
const ID_MAX_LENGTH = 200

/** kiosk_eval timeout: default and clamp bounds, in ms. */
const EVAL_TIMEOUT_MS = { default: 5_000, min: 1_000, max: 30_000 }

/**
 * The EXTRA web permissions a kiosk page may be granted. Only 'fullscreen' exists today
 * (dashboards start presentation mode with element.requestFullscreen()); everything else is
 * rejected at validation time, BEFORE a window exists, so the session permission handlers in
 * kiosk-window.ts stay a trivial allowlist check.
 */
const ALLOWED_PERMISSIONS = ['fullscreen'] as const

/**
 * TEST HOOK gate: `kiosk_open` accepts `hidden: true` ONLY when the Electron MAIN process env
 * is `FENGYU_KIOSK_TEST_HIDDEN=1`, in which case the window is created WITHOUT any surfacing
 * posture — no kiosk/fullscreen/always-on-top, positioned off-screen, `show: false`, never
 * shown (see buildKioskWindowOptions in kiosk-window.ts) — so an automated E2E run can
 * exercise the real kiosk lifecycle without taking over the developer's screen. (On macOS,
 * `kiosk: true`/`fullscreen: true` would override `show: false`, so the flags are dropped
 * entirely.) If a hidden window still reports visible/fullscreen/kiosk right after creation
 * it is destroyed and the open FAILS. Without that env the request is refused — no production
 * path can ever open an invisible kiosk.
 */
const KIOSK_TEST_HIDDEN_ENV = 'FENGYU_KIOSK_TEST_HIDDEN'

export async function handleKioskOp(
  manager: KioskManager,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    switch (method) {
      case 'kiosk_open': {
        const config = parseOpenParams(params)
        return await manager.open(config)
      }
      case 'kiosk_close':
        return manager.close(reqString(params, 'id').trim())
      case 'kiosk_status':
        return manager.status(reqString(params, 'id').trim())
      case 'kiosk_reload': {
        const id = reqString(params, 'id').trim()
        const reason = reqString(params, 'reason')
        return manager.reload(id, reason)
      }
      case 'kiosk_navigate': {
        const id = reqString(params, 'id').trim()
        const url = parseHttpUrl(reqString(params, 'url').trim())
        return await manager.navigate(id, url)
      }
      case 'kiosk_eval': {
        const id = reqString(params, 'id').trim()
        const script = reqString(params, 'script')
        return await manager.evalOp(id, script, parseEvalTimeout(params.timeoutMs))
      }
      case 'kiosk_inject': {
        const id = reqString(params, 'id').trim()
        const injection = parseInjectionItem(params)
        return manager.inject(id, injection)
      }
      case 'kiosk_remove_inject': {
        const id = reqString(params, 'id').trim()
        const name = parseInjectionName(reqString(params, 'name'))
        return manager.removeInject(id, name)
      }
      case 'kiosk_set_zoom': {
        const id = reqString(params, 'id').trim()
        const factor = reqNumber(params, 'factor')
        return manager.setZoom(id, factor)
      }
      default:
        return { success: false, summary: `unknown method: ${method}` }
    }
  } catch (e) {
    return { success: false, summary: e instanceof Error ? e.message : String(e) }
  }
}

function parseOpenParams(params: Record<string, unknown>): KioskConfig {
  const id = reqString(params, 'id').trim()
  if (!id) throw new Error('id must be a non-empty string')
  if (id.length > ID_MAX_LENGTH) throw new Error(`id must be at most ${ID_MAX_LENGTH} characters`)
  const url = parseHttpUrl(reqString(params, 'url').trim())
  const autoRelaunch = reqBool(params, 'autoRelaunch')
  const limits = parseLimits(params.limits)
  const hidden = parseHidden(params.hidden)
  const showExit = parseShowExit(params.showExit)
  const allowZoom = parseAllowZoom(params.allowZoom)
  const permissions = parsePermissions(params.permissions)
  const inject = parseInjections(params.inject)
  return { id, url, limits, autoRelaunch, login: parseLogin(params.login), hidden, showExit, allowZoom, permissions, inject }
}

/**
 * Exit affordances (top-right overlay button + Esc-held-for-2s) on the kiosk content.
 * Optional, strictly boolean-or-absent: absent/null defaults to TRUE so the existing plugin
 * and backend payloads need no change.
 */
function parseShowExit(raw: unknown): boolean {
  if (raw == null) return true
  if (typeof raw !== 'boolean') throw new Error('showExit must be a boolean')
  return raw
}

/**
 * Browser-style page zoom (Ctrl/Cmd + +/-/0, Ctrl+wheel, pinch). Optional, strictly
 * boolean-or-absent with the same absent-means-true default as showExit, so existing
 * payloads keep the zooming behaviour; false serves customers who need a fixed layout.
 */
function parseAllowZoom(raw: unknown): boolean {
  if (raw == null) return true
  if (typeof raw !== 'boolean') throw new Error('allowZoom must be a boolean')
  return raw
}

/**
 * The extra web permissions for the kiosk page. Absent/null defaults to ['fullscreen']
 * (current behaviour); an explicit array must contain only allowlisted permission names —
 * anything else is a validation error. An EMPTY array is valid and denies every permission.
 */
function parsePermissions(raw: unknown): string[] {
  if (raw == null) return [...ALLOWED_PERMISSIONS]
  if (!Array.isArray(raw)) throw new Error('permissions must be an array of permission names')
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('permissions must be an array of permission names')
    if (!(ALLOWED_PERMISSIONS as readonly string[]).includes(item)) {
      // Permission names are not secrets; naming the offender aids debugging.
      throw new Error(`unsupported permission in permissions: ${item} (allowed: ${ALLOWED_PERMISSIONS.join(', ')})`)
    }
    seen.add(item)
  }
  return [...seen]
}

/**
 * Persistent injections from `kiosk_open.inject`. Absent/null means none; otherwise a
 * strict array of validated items with UNIQUE names (the css `<style>` element and the
 * registry are keyed by name).
 */
function parseInjections(raw: unknown): KioskInjection[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new Error('inject must be an array of { name, css?, script? } items')
  const seen = new Set<string>()
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('inject must be an array of { name, css?, script? } items')
    }
    const injection = parseInjectionItem(item as Record<string, unknown>)
    if (seen.has(injection.name)) throw new Error(`inject contains a duplicate name: ${injection.name}`)
    seen.add(injection.name)
    return injection
  })
}

/**
 * One injection item (`kiosk_inject` params or an `inject[]` element): a valid name plus at
 * least one of css/script, capped at {@link INJECTION_MAX_BYTES} (css + script together,
 * UTF-8 bytes).
 */
function parseInjectionItem(record: Record<string, unknown>): KioskInjection {
  const name = parseInjectionName(record.name)
  const css = optString(record, 'css')
  const script = optString(record, 'script')
  if (!css && !script) {
    throw new Error('an injection needs at least one of css or script')
  }
  if (!injectionWithinCap(css, script)) {
    throw new Error(`inject item ${name} exceeds the ${INJECTION_MAX_BYTES} byte content cap (css + script)`)
  }
  return { name, css, script }
}

/** Injection names are DOM-id-safe registry keys: [A-Za-z0-9._-]{1,64}. */
function parseInjectionName(raw: unknown): string {
  if (typeof raw !== 'string' || !isValidInjectionName(raw)) {
    throw new Error('injection name must match [A-Za-z0-9._-]{1,64}')
  }
  return raw
}

/** kiosk_eval timeout: optional, a finite number, clamped into the documented 1s–30s range. */
function parseEvalTimeout(raw: unknown): number {
  if (raw == null) return EVAL_TIMEOUT_MS.default
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error('timeoutMs must be a finite number')
  }
  return Math.max(EVAL_TIMEOUT_MS.min, Math.min(EVAL_TIMEOUT_MS.max, raw))
}

/**
 * The `hidden: true` test hook (see KIOSK_TEST_HIDDEN_ENV). Absent/null means false; anything
 * non-boolean is rejected; `true` without the env var is refused BEFORE a window is created.
 */
function parseHidden(raw: unknown): boolean {
  if (raw == null) return false
  if (typeof raw !== 'boolean') throw new Error('hidden must be a boolean')
  if (!raw) return false
  if (process.env[KIOSK_TEST_HIDDEN_ENV] !== '1') {
    throw new Error(`hidden kiosk windows are a test hook and require the ${KIOSK_TEST_HIDDEN_ENV}=1 environment variable`)
  }
  return true
}

/** Absolute http(s) URLs only — a kiosk renders a web dashboard, nothing else. */
function parseHttpUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
    return parsed.toString()
  } catch {
    throw new Error('url must be an absolute http(s) url')
  }
}

function parseLimits(raw: unknown): KioskGuardLimits {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('limits must be an object with heapLimitMb, nodeLimit, maxSessionMinutes, checkIntervalSeconds and minReloadIntervalSeconds')
  }
  const limits = raw as Record<string, unknown>
  return {
    heapLimitMb: clampNumber(limits, 'heapLimitMb', HEAP_LIMIT_MB.min, HEAP_LIMIT_MB.max),
    nodeLimit: clampNumber(limits, 'nodeLimit', NODE_LIMIT.min, NODE_LIMIT.max),
    maxSessionMinutes: clampNumber(limits, 'maxSessionMinutes', MAX_SESSION_MINUTES.min, MAX_SESSION_MINUTES.max),
    checkIntervalSeconds: clampNumber(limits, 'checkIntervalSeconds', CHECK_INTERVAL_SECONDS.min, CHECK_INTERVAL_SECONDS.max),
    minReloadIntervalSeconds: clampNumber(limits, 'minReloadIntervalSeconds', MIN_RELOAD_INTERVAL_SECONDS.min, MIN_RELOAD_INTERVAL_SECONDS.max),
  }
}

/**
 * Numbers are validated strictly (must be finite numbers — `NaN`, `Infinity` and strings
 * fail) and then CLAMPED into the documented range, so out-of-range values are bounded
 * rather than rejected.
 */
function clampNumber(record: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = reqNumber(record, key)
  return Math.max(min, Math.min(max, value))
}

function parseLogin(raw: unknown): KioskLoginConfig | null {
  if (raw == null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('login must be null or an object')
  }
  const login = raw as Record<string, unknown>
  return {
    enabled: reqBool(login, 'enabled'),
    username: reqString(login, 'username'),
    password: reqString(login, 'password'),
    // Optional fields default to '' (auto-detect / no pattern), matching the reference.
    userSelector: optString(login, 'userSelector'),
    passwordSelector: optString(login, 'passwordSelector'),
    submitSelector: optString(login, 'submitSelector'),
    urlPattern: optString(login, 'urlPattern'),
  }
}

function reqString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new Error(`missing required string parameter: ${key}`)
  return value
}

function optString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (value == null) return ''
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value
}

function reqBool(record: Record<string, unknown>, key: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') throw new Error(`missing required boolean parameter: ${key}`)
  return value
}

function reqNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${key} must be a finite number`)
  }
  return value
}
