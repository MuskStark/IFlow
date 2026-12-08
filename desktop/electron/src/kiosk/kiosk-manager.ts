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
import { createKioskWindow, isChineseLocale, systemLocale, type KioskWindowFactory, type KioskWindowHandle } from './kiosk-window'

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
   * TEST HOOK: create the window with `show: false`. Refused unless the Electron MAIN process
   * env `FENGYU_KIOSK_TEST_HIDDEN=1` is set (see kiosk-ipc.ts) — normal callers can never open
   * an invisible kiosk. Exists so automated end-to-end runs can exercise the real window
   * lifecycle without taking over the developer's screen.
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
  private lastReloadAt = 0
  private reloadCount = 0
  private lastReloadReason = ''
  private lastError = ''
  private heapUsedMb = 0
  private nodes = 0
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

  constructor(
    config: KioskConfig,
    private readonly createWindow: KioskWindowFactory,
    /** Invoked for BOTH overlay/Esc exits; KioskManager wires it to close(id) for kiosk_close parity. */
    private readonly onUserExit: () => void = () => this.close(),
    private readonly locale: () => string = systemLocale,
  ) {
    this.config = config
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
    this.state = 'restarting'
    let handle: KioskWindowHandle
    try {
      handle = this.createWindow(this.config.id, this.config.hidden)
    } catch (e) {
      this.lastError = `window creation failed: ${safeMessage(e)}`
      if (this.config.autoRelaunch) {
        this.state = 'restarting'
        this.scheduleRelaunch()
      } else {
        this.state = 'stopped'
      }
      return
    }
    this.handle = handle
    handle.onDidLoad(() => void this.afterLoad(handle))
    handle.onDidFailLoad((info) => this.onLoadFailed(handle, info))
    handle.onDidNavigate((url) => this.onDidNavigateUrl(handle, url))
    handle.onRenderGone((reason) => this.onRenderGone(reason))
    handle.onClosed(() => this.onClosed())
    handle.setEscapeHoldEnabled(this.config.showExit)
    handle.onEscapeHold(() => this.requestExit())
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
   * Apply a new kiosk_open payload to an existing entry, in place. Covers both a running
   * kiosk and one that is 'restarting' with a LIVE window (error page + retry loop): a URL
   * switch navigates the existing window directly instead of spawning a second one.
   */
  async reapply(next: KioskConfig): Promise<string> {
    const previousUrl = this.config.url
    this.config = next // replaces the login object wholesale — the old password is dropped
    this.guard?.updateLimits(next.limits)
    const handle = this.handle
    if ((this.state === 'running' || this.showingErrorPage) && handle && !handle.isDestroyed()) {
      handle.setEscapeHoldEnabled(next.showExit)
      if (next.url !== previousUrl) {
        // Drive it like a retry toward the new URL: drop the error page first, then navigate.
        // Hang-guarded so a non-responding server cannot pin the serialized bridge op queue.
        this.clearRetryTimer()
        this.stopActionPoll()
        this.showingErrorPage = false
        this.retryInFlight = true
        const outcome = await this.loadTracked(handle, next.url)
        this.retryInFlight = false
        if (outcome.kind === 'ok' && !this.showingErrorPage) {
          this.noteSuccessfulLoad(true)
          this.armExitAffordances()
          return `navigated to ${next.url}`
        }
        if (outcome.kind === 'hang') return 'the new page is still loading; failures retry automatically'
        // A network failure already went through onLoadFailed (error page + retry).
        if (!this.showingErrorPage) this.lastError = `navigation failed: ${safeMessage(outcome.error)}`
        return `navigation failed: ${safeMessage(outcome.error)}`
      }
      return ''
    }
    if (this.state === 'restarting') {
      // Window is GONE (crash/relaunch backoff): the pending backoff is replaced by an
      // immediate relaunch with the new config.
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
    this.lastReloadReason = sanitizeReason(reason)
    this.lastReloadAt = Date.now()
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
    this.state = 'stopped'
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
      nodes: this.state === 'stopped' ? 0 : this.nodes,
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
          lastReloadAt: this.lastReloadAt,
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
      this.state = 'running'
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
    this.noteSuccessfulLoad(true)
    this.armExitAffordances()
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
    this.state = 'restarting'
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
        this.noteSuccessfulLoad(true)
        this.armExitAffordances()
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

function safeMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  return sanitizeReason(text)
}

/**
 * Registry of running kiosks, keyed by id — one kiosk at a time per id. Owns the op surface
 * (open/close/status/reload) and the teardown path (bridge close → app quit).
 */
export class KioskManager {
  private readonly entries = new Map<string, KioskEntry>()

  constructor(
    private readonly createWindow: KioskWindowFactory = createKioskWindow,
    /** UI locale for the in-window error page and exit overlay (app.getLocale in production). */
    private readonly locale: () => string = systemLocale,
  ) {}

  /** kiosk_open. When the id already has a window the config is applied in place. */
  async open(config: KioskConfig): Promise<Record<string, unknown>> {
    const existing = this.entries.get(config.id)
    if (!existing) {
      // The exit affordances route through close(id) so overlay/Esc exits are EXACTLY a
      // kiosk_close (same teardown, same entry removal, same status afterwards).
      const entry = new KioskEntry(config, this.createWindow, () => { this.close(config.id) }, this.locale)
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

  /** Shell teardown (bridge close / app quit): destroy every window, stop every timer. */
  closeAll(): void {
    for (const entry of this.entries.values()) entry.close()
    this.entries.clear()
  }

  /**
   * Overlay an op envelope with the entry's current status snapshot. Every op answer carries
   * the same fields as kiosk_status ({@code state/url/title/loggedIn/reloadCount/…}) so a
   * caller — the plugin parses one shape for all four ops — never sees a half-filled state
   * right after open/close/reload. The op's own summary wins.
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
      lastError: '',
      ...envelope,
    }
  }
}
