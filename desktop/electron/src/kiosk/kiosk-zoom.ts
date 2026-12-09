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
 *  - the persisted zoom state file: per-origin zoom factors (keyed by kiosk id + origin)
 *    and per-kiosk monitoring-panel visibility, written as one small JSON document under
 *    the app's userData directory so both survive reloads, crash relaunches and app
 *    restarts. Chromium's own HostZoomMap is NOT relied on — Electron gives no guarantee
 *    it persists across restarts, so the factor is re-applied by the kiosk entry after
 *    every committed navigation.
 *
 * The page-side zoom indicator script is also built here (a closed shadow-DOM badge that
 * the main process pokes on every change; it fades itself after ~1.5 s and is invisible
 * otherwise). Like the exit overlay, the indicator scales itself down by the page zoom
 * factor so it keeps a constant on-screen size.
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
/** How long the zoom indicator stays visible after a change. */
export const ZOOM_INDICATOR_MS = 1_500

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

/** Display percent for a factor (1.1 → "110"). */
export function zoomPercent(factor: number): number {
  return Math.round(factor * 100)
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

// ── persisted kiosk state (zoom per origin + monitor visibility per kiosk) ─────────

const STATE_VERSION = 1

export interface KioskStateFile {
  version: number
  /** kiosk id → origin → zoom factor (1 is never stored; a reset deletes the key). */
  zoom: Record<string, Record<string, number>>
  /** kiosk id → monitoring panel visible. */
  monitor: Record<string, boolean>
}

const EMPTY_STATE: KioskStateFile = { version: STATE_VERSION, zoom: {}, monitor: {} }

/**
 * The persisted kiosk UI state. Reads are lazy (the file is small and hits happen once
 * per navigation/open); writes are atomic (temp file + rename) and synchronous — zoom
 * steps land at most a few times per second thanks to the wheel gate, so write-through
 * needs no debounce.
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

  /** Persisted monitoring-panel visibility for the kiosk; null when never toggled. */
  loadMonitorVisible(kioskId: string): boolean | null {
    const value = this.read().monitor[kioskId]
    return typeof value === 'boolean' ? value : null
  }

  saveMonitorVisible(kioskId: string, visible: boolean): void {
    const state = this.read()
    state.monitor[kioskId] = visible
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
          monitor: isRecord(parsed.monitor) ? (parsed.monitor as Record<string, boolean>) : {},
        }
        return this.cached
      }
    } catch {
      // Missing or unreadable file — start from the empty state (first run / corruption).
    }
    this.cached = { version: STATE_VERSION, zoom: {}, monitor: {} }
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

// ── page-side zoom indicator ────────────────────────────────────────────────────────

export interface KioskZoomIndicatorParams {
  /** true → Chinese copy, false → English copy. */
  zh: boolean
}

/**
 * The zoom indicator, injected once per document: a small "110 %" badge pinned to the
 * top-right (below the exit overlay), in a CLOSED shadow root so page CSS cannot restyle
 * or hide it. Invisible by default; `window.__fengyuKioskZoomHint(pct)` shows it and fades
 * it out again after ~1.5 s. `window.__fengyuKioskZoomScale(f)` compensates the page zoom
 * so the badge keeps a constant on-screen size (same contract as the exit overlay).
 */
export function buildZoomIndicatorScript(p: KioskZoomIndicatorParams): string {
  const label = p.zh ? '页面缩放' : 'Zoom'
  return `(function () {
  if (window.__fengyuKioskZoomHost) return;
  window.__fengyuKioskZoomHost = true;
  var host = document.createElement('div');
  host.id = 'fengyu-kiosk-zoom-host';
  document.documentElement.appendChild(host);
  var shadow = host.attachShadow({ mode: 'closed' });
  var style = document.createElement('style');
  style.textContent = [
    ':host{all:initial}',
    ':host{position:fixed;top:96px;right:12px;z-index:2147483647;pointer-events:none;'
      + 'transform-origin:top right;'
      + 'font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
    '#fengyu-kiosk-zoom-badge{opacity:0;visibility:hidden;transition:opacity .35s ease;'
      + 'background:rgba(17,24,39,.85);color:#fff;font-size:12px;line-height:1.4;'
      + 'padding:4px 10px;border-radius:999px;white-space:nowrap}',
    '#fengyu-kiosk-zoom-badge.show{opacity:.9;visibility:visible}',
    '#fengyu-kiosk-zoom-badge small{opacity:.7;margin-right:4px}',
  ].join('\\n');
  shadow.appendChild(style);
  var badge = document.createElement('div');
  badge.id = 'fengyu-kiosk-zoom-badge';
  var name = document.createElement('small');
  name.textContent = ${JSON.stringify(label)};
  badge.appendChild(name);
  var value = document.createElement('span');
  badge.appendChild(value);
  shadow.appendChild(badge);
  var hideTimer = null;
  window.__fengyuKioskZoomHint = function (pct) {
    if (typeof pct !== 'number' || pct <= 0) { badge.classList.remove('show'); return; }
    value.textContent = Math.round(pct) + '%';
    badge.classList.add('show');
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(function () { badge.classList.remove('show'); }, ${ZOOM_INDICATOR_MS});
  };
  window.__fengyuKioskZoomScale = function (f) {
    host.style.transform = (f && f > 1.001) ? 'scale(' + (1 / f) + ')' : '';
  };
})();`
}

/**
 * Apply the zoom-compensation transform to the exit overlay and the zoom indicator hosts
 * (both are anchored top-right). The monitoring panel compensates itself from its update
 * payload. Called after every overlay injection and zoom change so the overlays keep a
 * constant on-screen size while the page layout zooms.
 */
export function buildOverlayScaleScript(factor: number): string {
  const transform = factor > 1.001 ? `scale(${round4(1 / factor)})` : ''
  return `(function () {
  var t = ${JSON.stringify(transform)};
  var exit = document.getElementById('fengyu-kiosk-exit-host');
  if (exit) { exit.style.transformOrigin = 'top right'; exit.style.transform = t; }
  var zoom = document.getElementById('fengyu-kiosk-zoom-host');
  if (zoom) { zoom.style.transformOrigin = 'top right'; zoom.style.transform = t; }
})();`
}
