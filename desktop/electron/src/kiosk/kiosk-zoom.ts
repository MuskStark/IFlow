import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Browser-style zoom for the kiosk page (pure logic + persistence — no Electron import):
 *
 *  - multiplicative steps (×1.1 in, ÷1.1 out) clamped to 25 %–500 %, reset to 100 %;
 *  - a rate gate for wheel/pinch zoom (`zoom-changed` delivers direction only, and a
 *    trackpad pinch fires it dozens of times per second — ungated ×1.1 steps would jump
 *    from 100 % to 400 % in a flick, so wheel/pinch commands coalesce to one step per
 *    window while keyboard shortcuts stay unthrottled, exactly like a browser);
 *  - the persisted zoom state file: per-origin zoom factors (keyed by kiosk id + origin),
 *    written as one small JSON document under the app's userData directory so they survive
 *    reloads, crash relaunches and app restarts. Chromium's own HostZoomMap is NOT relied
 *    on — Electron gives no guarantee it persists across restarts, so the factor is
 *    re-applied by the kiosk entry after every committed navigation.
 *
 * Zoom is window-level INPUT handling, so it lives in the shell; there is deliberately no
 * on-screen zoom indicator any more (UI-ish chrome belongs to plugins — they can render
 * their own from the `fengyu:kiosk` `zoom` events).
 */

/** Multiplicative keyboard step (Chrome-like ±10 %). */
export const ZOOM_STEP = 1.1
/** Layout zoom bounds, as factors (25 %–500 %). */
export const ZOOM_MIN = 0.25
export const ZOOM_MAX = 5
/** Factor 1 means 100 %. */
export const ZOOM_RESET = 1

/** Wheel/pinch commands coalesce to at most one step per this window. */
export const WHEEL_STEP_INTERVAL_MS = 150

export type ZoomDirection = 'in' | 'out' | 'reset'

/** Round away float drift (1.1 × 1.1 → 1.2100000000000002 → 1.21). */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

/** Clamp a factor into the supported range; non-finite input collapses to 1. */
export function clampZoom(factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return ZOOM_RESET
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, round4(factor)))
}

/**
 * The next factor for a zoom command: ×1.1 / ÷1.1 multiplicative steps, clamped;
 * 'reset' returns exactly 100 %.
 */
export function stepZoom(current: number, direction: ZoomDirection): number {
  if (direction === 'reset') return ZOOM_RESET
  const step = direction === 'in' ? ZOOM_STEP : 1 / ZOOM_STEP
  return clampZoom(current * step)
}

/**
 * Rate gate for wheel/pinch zoom commands: the first command passes immediately, then at
 * most one per interval (latest-wins behaviour falls out naturally — every accepted
 * command steps once). The clock is injectable so tests can drive it deterministically.
 */
export class ZoomWheelGate {
  private lastAt = -Infinity

  constructor(
    private readonly intervalMs: number = WHEEL_STEP_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** true when this command may step now (and consumes the window). */
  tryAcquire(): boolean {
    const at = this.now()
    if (at - this.lastAt < this.intervalMs) return false
    this.lastAt = at
    return true
  }
}

/** Stable per-site zoom key: scheme + host + port; null for anything but http(s). */
export function zoomOriginKey(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
  } catch {
    return null
  }
}

// ── persisted kiosk zoom state ──────────────────────────────────────────────────────

const STATE_VERSION = 1

export interface KioskStateFile {
  version: number
  /** kiosk id → origin → zoom factor (1 is never stored; a reset deletes the key). */
  zoom: Record<string, Record<string, number>>
}

const EMPTY_STATE: KioskStateFile = { version: STATE_VERSION, zoom: {} }

/**
 * The persisted kiosk zoom state. Reads are lazy (the file is small and hits happen once
 * per navigation/open); writes are atomic (temp file + rename) and synchronous — zoom
 * steps land at most a few times per second thanks to the wheel gate, so write-through
 * needs no debounce. Older files may still carry a `monitor` record from the removed
 * monitoring panel; unknown keys are ignored and dropped on the next write.
 */
export class KioskStateStore {
  private cached: KioskStateFile | null = null

  constructor(private readonly file: string) {}

  /** Persisted zoom factor for kiosk+origin, or null when at the default. */
  loadZoom(kioskId: string, origin: string): number | null {
    const factor = this.read().zoom[kioskId]?.[origin]
    return typeof factor === 'number' && Number.isFinite(factor) ? clampZoom(factor) : null
  }

  /** Store the factor; `null` (a reset) removes the origin so the default applies again. */
  saveZoom(kioskId: string, origin: string, factor: number | null): void {
    const state = this.read()
    const perKiosk = state.zoom[kioskId] ?? {}
    if (factor === null || factor === ZOOM_RESET) {
      delete perKiosk[origin]
    } else {
      perKiosk[origin] = clampZoom(factor)
    }
    if (Object.keys(perKiosk).length > 0) state.zoom[kioskId] = perKiosk
    else delete state.zoom[kioskId]
    this.write(state)
  }

  private read(): KioskStateFile {
    if (this.cached) return this.cached
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<KioskStateFile> | null
      if (parsed && typeof parsed === 'object') {
        this.cached = {
          version: STATE_VERSION,
          zoom: isRecord(parsed.zoom) ? parsed.zoom : {},
        }
        return this.cached
      }
    } catch {
      // Missing or unreadable file — start from the empty state (first run / corruption).
    }
    this.cached = { ...EMPTY_STATE, zoom: {} }
    return this.cached
  }

  private write(state: KioskStateFile): void {
    this.cached = state
    try {
      const dir = dirname(this.file)
      if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, this.file)
    } catch {
      // Persistence is best-effort: an unwritable location degrades to session-only state.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Where the persisted kiosk state lives by default: userData/kiosk-state.json. */
export function defaultKioskStateFile(userDataDir: string): string {
  return join(userDataDir, 'kiosk-state.json')
}

// ── overlay scale ───────────────────────────────────────────────────────────────────

/**
 * Apply the zoom-compensation transform to the exit overlay host so shell chrome keeps a
 * constant on-screen size while the page layout zooms. Called after every overlay
 * injection and zoom change. (The removed monitoring panel and zoom indicator used to
 * compensate themselves the same way; plugins rendering their own chrome can scale it from
 * the `fengyu:kiosk` `zoom` events.)
 */
export function buildOverlayScaleScript(factor: number): string {
  const transform = factor > 1.001 ? `scale(${round4(1 / factor)})` : ''
  return `(function () {
  var t = ${JSON.stringify(transform)};
  var exit = document.getElementById('fengyu-kiosk-exit-host');
  if (exit) { exit.style.transformOrigin = 'top right'; exit.style.transform = t; }
})();`
}
