import {
  KioskGuard,
  type KioskGuardLimits,
  type KioskGuardReason,
  type KioskGuardSample,
} from './kiosk-guard'
import {
  attemptAutoLogin,
  compileLoginPattern,
  isLoginPage,
  waitUntilLeftLogin,
  type KioskLoginConfig,
} from './kiosk-autologin'
import {
  buildErrorPageUrl,
  describeLoadFailure,
  extractHost,
  KIOSK_ACTION_POLL_SCRIPT,
  type KioskFailureInfo,
} from './kiosk-error-page'
import {
  buildInjectionCssScript,
  buildKioskEventScript,
  type KioskEventDetail,
  type KioskInjection,
} from './kiosk-inject'
import {
  buildOverlayScaleScript,
  clampZoom,
  KioskStateStore,
  stepZoom,
  ZoomWheelGate,
  zoomOriginKey,
} from './kiosk-zoom'
import {
  createKioskWindow,
  isChineseLocale,
  systemLocale,
  type KioskWindowFactory,
  type KioskWindowHandle,
  type KioskZoomCommand,
  type KioskZoomSource,
} from './kiosk-window'

/** A validated kiosk_open payload. The login password lives ONLY here, in main-process memory. */
export interface KioskConfig {
  id: string
  url: string
  limits: KioskGuardLimits
  autoRelaunch: boolean
  login: KioskLoginConfig | null
  /**
   * Exit affordances for the kiosk content: the top-right shadow-DOM exit overlay injected
   * after every page load plus the Esc-held-for-2s gesture. Default true (see kiosk-ipc.ts);
   * false suppresses both — a showExit:false kiosk can only be left through kiosk_close.
   */
  showExit: boolean
  /**
   * Browser-style page zoom (Ctrl/Cmd + +/-/0, Ctrl+wheel, pinch). Absent/null defaults to
   * TRUE; false gives the customer a fixed layout: zoom keys and wheel/pinch gestures fall
   * through to the page untouched, kiosk_set_zoom is a no-op, and nothing is persisted.
   */
  allowZoom: boolean
  /**
   * EXTRA web permissions the page may use, enforced by the kiosk session's permission
   * handlers (see createKioskWindow). Validated at the kiosk-ipc layer — the only accepted
   * value today is 'fullscreen' (the default), everything else is rejected before a
   * window exists; an empty list denies every permission.
   */
  permissions: string[]
  /**
   * Persistent css/script injections (see kiosk-inject.ts) applied by the shell on every
   * real page load. Declarative: a re-applied kiosk_open REPLACES the whole set with this
   * list (in array order); imperative add/remove afterwards happens through kiosk_inject /
   * kiosk_remove_inject. Injection scripts run AT LEAST once per load (a load that settles
   * without a completion event re-arms the page chrome), so they must be idempotent.
   */
  inject: KioskInjection[]
  /**
   * TEST HOOK: create a window that CANNOT surface — no kiosk/fullscreen/always-on-top
   * posture, positioned off-screen, `show: false`, never shown (see buildKioskWindowOptions
   * in kiosk-window.ts; on macOS `kiosk: true`/`fullscreen: true` would override
   * `show: false`, so the flags are dropped entirely). Refused unless the Electron MAIN
   * process env `FENGYU_KIOSK_TEST_HIDDEN=1` is set (see kiosk-ipc.ts) — normal callers can
   * never open an invisible kiosk. Exists so automated end-to-end runs can exercise the real
   * window lifecycle without taking over the developer's screen; a hidden window that still
   * reports visible/fullscreen/kiosk is destroyed and the open FAILS with an abort error.
   */
  hidden: boolean
}

/**
 * Kiosk lifecycle state:
 *  - 'running' — the dashboard page is loaded and the memory/session guard is active;
 *  - 'stopped' — closed (or never opened / window lost without autoRelaunch);
 *  - 'restarting' — the kiosk is NOT showing its dashboard and will come back on its own:
 *    either the window is down and an autoRelaunch backoff is pending, OR the window shows
 *    the in-app load-failure error page and the entry is retrying the configured URL with
 *    backoff 5s→10s→20s→40s→60s (unbounded — a wall screen may come back after hours).
 * `lastError` carries the most recent failure (including the mapped net error of the page
 * currently on screen); a successful load clears it.
 */
export type KioskState = 'running' | 'stopped' | 'restarting'

/** A launch that survives this long resets the relaunch backoff (port of STABLE_LAUNCH_MS). */
const STABLE_LAUNCH_MS = 60_000
const MB = 1024 * 1024
/** Reload/lastError reasons are bounded, control-char-free strings shown in the plugin UI. */
const REASON_MAX_LENGTH = 120

/** Load-retry backoff: 5s, 10s, 20s, 40s, then capped at 60s — unbounded retry count. */
const RETRY_BACKOFF_BASE_MS = 5_000
const RETRY_BACKOFF_MAX_MS = 60_000
/** A load that has not finished (no did-finish-load/did-fail-load) within this time is a failure. */
const LOAD_HANG_TIMEOUT_MS = 60_000
/** Chromium net error for "a navigation aborted" (superseded/teardown) — never a real failure. */
const ERR_ABORTED = -3
/** How often the entry reads the error-page/overlay button flag from the page. */
const ACTION_POLL_INTERVAL_MS = 500

/** The outcome of one kiosk_eval round trip (the script itself never comes back here). */
interface KioskEvalOutcome {
  ok: boolean
  /** The JSON-serialisable result; null when undefined or when the eval failed. */
  value: unknown
  /** Sanitised failure detail ('' on success) — never the script text. */
  error: string
}

/**
 * One kiosk (one id): its config (holding the password), its optional window and guard, and
 * the crash/relaunch + load-retry state machines. Created only through {@link KioskManager},
 * one per id.
 *
 * Lifecycle: launch() → 'running'; the window's closed event (user close, crash) either
 * relaunches with backoff 2s→60s ('restarting', when autoRelaunch) or lands 'stopped'.
 * Guard reloads never touch the window itself — only the page reloads, so cookies and the
 * signed-in session survive every recovery path (same design as the reference KioskSession).
 *
 * Load failures never destroy the window: the entry swaps the blank view for the in-app
 * error page (data: URL, see kiosk-error-page.ts), pauses the guard, and retries the
 * configured URL with unbounded backoff until one load succeeds (which resets the backoff,
 * resumes the guard and clears lastError). The error page and the exit overlay both talk
 * back through `window.__fengyuKioskAction` ('retry' | 'exit'), which the entry polls with
 * executeJavaScript and clears — no privileged bridge into the sandboxed page.
 *
 * Page chrome is (re)armed after every real page load: the exit overlay (showExit), the
 * persistent injections (config.inject plus later kiosk_inject additions, in order), and
 * the zoom-compensation transform. The shell never injects a monitoring panel or zoom
 * indicator — UI features belong to plugins, driven through the `fengyu:kiosk` events
 * (see kiosk-inject.ts for the exact event contract).
 */
export class KioskEntry {
  state: KioskState = 'stopped'
  config: KioskConfig
  private handle: KioskWindowHandle | null = null
  private guard: KioskGuard | null = null
  /** Set by close()/teardown so the closed handler never relaunches past an explicit stop. */
  private closing = false
  private relaunchTimer: ReturnType<typeof setTimeout> | null = null
  private relaunchBackoff = 0
  private launchStartedAt = 0
  private sessionStartedAt = 0
  /** Epoch ms of the last reload (guard, manual, crash); null = never reloaded. */
  private lastReloadAt: number | null = null
  private reloadCount = 0
  private lastReloadReason = ''
  private lastError = ''
  private heapUsedMb = 0
  private nodes = 0
  /** Epoch ms of the last successful guard metrics sample; null = never sampled. */
  private lastSampledAt: number | null = null
  /** When this kiosk was started (kiosk_open) — the base of kiosk_status.uptimeSeconds. */
  private readonly openedAt = Date.now()
  /** Persistent injections in application order; replaced wholesale by kiosk_open.inject. */
  private injections: KioskInjection[]
  private loggedIn: 'yes' | 'no' | 'unknown' = 'unknown'
  /** Set once an auto-login submit succeeded; a later navigation then reports 'yes'. */
  private submittedLogin = false
  /** At most one auto-login attempt per page load; reset on each new load event. */
  private loginAttemptedForLoad = false
  private loginAttemptRunning = false
  /** The in-app error page is on screen; the guard is paused and the entry is retrying. */
  private showingErrorPage = false
  /** Load-retry backoff exponent (0 → 5s, 1 → 10s, …); reset by every successful load. */
  private retryBackoff = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private hangTimer: ReturnType<typeof setTimeout> | null = null
  /** Releases the loadTracked() race when the hang timer fires during a pending load. */
  private hangWaiter: (() => void) | null = null
  private actionPollTimer: ReturnType<typeof setInterval> | null = null
  /** A retry navigation is on the wire — extra 'retry' flags must not stack navigations. */
  private retryInFlight = false
  /**
   * lastError currently holds an UNRECOVERED load-failure-loop error (error page up or retry
   * pending) — the next successful dashboard load may clear it. Other errors (crash, login)
   * deliberately survive recoveries so an operator still sees that the wall screen crashed.
   */
  private failureErrorActive = false

  // ── browser-style zoom ──────────────────────────────────────────────────────
  /** Layout zoom factor currently applied (1 = 100 %); reported as kiosk_status.zoomFactor. */
  private currentZoom = 1
  /** Rate gate for wheel/pinch zoom commands (keyboard steps stay unthrottled). */
  private readonly zoomWheelGate = new ZoomWheelGate()

  constructor(
    config: KioskConfig,
    private readonly createWindow: KioskWindowFactory,
    /** Invoked for BOTH overlay/Esc exits; KioskManager wires it to close(id) for kiosk_close parity. */
    private readonly onUserExit: () => void = () => this.close(),
    private readonly locale: () => string = systemLocale,
    /**
     * Persisted per-origin zoom factors (a small JSON under the app's userData, see
     * kiosk-zoom.ts). null (tests) degrades to session-only state: zoom resets with each
     * launch.
     */
    private readonly store: KioskStateStore | null = null,
  ) {
    this.config = config
    this.injections = [...config.inject]
  }

  /** Re-read after launch()/reapply(): TS cannot narrow a field mutated across awaits. */
  currentState(): KioskState {
    return this.state
  }

  /** Create the window, attach lifecycle handlers, navigate, start the guard. */
  async launch(): Promise<void> {
    this.clearRelaunchTimer()
    // A fresh window starts a fresh failure/retry sequence; drop any timers of the previous one.
    this.clearRetryTimer()
    this.disarmHangTimer()
    this.stopActionPoll()
    this.retryInFlight = false
    this.showingErrorPage = false
    this.retryBackoff = 0
    this.failureErrorActive = false
    this.closing = false
    this.setState('restarting')
    let handle: KioskWindowHandle
    try {
      handle = this.createWindow(this.config.id, this.config.hidden, this.config.permissions)
    } catch (e) {
      this.lastError = `window creation failed: ${safeMessage(e)}`
      if (this.config.autoRelaunch) {
        this.setState('restarting')
        this.scheduleRelaunch()
      } else {
        this.setState('stopped')
      }
      return
    }
    this.handle = handle
    handle.onDidLoad(() => void this.afterLoad(handle))
    handle.onDidFailLoad((info) => this.onLoadFailed(handle, info))
    handle.onDidNavigate((url) => {
      this.onDidNavigateUrl(handle, url)
      // Committed navigation: re-apply the persisted per-origin zoom BEFORE first paint
      // (did-navigate precedes the first frame of the new document).
      this.applyZoomForUrl(url)
    })
    handle.onRenderGone((reason) => this.onRenderGone(reason))
    handle.onClosed(() => this.onClosed())
    handle.setEscapeHoldEnabled(this.config.showExit)
    handle.onEscapeHold(() => this.requestExit())
    handle.setZoomEnabled(this.zoomAllowed())
    handle.onZoomCommand((direction, source) => this.onZoomCommand(direction, source))
    this.currentZoom = 1 // the persisted factor is re-applied by applyZoomForUrl on did-navigate
    // Listens for the exit-overlay 'exit' flag while running and the error page's
    // 'retry'/'exit' flags while failing; polls are no-ops unless one of the two applies.
    this.startActionPoll()
    const outcome = await this.loadTracked(handle, this.config.url)
    if (this.closing || this.handle !== handle) {
      // close() raced the load: make sure a window created mid-close cannot leak.
      handle.destroy()
      return
    }
    if (outcome.kind !== 'hang' && !this.showingErrorPage) {
      // did-finish-load usually ran afterLoad already; this is the safety net for loads that
      // settle without a completion event. A bare rejection (ERR_ABORTED) means the page was
      // superseded — the old 'running' semantics are kept for it, minus the error clearing.
      this.noteSuccessfulLoad(outcome.kind === 'ok')
      this.launchStartedAt = Date.now()
    }
  }

  /** Overlay + action poll (re)armed after a successful load. Idempotent per document. */
  private armExitAffordances(): void {
    if (!this.config.showExit) return
    void this.handle?.injectExitOverlay().catch(() => { /* page navigated on; next load re-injects */ })
    this.startActionPoll() // the overlay's exit button needs a listener again
  }

  /**
   * All page chrome (re)armed after a successful load, in order: the `fengyu:kiosk` 'load'
   * event (which also installs the replay bootstrap, see kiosk-inject.ts), the exit overlay
   * + action poll, the persistent injections, and finally the zoom compensation transform
   * that keeps the overlay at a constant on-screen size.
   */
  private armPageChrome(): void {
    const handle = this.handle
    if (!handle || handle.isDestroyed()) return
    this.dispatchKioskEvent({ type: 'load' })
    this.armExitAffordances()
    this.applyInjections(handle)
    void this.applyOverlayScale()
  }

  // ── generic injection + event channel (see kiosk-inject.ts) ─────────────────

  /** Dispatch one `fengyu:kiosk` DOM event into the live page (bootstrap rides along). */
  private dispatchKioskEvent(detail: KioskEventDetail): void {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return
    void handle.evaluate(buildKioskEventScript(detail)).catch(() => { /* document gone */ })
  }

  /** Change the lifecycle state and report it to the page (when one is live). */
  private setState(next: KioskState): void {
    if (this.state === next) return
    this.state = next
    this.dispatchKioskEvent({ type: 'state', state: next })
  }

  /**
   * Run every persistent injection into the CURRENT document, in registry order (the
   * kiosk_open.inject order, with later kiosk_inject additions appended and replacements
   * keeping their position). css and script are two INDEPENDENT fire-and-forget evaluates
   * so a syntactically broken script cannot keep its own css (or another item) from applying.
   */
  private applyInjections(handle: KioskWindowHandle): void {
    for (const injection of this.injections) {
      this.applyInjectionNow(handle, injection)
    }
  }

  /** css and script of one injection, as two independent evaluates. */
  private applyInjectionNow(handle: KioskWindowHandle, injection: KioskInjection): void {
    if (injection.css) {
      void handle.evaluate(buildInjectionCssScript(injection.name, injection.css))
        .catch(() => { /* document gone/navigating */ })
    }
    if (injection.script) {
      void handle.evaluate(injection.script).catch(() => { /* document gone/navigating */ })
    }
  }

  /**
   * Add or replace one persistent injection (kiosk_inject). Replacing keeps the original
   * position in the application order. When a real page is currently loaded the injection
   * is applied immediately; on the error page (or without a window) it is only stored and
   * applies with the next real load.
   */
  addInjection(injection: KioskInjection): 'applied' | 'stored' {
    const existing = this.injections.findIndex((item) => item.name === injection.name)
    if (existing >= 0) this.injections[existing] = injection
    else this.injections.push(injection)
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing || this.showingErrorPage) return 'stored'
    this.applyInjectionNow(handle, injection)
    return 'applied'
  }

  /** Remove one persistent injection (kiosk_remove_inject); false when the name is unknown. */
  removeInjection(name: string): boolean {
    const existing = this.injections.findIndex((item) => item.name === name)
    if (existing < 0) return false
    this.injections.splice(existing, 1)
    // Already-applied css/script of a removed injection dies with its document; the style
    // element can go immediately when a real page is live.
    const handle = this.handle
    if (handle && !handle.isDestroyed() && !this.closing && !this.showingErrorPage) {
      void handle.evaluate(buildInjectionCssScript(name, '')).catch(() => { /* document gone */ })
    }
    return true
  }

  /** Injection names in application order — the `inject` field of kiosk_status. */
  injectionNames(): string[] {
    return this.injections.map((item) => item.name)
  }

  // ── generic ops ─────────────────────────────────────────────────────────────

  /**
   * kiosk_navigate: load a new URL in the live window AND make it the configured target,
   * so the retry/reload loops and a later re-open aim at the new page. On the error page a
   * navigate IS the way out: the error page is dropped first, like a retry toward the new
   * URL. Returns a human note ('' when there is no live window).
   */
  async navigate(url: string): Promise<string> {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return ''
    this.config.url = url
    // Drive it like a retry toward the new URL: drop the error page first, then navigate.
    // Hang-guarded so a non-responding server cannot pin the serialized bridge op queue.
    this.clearRetryTimer()
    this.stopActionPoll()
    this.showingErrorPage = false
    this.retryInFlight = true
    const outcome = await this.loadTracked(handle, url)
    this.retryInFlight = false
    if (outcome.kind === 'ok' && !this.showingErrorPage) {
      this.armPageChrome()
      this.noteSuccessfulLoad(true)
      return `navigated to ${url}`
    }
    if (outcome.kind === 'hang') return 'the new page is still loading; failures retry automatically'
    // A network failure already went through onLoadFailed (error page + retry, aimed at the
    // new URL); a bare rejection is only recorded.
    if (!this.showingErrorPage) this.lastError = `navigation failed: ${safeMessage(outcome.error)}`
    return `navigation failed: ${safeMessage(outcome.error)}`
  }

  /**
   * kiosk_eval: run a script in the page's main world (user gesture) and return the
   * JSON-serialisable result. The script text never appears in the outcome — failures carry
   * a sanitised, field-level detail only.
   */
  async evalScript(script: string, timeoutMs: number): Promise<KioskEvalOutcome> {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) {
      return { ok: false, value: null, error: 'no live page' }
    }
    let result: unknown
    try {
      result = await evalWithTimeout(handle.evaluate(script, true), timeoutMs)
    } catch (e) {
      if (isTimeoutMarker(e)) {
        return { ok: false, value: null, error: `timed out after ${Math.round(timeoutMs / 1000)} s` }
      }
      return { ok: false, value: null, error: `the page rejected the script: ${safeMessage(e)}` }
    }
    // The bridge serialises every envelope with JSON.stringify, so non-serialisable results
    // (functions, BigInt, cycles) are refused HERE with a field-level error instead of
    // blowing up the transport.
    if (result === undefined) return { ok: true, value: null, error: '' }
    try {
      return { ok: true, value: JSON.parse(JSON.stringify(result)), error: '' }
    } catch {
      return { ok: false, value: null, error: 'the result is not JSON-serialisable' }
    }
  }

  /**
   * kiosk_set_zoom: apply an explicit factor (clamped 25 %–500 %), persist it per origin
   * exactly like a keyboard step, and report it through the `fengyu:kiosk` zoom event. A
   * no-op (with a note) for fixed-layout kiosks; '' when there is no live window.
   */
  setZoom(factor: number): string {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return ''
    if (!this.zoomAllowed()) return 'zoom is disabled for this kiosk (allowZoom: false)'
    this.applyZoomEverywhere(clampZoom(factor))
    const pct = Math.round(clampZoom(factor) * 100)
    return `zoom set to ${pct}%`
  }

  // ── browser-style zoom ──────────────────────────────────────────────────────

  /** allowZoom defaults to true; only an explicit false gives a fixed layout. */
  private zoomAllowed(): boolean {
    return this.config.allowZoom !== false
  }

  /**
   * A zoom shortcut arrived (keys unthrottled; wheel/pinch coalesced by the gate so a
   * flick does not jump several steps per gesture event). Steps, persists per origin,
   * applies, and reports the new factor through the event channel.
   */
  private onZoomCommand(direction: KioskZoomCommand, source: KioskZoomSource): void {
    if (!this.zoomAllowed()) return
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return
    if (source === 'wheel' && !this.zoomWheelGate.tryAcquire()) return
    this.applyZoomEverywhere(stepZoom(this.currentZoom, direction))
  }

  /**
   * Apply a factor everywhere at once: the page layout zoom, the per-origin persistence
   * (a reset DELETES the stored origin so defaults apply again), the `fengyu:kiosk` zoom
   * event and the overlay compensation. `persist: false` only when zoom is being
   * force-disabled or applied to a non-persistable document.
   */
  private applyZoomEverywhere(factor: number, opts: { persist?: boolean } = {}): void {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return
    this.currentZoom = factor
    try {
      handle.applyZoom(factor)
    } catch {
      return // window died mid-step; the next navigation re-applies from the store
    }
    const origin = zoomOriginKey(handle.url())
    if (origin && opts.persist !== false) {
      this.store?.saveZoom(this.config.id, origin, factor === 1 ? null : factor)
    }
    this.dispatchKioskEvent({ type: 'zoom', factor })
    void this.applyOverlayScale()
  }

  /**
   * Re-apply the persisted zoom after a committed navigation (reload, guard reload,
   * relaunch, url switch). Non-web documents (our data: error page) always render at
   * 100 % — zoom is a per-site setting, and the error page is shared chrome.
   */
  private applyZoomForUrl(url: string): void {
    if (!this.zoomAllowed() || this.closing) {
      this.currentZoom = 1
      return
    }
    const origin = zoomOriginKey(url)
    if (origin === null) {
      this.applyZoomEverywhere(1, { persist: false })
      return
    }
    const factor = this.store?.loadZoom(this.config.id, origin) ?? 1
    this.applyZoomEverywhere(factor, { persist: false })
  }

  /** Keep the exit overlay (top-right chrome) at a constant screen size. */
  private async applyOverlayScale(): Promise<void> {
    const handle = this.handle
    if (!handle || handle.isDestroyed()) return
    try {
      await handle.evaluate(buildOverlayScaleScript(this.currentZoom))
    } catch {
      // The document may be navigating; the next load/zoom re-applies.
    }
  }

  /**
   * Apply a new kiosk_open payload to an existing entry, in place. Covers both a running
   * kiosk and one that is 'restarting' with a LIVE window (error page + retry loop): a URL
   * switch navigates the existing window directly instead of spawning a second one.
   *
   * `permissions` are baked into the live window's session permission handlers at creation
   * (createKioskWindow closes over the allowlist) and cannot be swapped in place. A changed
   * list on a LIVE window is therefore IGNORED: the entry keeps the EFFECTIVE allowlist (so
   * kiosk_status reports what is really enforced) and the note tells the caller the change
   * lands on the next kiosk start. A window-less entry (restarting without a window, or
   * stopped) accepts the new list — the next launch() passes it to the factory.
   */
  async reapply(next: KioskConfig): Promise<string> {
    const previousUrl = this.config.url
    const previousAllowZoom = this.zoomAllowed()
    const handle = this.handle
    const liveWindow = (this.state === 'running' || this.showingErrorPage) && handle != null && !handle.isDestroyed()
    // permissions deferred to the next start when the window is live and the list changed.
    let deferredPermissionsNote = ''
    if (liveWindow && !samePermissions(this.config.permissions, next.permissions)) {
      next = { ...next, permissions: [...this.config.permissions] }
      deferredPermissionsNote = 'the requested permissions change takes effect on the next kiosk start'
    }
    this.config = next // replaces the login object wholesale — the old password is dropped
    this.injections = [...next.inject] // declarative: the open payload owns the injection set
    this.guard?.updateLimits(next.limits)
    const joinNotes = (note: string): string =>
      deferredPermissionsNote ? (note ? `${note}; ${deferredPermissionsNote}` : deferredPermissionsNote) : note
    if (liveWindow && handle) {
      handle.setEscapeHoldEnabled(next.showExit)
      if (previousAllowZoom !== this.zoomAllowed()) {
        handle.setZoomEnabled(this.zoomAllowed())
        if (!this.zoomAllowed()) {
          // Fixed layout demanded mid-flight: drop the applied zoom (stored per-origin
          // factors are kept, so re-enabling restores them on the next navigation).
          this.currentZoom = 1
          try { handle.applyZoom(1) } catch { /* window dying */ }
          void this.applyOverlayScale()
        }
      }
      if (next.url !== previousUrl) {
        this.clearRetryTimer()
        this.stopActionPoll()
        this.showingErrorPage = false
        this.retryInFlight = true
        const outcome = await this.loadTracked(handle, next.url)
        this.retryInFlight = false
        if (outcome.kind === 'ok' && !this.showingErrorPage) {
          this.armPageChrome()
          this.noteSuccessfulLoad(true)
          return joinNotes(`navigated to ${next.url}`)
        }
        if (outcome.kind === 'hang') return joinNotes('the new page is still loading; failures retry automatically')
        // A network failure already went through onLoadFailed (error page + retry).
        if (!this.showingErrorPage) this.lastError = `navigation failed: ${safeMessage(outcome.error)}`
        return joinNotes(`navigation failed: ${safeMessage(outcome.error)}`)
      }
      // Same URL: re-arm the chrome so new injections land on the current document too.
      this.armPageChrome()
      return joinNotes('')
    }
    if (this.state === 'restarting') {
      // Window is GONE (crash/relaunch backoff): the pending backoff is replaced by an
      // immediate relaunch with the new config (which carries the new permissions).
      await this.launch()
      return 'relaunched'
    }
    return ''
  }

  /** Immediate reload (guard threshold or kiosk_reload); false when there is no live page. */
  reloadNow(reason: string): boolean {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return false
    // On the error page a "reload" is the natural operator intent: retry the dashboard now.
    if (this.showingErrorPage) {
      this.retryNow()
      return true
    }
    if (this.state !== 'running') return false
    try {
      handle.reload()
    } catch {
      return false
    }
    this.reloadCount += 1
    const sanitized = sanitizeReason(reason)
    this.lastReloadReason = sanitized
    this.lastReloadAt = Date.now()
    this.dispatchKioskEvent({ type: 'reload', reason: sanitized })
    return true
  }

  /** Explicit stop: destroy the window, stop all timers, drop the password. Idempotent. */
  close(): void {
    this.closing = true
    this.clearRelaunchTimer()
    this.clearRetryTimer()
    this.disarmHangTimer()
    this.stopActionPoll()
    this.guard?.stop()
    this.guard = null
    this.dropSecrets()
    const handle = this.handle
    this.handle = null
    if (handle) handle.destroy() // fires onClosed → sees `closing` → stays 'stopped'
    this.setState('stopped')
  }

  /** True when a window exists and is showing the error page / retrying (kiosk_open reporting). */
  hasLiveWindow(): boolean {
    return this.handle != null && !this.handle.isDestroyed()
  }

  status(): Record<string, unknown> {
    const handle = this.handle
    const live = this.state === 'running' && handle != null && !handle.isDestroyed()
    return redactFields({
      success: true,
      state: this.state,
      url: live ? handle!.url() : '',
      title: live ? handle!.title() : '',
      loggedIn: this.state === 'stopped' ? 'unknown' : this.loggedIn,
      reloadCount: this.reloadCount,
      lastReloadReason: this.lastReloadReason,
      heapUsedMb: this.state === 'stopped' ? 0 : this.heapUsedMb,
      // The ENFORCED guard limits — the fleet/console status views render usage against
      // them (fleet-protocol.md §2.2 kiosk block: heapLimitMb/nodeLimit).
      heapLimitMb: this.config.limits?.heapLimitMb ?? null,
      nodes: this.state === 'stopped' ? 0 : this.nodes,
      nodeLimit: this.config.limits?.nodeLimit ?? null,
      // Effective layout zoom of the page content (1 = 100 %); fixed-layout kiosks report 1.
      zoomFactor: this.zoomAllowed() ? this.currentZoom : 1,
      // Seconds since the kiosk was started (kiosk_open); a stop resets nothing — the
      // entry is removed from the registry on close and the snapshot reports zeros.
      uptimeSeconds: Math.max(0, Math.round((Date.now() - this.openedAt) / 1000)),
      // Epoch ms of the last reload / last guard metrics sample; null = never.
      lastReloadAt: this.lastReloadAt,
      sampledAt: this.lastSampledAt,
      // The entry's EXTRA web-permission allowlist and the persistent injection names.
      permissions: [...this.config.permissions],
      inject: this.injectionNames(),
      lastError: this.lastError,
      summary: `kiosk ${this.config.id} is ${this.state}`,
    }, this.config.login?.password)
  }

  // ── guard ───────────────────────────────────────────────────────────────────

  private startGuard(): void {
    this.guard?.stop()
    this.guard = new KioskGuard(
      {
        sample: () => this.samplePage(),
        reload: (reason: KioskGuardReason) => { this.reloadNow(reason) },
        context: () => ({
          now: Date.now(),
          sessionStartedAt: this.sessionStartedAt,
          lastReloadAt: this.lastReloadAt ?? 0,
        }),
      },
      this.config.limits,
      { onTick: () => this.noteTick() },
    )
    this.guard.start()
  }

  /** A launch that stayed up this long is stable — restart the relaunch backoff. */
  private noteTick(): void {
    if (this.launchStartedAt > 0 && Date.now() - this.launchStartedAt > STABLE_LAUNCH_MS) {
      this.relaunchBackoff = 0
    }
  }

  /**
   * One guard sample. Heap metric: the page's own JS heap (`performance.memory.usedJSHeapSize`
   * — Chromium serves it to pages in Electron) when exposed, else the renderer process
   * working set (matched by OS pid in `app.getAppMetrics()`) as a fallback. Node metric:
   * `document.querySelectorAll('*').length`. Any page error (navigating frame, crashed
   * renderer) yields null and the tick is skipped.
   */
  private async samplePage(): Promise<KioskGuardSample | null> {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing || this.state !== 'running') return null
    try {
      const info = await handle.evaluate<{
        heap: number | null
        nodes: number
        href: string
      }>(`({
        heap: (window.performance && performance.memory && Number.isFinite(performance.memory.usedJSHeapSize))
          ? performance.memory.usedJSHeapSize : null,
        nodes: document.querySelectorAll('*').length,
        href: location.href,
      })`)
      const heapUsedMb = info && info.heap != null
        ? Number(info.heap) / MB
        : await this.processHeapFallback()
      this.heapUsedMb = Number.isFinite(heapUsedMb) ? Math.max(0, Math.round(heapUsedMb)) : 0
      this.nodes = info && Number.isFinite(info.nodes) ? info.nodes : 0
      const href = info && typeof info.href === 'string' && info.href ? info.href : handle.url()
      this.observeLoginState(href)
      this.lastSampledAt = Date.now()
      return { heapUsedMb: this.heapUsedMb, nodes: this.nodes }
    } catch {
      return null
    }
  }

  private async processHeapFallback(): Promise<number> {
    try {
      const fallback = await this.handle?.processHeapUsedMb()
      return typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : 0
    } catch {
      return 0
    }
  }

  /**
   * Contract for `loggedIn`: 'no' while the observed URL matches the login pattern; 'yes'
   * once a submit succeeded and the observed URL is away from it (a late navigation after
   * the submit still lands here); 'unknown' when neither is observable.
   */
  private observeLoginState(url: string): void {
    const pattern = compileLoginPattern(this.config.login?.urlPattern ?? '')
    if (isLoginPage(url, pattern)) {
      this.loggedIn = 'no'
    } else {
      this.loggedIn = this.submittedLogin ? 'yes' : 'unknown'
    }
  }

  // ── auto-login ──────────────────────────────────────────────────────────────

  /**
   * A real page load succeeded (did-finish-load, or a load that settled without one): reset
   * the retry backoff, clear the error, resume the guard, and re-arm the exit overlay.
   * Called for EVERY completed main-frame load — after a failure recovery it also restarts
   * the session timer with the page that just came up (it counts page age, not kiosk age).
   */
  private noteSuccessfulLoad(clearError: boolean): void {
    this.disarmHangTimer()
    this.clearRetryTimer()
    this.retryInFlight = false
    this.retryBackoff = 0
    if (clearError && this.failureErrorActive) {
      this.lastError = ''
      this.failureErrorActive = false
    }
    if (this.state !== 'running') {
      this.setState('running')
      this.sessionStartedAt = Date.now()
      this.startGuard()
    }
  }

  private async afterLoad(handle: KioskWindowHandle): Promise<void> {
    if (this.handle !== handle || this.closing) return
    // The error page's own load is not a dashboard recovery — the retry path decides that.
    if (this.showingErrorPage) return
    // Each main-frame load gets one auto-login opportunity.
    this.loginAttemptedForLoad = false
    // Chrome first: the `fengyu:kiosk` load event fires (inside armPageChrome's event
    // dispatch) BEFORE the persistent injections of this load run.
    this.armPageChrome()
    this.noteSuccessfulLoad(true)
    const url = handle.url()
    this.observeLoginState(url)
    const login = this.config.login
    if (!login || !login.enabled || !login.username || !login.password) return
    const pattern = compileLoginPattern(login.urlPattern)
    if (!isLoginPage(url, pattern)) return
    if (this.loginAttemptedForLoad || this.loginAttemptRunning) return
    this.loginAttemptedForLoad = true
    this.loginAttemptRunning = true
    try {
      const outcome = await attemptAutoLogin(handle, login)
      if (!outcome.submitted) {
        this.lastError = `automatic login failed: ${outcome.detail}`
        return
      }
      // A submit went through; once the page is away from the login pattern we report 'yes'.
      this.submittedLogin = true
      if (!(await waitUntilLeftLogin(handle, pattern))) {
        this.lastError = 'automatic login failed: the page stayed on the login page'
        return
      }
      this.observeLoginState(handle.url())
      // After a sign-in the system often lands on its home page; bring the dashboard back.
      const dashboard = this.config.url
      if (!isLoginPage(dashboard, pattern) && stripFragment(handle.url()) !== stripFragment(dashboard)) {
        await handle.load(dashboard)
      }
    } catch {
      // Auto-login is best-effort; never let it break the kiosk loop.
    } finally {
      this.loginAttemptRunning = false
    }
  }

  // ── load failure / retry ────────────────────────────────────────────────────

  /**
   * did-fail-load for the MAIN frame (subframes render their own broken content; ERR_ABORTED
   * is a superseded/teardown navigation, not a failure): swap in the error page and start
   * the retry loop. 4xx/5xx documents that RENDER are did-finish-load — deliberately not
   * intercepted, the dashboard's own error page is more informative than ours.
   */
  private onLoadFailed(handle: KioskWindowHandle, info: { errorCode: number; description: string; isMainFrame: boolean }): void {
    if (this.handle !== handle || this.closing) return
    if (!info.isMainFrame || info.errorCode === ERR_ABORTED) return
    if (this.showingErrorPage) return // our own error page failed; the retry timer still runs
    const failure = describeLoadFailure(info.description, info.errorCode)
    this.enterFailureState(failure, `load failed: ${failure.code || safeMessage(info.description)}`)
  }

  /** A main-frame navigation committed to a non-http(s) URL — blocked from rendering. */
  private onDidNavigateUrl(handle: KioskWindowHandle, url: string): void {
    if (this.handle !== handle || this.closing) return
    if (this.showingErrorPage) return // our own data: error page
    if (/^https?:/i.test(url) || url.startsWith('data:')) return
    this.enterFailureState(
      { key: 'generic', code: safeMessage(url) },
      'navigation to a non-web address was blocked',
    )
  }

  /**
   * Enter the failure state: pause the guard, show the in-app error page (a data: URL load
   * from the MAIN process — will-navigate never fires for it), schedule the next retry with
   * backoff, and poll the page's action flag so Retry / Exit work immediately.
   */
  private enterFailureState(failure: KioskFailureInfo, detail: string): void {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) return
    this.disarmHangTimer()
    this.clearRetryTimer()
    this.retryInFlight = false
    this.showingErrorPage = true
    this.guard?.stop() // paused while the dashboard is down; resumed by the next real load
    this.heapUsedMb = 0
    this.nodes = 0
    this.lastError = sanitizeReason(detail)
    this.failureErrorActive = true
    this.setState('restarting')
    const delayMs = this.retryDelayMs()
    this.retryBackoff += 1
    void handle.load(buildErrorPageUrl({
      host: extractHost(this.config.url),
      reasonKey: failure.key,
      code: failure.code,
      retrySeconds: Math.round(delayMs / 1000),
      zh: isChineseLocale(this.locale()),
    })).catch(() => { /* the window may be dying; the retry timer still runs */ })
    this.scheduleRetry(delayMs)
    this.startActionPoll()
  }

  /** Backoff 5s → 10s → 20s → 40s, capped at 60s; retried forever (a wall screen may recover). */
  private retryDelayMs(): number {
    return Math.min(RETRY_BACKOFF_MAX_MS, RETRY_BACKOFF_BASE_MS * 2 ** Math.min(this.retryBackoff, 10))
  }

  private scheduleRetry(delayMs: number): void {
    this.clearRetryTimer()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.retryNow()
    }, delayMs)
  }

  /** Navigate back to the configured URL now (backoff timer, Retry button or kiosk_reload). */
  private retryNow(): void {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing || this.state !== 'restarting') return
    if (this.retryInFlight) return // a retry load is already on the wire
    this.clearRetryTimer()
    this.stopActionPoll()
    this.showingErrorPage = false
    this.retryInFlight = true
    void (async () => {
      const outcome = await this.loadTracked(handle, this.config.url)
      // did-finish-load usually ran afterLoad (success) or did-fail-load ran enterFailureState
      // already; this branch only prevents a retry that settles without either event from
      // leaving the entry in limbo (state 'restarting', no error page, no retry scheduled).
      if (outcome.kind === 'ok' && !this.showingErrorPage && !this.closing && this.handle === handle) {
        this.armPageChrome()
        this.noteSuccessfulLoad(true)
      }
    })()
  }

  /** No did-finish-load/did-fail-load within LOAD_HANG_TIMEOUT_MS — treat as a failure. */
  private armHangTimer(): void {
    this.disarmHangTimer()
    this.hangTimer = setTimeout(() => {
      this.hangTimer = null
      if (this.closing || this.showingErrorPage) return
      const handle = this.handle
      if (!handle || handle.isDestroyed()) return
      this.retryInFlight = false
      this.enterFailureState(
        { key: 'timeout', code: 'ERR_LOAD_TIMED_OUT' },
        `load timed out: no completion within ${LOAD_HANG_TIMEOUT_MS / 1000} s`,
      )
      this.hangWaiter?.() // release a loadTracked() awaiter pinned on the hung load
    }, LOAD_HANG_TIMEOUT_MS)
  }

  private disarmHangTimer(): void {
    if (this.hangTimer !== null) {
      clearTimeout(this.hangTimer)
      this.hangTimer = null
    }
  }

  /**
   * loadURL raced against the hang window: resolves 'ok'/'failed' when the load settles and
   * 'hang' when LOAD_HANG_TIMEOUT_MS passes first. Without the race, a non-responding server
   * would pin this awaited call — and with it the bridge's serialized op queue — for the
   * full Chromium socket timeout (minutes); with it the hang timer fails the load over to
   * the error page at 60s while the caller gets an honest answer immediately.
   */
  private loadTracked(handle: KioskWindowHandle, url: string): Promise<{ kind: 'ok' | 'failed' | 'hang'; error?: unknown }> {
    this.armHangTimer()
    return new Promise((resolve) => {
      const settle = (kind: 'ok' | 'failed' | 'hang', error?: unknown): void => {
        this.hangWaiter = null
        resolve({ kind, error })
      }
      void handle.load(url).then(
        () => settle('ok'),
        (error: unknown) => {
          // Network failures already went through onLoadFailed (error page + retry); only a
          // bare rejection without a failure event (ERR_ABORTED, teardown) is recorded here.
          if (!this.closing && this.handle === handle && !this.showingErrorPage) {
            this.lastError = `navigation failed: ${safeMessage(error)}`
          }
          settle('failed', error)
        },
      )
      this.hangWaiter = () => settle('hang')
    })
  }

  private startActionPoll(): void {
    if (this.actionPollTimer !== null) return
    this.actionPollTimer = setInterval(() => { void this.pollAction() }, ACTION_POLL_INTERVAL_MS)
  }

  private stopActionPoll(): void {
    if (this.actionPollTimer !== null) {
      clearInterval(this.actionPollTimer)
      this.actionPollTimer = null
    }
  }

  /**
   * Read-and-clear the error page / exit overlay button flag. Runs while the error page is
   * up (retry/exit) and, when showExit is on, also while the dashboard is running (exit).
   * A 'retry' from a RUNNING page is ignored — only the failure state can trigger retries,
   * so a hostile dashboard cannot force reload loops. 'exit' is honored in any state.
   */
  private async pollAction(): Promise<void> {
    const handle = this.handle
    if (!handle || handle.isDestroyed() || this.closing) {
      this.stopActionPoll()
      return
    }
    if (!this.showingErrorPage && !this.config.showExit) return
    try {
      const action = await handle.evaluate<string | null>(KIOSK_ACTION_POLL_SCRIPT)
      if (action === 'exit') this.requestExit()
      else if (action === 'retry' && this.state === 'restarting') this.retryNow()
    } catch {
      // The frame is navigating or gone; keep polling — the next document sets its own flag.
    }
  }

  /** Exit through the manager's close(id) — byte-for-byte the kiosk_close cleanup. */
  private requestExit(): void {
    this.onUserExit()
  }

  // ── crash / relaunch ────────────────────────────────────────────────────────

  private onRenderGone(reason: string): void {
    if (this.closing || this.state !== 'running' || !this.handle) return
    this.lastError = `renderer gone (${sanitizeReason(reason)}); recovering`
    // Reload first — it starts a fresh renderer. If the window itself died, the closed
    // handler takes over (relaunch path), so no failure loop is possible from here.
    if (!this.handle.isDestroyed()) this.reloadNow('crash')
  }

  private onClosed(): void {
    this.handle = null
    this.guard?.stop()
    this.guard = null
    this.heapUsedMb = 0
    this.nodes = 0
    this.loggedIn = 'unknown'
    this.clearRelaunchTimer()
    this.clearRetryTimer()
    this.disarmHangTimer()
    this.stopActionPoll()
    this.currentZoom = 1 // re-applied from the store when the relaunched window navigates
    // A fresh window starts a fresh retry sequence (the window-relaunch backoff takes over).
    this.retryInFlight = false
    this.showingErrorPage = false
    this.retryBackoff = 0
    if (this.closing) {
      this.state = 'stopped'
      return
    }
    if (this.config.autoRelaunch) {
      this.state = 'restarting'
      this.lastError = 'kiosk window closed unexpectedly; relaunching'
      this.scheduleRelaunch()
    } else {
      this.state = 'stopped'
      this.lastError = 'kiosk window closed unexpectedly'
    }
  }

  /** Backoff 2s, 4s, … capped at 60s, so a window that cannot come up never spins the CPU. */
  private scheduleRelaunch(): void {
    if (this.closing || !this.config.autoRelaunch) return
    const delaySeconds = Math.min(60, 2 << Math.min(this.relaunchBackoff, 5))
    this.relaunchBackoff += 1
    this.relaunchTimer = setTimeout(() => {
      this.relaunchTimer = null
      if (this.closing || this.state !== 'restarting') return
      void this.launch().catch((e) => {
        this.lastError = `relaunch failed: ${safeMessage(e)}`
        this.scheduleRelaunch()
      })
    }, delaySeconds * 1000)
  }

  private clearRelaunchTimer(): void {
    if (this.relaunchTimer !== null) {
      clearTimeout(this.relaunchTimer)
      this.relaunchTimer = null
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  /** The password only lives in main-process memory while the kiosk is open — drop it here. */
  private dropSecrets(): void {
    if (this.config.login) this.config.login.password = ''
    this.config.login = null
  }
}

function redactFields(envelope: Record<string, unknown>, secret: string | undefined): Record<string, unknown> {
  if (!secret) return envelope
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(envelope)) {
    out[key] = typeof value === 'string' ? redact(value, secret) : value
  }
  return out
}

/** Defense-in-depth: never echo a login password into a summary, log or status field. */
function redact(text: string, secret: string): string {
  return text.includes(secret) ? text.split(secret).join('***') : text
}

function sanitizeReason(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, REASON_MAX_LENGTH)
}

function stripFragment(url: string): string {
  const hash = typeof url === 'string' ? url.indexOf('#') : -1
  return hash >= 0 ? url.slice(0, hash) : url
}

/** Same allowlist contents (order-insensitive) — the reapply permissions comparison. */
function samePermissions(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(left)
  return right.every((item) => set.has(item))
}

function safeMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  return sanitizeReason(text)
}

/**
 * Race a page evaluation against the op timeout. The loser is the timeout: it resolves with
 * the {@link isTimeoutMarker} error while the underlying evaluate keeps running (its late
 * result is ignored — a page that takes 30s to answer cannot pin the bridge queue either).
 */
function evalWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError()), timeoutMs)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Sentinel for "the op timeout won, the page never answered". */
class TimeoutError extends Error {}

function isTimeoutMarker(e: unknown): boolean {
  return e instanceof TimeoutError
}

/**
 * Registry of running kiosks, keyed by id — one kiosk at a time per id. Owns the generic op
 * surface (open/close/status/reload/navigate/eval/inject/remove_inject/set_zoom) and the
 * teardown path (bridge close → app quit).
 */
export class KioskManager {
  private readonly entries = new Map<string, KioskEntry>()

  constructor(
    private readonly createWindow: KioskWindowFactory = createKioskWindow,
    /** UI locale for the in-window error page and exit overlay (app.getLocale in production). */
    private readonly locale: () => string = systemLocale,
    /**
     * Persisted kiosk zoom state (per-origin zoom factors; see kiosk-zoom.ts).
     * null keeps everything session-only — production passes the userData-backed store.
     */
    private readonly store: KioskStateStore | null = null,
  ) {}

  /** kiosk_open. When the id already has a window the config is applied in place. */
  async open(config: KioskConfig): Promise<Record<string, unknown>> {
    const existing = this.entries.get(config.id)
    if (!existing) {
      // The exit affordances route through close(id) so overlay/Esc exits are EXACTLY a
      // kiosk_close (same teardown, same entry removal, same status afterwards).
      const entry = new KioskEntry(config, this.createWindow, () => { this.close(config.id) }, this.locale, this.store)
      this.entries.set(config.id, entry)
      await entry.launch()
      if (entry.currentState() !== 'running') {
        if (entry.hasLiveWindow()) {
          // The window is up but showing the error page and retrying the URL with backoff —
          // the kiosk IS open (self-healing); the snapshot carries state 'restarting' and the
          // mapped failure in lastError.
          return this.withSnapshot(entry, {
            success: true,
            summary: `kiosk ${config.id} opened; the dashboard is unreachable and will be retried (${String(entry.status().lastError)})`,
          })
        }
        return {
          success: false,
          summary: `kiosk ${config.id} failed to start: ${entry.status().lastError ?? 'unknown error'}`,
        }
      }
      const suffix = entry.status().lastError ? ` (last error: ${String(entry.status().lastError)})` : ''
      return this.withSnapshot(entry, { success: true, summary: `kiosk ${config.id} opened at ${config.url}${suffix}` })
    }
    const note = await existing.reapply(config)
    if (existing.currentState() === 'running' || existing.hasLiveWindow()) {
      // Running, or restarting WITH a live window (error page / retry loop): the kiosk is
      // up and self-heals; the snapshot carries the honest state and lastError.
      const summary = note
        ? `kiosk ${config.id} configuration updated; ${note}`
        : `kiosk ${config.id} configuration updated`
      return this.withSnapshot(existing, { success: true, summary })
    }
    // A stopped entry is brought back up by kiosk_open.
    await existing.launch()
    if (existing.currentState() !== 'running') {
      if (existing.hasLiveWindow()) {
        return this.withSnapshot(existing, {
          success: true,
          summary: `kiosk ${config.id} reopened; the dashboard is unreachable and will be retried (${String(existing.status().lastError)})`,
        })
      }
      return {
        success: false,
        summary: `kiosk ${config.id} failed to start: ${String(existing.status().lastError ?? 'unknown error')}`,
      }
    }
    return this.withSnapshot(existing, { success: true, summary: `kiosk ${config.id} reopened at ${config.url}` })
  }

  /** kiosk_close — idempotent; unknown ids report closed:false. */
  close(id: string): Record<string, unknown> {
    const entry = this.entries.get(id)
    if (!entry) {
      return this.stoppedSnapshot({ success: true, closed: false, summary: `kiosk ${id} was not open` })
    }
    entry.close()
    this.entries.delete(id) // drops the entry and its in-memory password
    return this.stoppedSnapshot({ success: true, closed: true, summary: `kiosk ${id} closed` })
  }

  /** kiosk_status — unknown/stopped kiosks report state 'stopped' with zeros, success true. */
  status(id: string): Record<string, unknown> {
    const entry = this.entries.get(id)
    if (!entry) {
      return this.stoppedSnapshot({ success: true, summary: `kiosk ${id} is not open` })
    }
    return entry.status()
  }

  /** kiosk_reload — immediate user-requested reload with the caller's reason. */
  reload(id: string, reason: string): Record<string, unknown> {
    const entry = this.entries.get(id)
    if (!entry || !entry.reloadNow(reason)) {
      return { success: false, summary: `kiosk ${id} is not running` }
    }
    return this.withSnapshot(entry, { success: true, summary: `kiosk ${id} reloaded (reason: ${sanitizeReason(reason)})` })
  }

  /**
   * kiosk_navigate — load a new http(s) URL in the live window and make it the configured
   * target (the retry loop aims there afterwards). Unknown/closed kiosks fail like
   * kiosk_reload; navigating on the error page is the way out of the failure loop.
   */
  async navigate(id: string, url: string): Promise<Record<string, unknown>> {
    const entry = this.entries.get(id)
    if (!entry || !entry.hasLiveWindow()) {
      return { success: false, summary: `kiosk ${id} is not running` }
    }
    const note = await entry.navigate(url)
    if (entry.hasLiveWindow()) {
      return this.withSnapshot(entry, { success: true, summary: `kiosk ${id} ${note}` })
    }
    return { success: false, summary: `kiosk ${id} is not running` }
  }

  /**
   * kiosk_eval — run a script in the page's main world (privileged: the backend only
   * forwards it for official plugins) and answer with the JSON-serialisable result. The
   * script text never reaches the answer or any log.
   */
  async evalOp(id: string, script: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const entry = this.entries.get(id)
    if (!entry) {
      return this.stoppedSnapshot({ success: false, value: null, summary: `kiosk ${id} is not open` })
    }
    const outcome = await entry.evalScript(script, timeoutMs)
    return this.withSnapshot(entry, {
      success: outcome.ok,
      value: outcome.value,
      summary: outcome.ok
        ? `kiosk ${id} script evaluated`
        : `kiosk ${id} script failed: ${outcome.error}`,
    })
  }

  /**
   * kiosk_inject — add or replace one persistent injection. Applied to the current page
   * immediately when a real page is loaded; otherwise it applies with the next load.
   */
  inject(id: string, injection: KioskInjection): Record<string, unknown> {
    const entry = this.entries.get(id)
    if (!entry) {
      return this.stoppedSnapshot({ success: false, summary: `kiosk ${id} is not open` })
    }
    const outcome = entry.addInjection(injection)
    return this.withSnapshot(entry, {
      success: true,
      summary: outcome === 'applied'
        ? `kiosk ${id} injection ${injection.name} applied to the current page`
        : `kiosk ${id} injection ${injection.name} stored; it applies with the next page load`,
    })
  }

  /** kiosk_remove_inject — remove one persistent injection; unknown names fail explicitly. */
  removeInject(id: string, name: string): Record<string, unknown> {
    const entry = this.entries.get(id)
    if (!entry) {
      return this.stoppedSnapshot({ success: false, summary: `kiosk ${id} is not open` })
    }
    if (!entry.removeInjection(name)) {
      return this.withSnapshot(entry, { success: false, summary: `kiosk ${id} has no injection named ${name}` })
    }
    return this.withSnapshot(entry, { success: true, summary: `kiosk ${id} injection ${name} removed` })
  }

  /**
   * kiosk_set_zoom — apply an explicit layout zoom factor (clamped 25 %–500 %), persisted
   * per origin exactly like a keyboard step. A no-op for fixed-layout (allowZoom: false)
   * kiosks; unknown/closed kiosks fail like kiosk_reload.
   */
  setZoom(id: string, factor: number): Record<string, unknown> {
    const entry = this.entries.get(id)
    if (!entry || !entry.hasLiveWindow()) {
      return { success: false, summary: `kiosk ${id} is not running` }
    }
    const note = entry.setZoom(factor)
    if (note === '') {
      return { success: false, summary: `kiosk ${id} is not running` }
    }
    return this.withSnapshot(entry, { success: true, summary: `kiosk ${id} ${note}` })
  }

  /** Shell teardown (bridge close / app quit): destroy every window, stop every timer. */
  closeAll(): void {
    for (const entry of this.entries.values()) entry.close()
    this.entries.clear()
  }

  /**
   * Overlay an op envelope with the entry's current status snapshot. Every op answer carries
   * the same fields as kiosk_status ({@code state/url/title/loggedIn/reloadCount/…}) so a
   * caller — the plugin parses one shape for all ops — never sees a half-filled state right
   * after open/close/reload. The op's own summary (and eval's value) wins.
   */
  private withSnapshot(entry: KioskEntry, envelope: Record<string, unknown>): Record<string, unknown> {
    return { ...entry.status(), ...envelope }
  }

  /** The answer shape for a kiosk that is not (or no longer) open. */
  private stoppedSnapshot(envelope: Record<string, unknown>): Record<string, unknown> {
    return {
      state: 'stopped',
      url: '',
      title: '',
      loggedIn: 'unknown',
      reloadCount: 0,
      lastReloadReason: '',
      heapUsedMb: 0,
      nodes: 0,
      zoomFactor: 1,
      uptimeSeconds: 0,
      lastReloadAt: null,
      sampledAt: null,
      permissions: [],
      inject: [],
      lastError: '',
      ...envelope,
    }
  }
}
