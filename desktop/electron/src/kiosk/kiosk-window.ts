import { app, BrowserWindow, screen, type BrowserWindowConstructorOptions } from 'electron'
import { buildExitOverlayScript } from './kiosk-error-page'

/** Best-effort UI locale for kiosk error/exit chrome: zh when the app runs under Chinese. */
export function systemLocale(): string {
  try {
    return app.getLocale() || 'en'
  } catch {
    return 'en'
  }
}

/** The kiosk window shows zh copy when the locale is any Chinese variant, en otherwise. */
export function isChineseLocale(locale: string): boolean {
  return /^zh\b/i.test(locale.trim())
}

/** How long Esc must be HELD before the kiosk exits. */
export const ESCAPE_HOLD_MS = 2_000
/** Interval of the hold-progress updates pushed into the page hint. */
const ESCAPE_HOLD_PROGRESS_MS = 100

/** A zoom command recognised from the keyboard or the wheel/pinch gesture. */
export type KioskZoomCommand = 'in' | 'out' | 'reset'
/** Where a zoom command came from: an unthrottled keyboard shortcut or a wheel/pinch gesture. */
export type KioskZoomSource = 'key' | 'wheel'

/**
 * The surface the kiosk entry drives, isolated from Electron so the whole kiosk lifecycle
 * (guard, relaunch, auto-login, load-failure recovery) can be unit-tested with a fake handle
 * — a real kiosk window would take over the developer's screen. The real handle is created
 * by {@link createKioskWindow}.
 */
export interface KioskWindowHandle {
  /** Navigate the kiosk. Resolves on did-finish-load; rejects on load errors. */
  load(url: string): Promise<void>
  /** Reload the current page (guard threshold, session age or crash recovery). */
  reload(): void
  url(): string
  title(): string
  /**
   * Run a script in the page's main world. Rejects when the frame is navigating or gone.
   * `userGesture: true` marks the execution as a user gesture (kiosk_eval needs it so
   * pages gate video/audio/fullscreen APIs behind "a user was present").
   */
  evaluate<T = unknown>(script: string, userGesture?: boolean): Promise<T>
  /**
   * Fallback memory metric when the page does not expose `performance.memory`: the renderer
   * process working set in MB (kB / 1024), or null when the window or its metric is gone.
   */
  processHeapUsedMb(): Promise<number | null>
  /** Trusted Enter keypress through the real input pipeline (auto-login submit fallback). */
  sendEnter(): void
  /** Main-frame load finished (fires after every navigation/reload completion). */
  onDidLoad(cb: () => void): void
  /** Main-frame load failed (every failure; the entry filters subframes and ERR_ABORTED). */
  onDidFailLoad(cb: (info: { errorCode: number; description: string; isMainFrame: boolean }) => void): void
  /** Main-frame navigation committed to `url` (scheme check against non-web escapes). */
  onDidNavigate(cb: (url: string) => void): void
  /** Renderer died (details.reason is a Chromium exit-process enum string, never page data). */
  onRenderGone(cb: (reason: string) => void): void
  /** Window destroyed — fired after destroy() too. */
  onClosed(cb: () => void): void
  /**
   * Inject the exit overlay (top-right shadow-DOM button + Esc-hold hint) into the CURRENT
   * document. Called by the entry after every real page load; it dies with the document on
   * the next navigation and is re-injected on the one after that.
   */
  injectExitOverlay(): Promise<void>
  /** Turn the Esc-held-for-2s exit gesture on or off (kiosk_open's `showExit` parameter). */
  setEscapeHoldEnabled(enabled: boolean): void
  /** Esc was HELD for the full 2 seconds — the entry exits exactly like kiosk_close. */
  onEscapeHold(cb: () => void): void
  /**
   * Turn the browser-style zoom shortcuts on or off (kiosk_open's `allowZoom`). When off,
   * zoom keys and wheel/pinch gestures fall through to the page untouched.
   */
  setZoomEnabled(enabled: boolean): void
  /** A zoom command from Ctrl/Cmd + +/-/0 keys, Ctrl+wheel or a trackpad pinch. */
  onZoomCommand(cb: (direction: KioskZoomCommand, source: KioskZoomSource) => void): void
  /** Apply the layout zoom factor (1 = 100 %) to the page. */
  applyZoom(factor: number): void
  /** The zoom factor this handle last applied (tracked main-process side). */
  zoomFactor(): number
  destroy(): void
  isDestroyed(): boolean
}

/**
 * Creates one kiosk window. `permissions` is the kiosk entry's EXTRA web-permission
 * allowlist (validated at the kiosk-ipc layer; the only accepted value today is
 * 'fullscreen') — the session permission handlers grant exactly those permissions and
 * deny everything else.
 */
export type KioskWindowFactory = (id: string, hidden: boolean, permissions: readonly string[]) => KioskWindowHandle

/** Partition segment for one kiosk id: filesystem/cookie-jar safe, bounded. */
function sanitizeKioskPartition(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'default'
}

/** Abort message when a hidden test window surfaces anyway (see buildKioskWindowOptions). */
export const HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE =
  'hidden kiosk window unexpectedly became visible; aborting so the developer\'s screen is not taken over'

/** Margin beyond the rightmost/bottom-most display edge where hidden test windows park. */
const HIDDEN_OFFSCREEN_MARGIN_PX = 10_000
/** Fallback origin when the screen API is unavailable (tests, pre-app-ready): far off-screen. */
const HIDDEN_OFFSCREEN_FALLBACK_ORIGIN = { x: -32_000, y: -32_000 }

/** Sane page size for the hidden test window (it must still exercise real layout/polling). */
const HIDDEN_WINDOW_SIZE = { width: 1280, height: 800 }

/**
 * An origin outside every connected display, so even a window that is forced visible cannot
 * overlap the developer's work. Falls back to a fixed far origin when `screen` is not ready
 * yet (it throws before app ready, and does not exist in unit tests).
 */
function hiddenOffScreenOrigin(): { x: number; y: number } {
  try {
    const displays = screen.getAllDisplays()
    if (displays.length === 0) throw new Error('no displays')
    const right = Math.max(...displays.map((d) => d.bounds.x + d.bounds.width))
    const bottom = Math.max(...displays.map((d) => d.bounds.y + d.bounds.height))
    return { x: right + HIDDEN_OFFSCREEN_MARGIN_PX, y: bottom + HIDDEN_OFFSCREEN_MARGIN_PX }
  } catch {
    return { ...HIDDEN_OFFSCREEN_FALLBACK_ORIGIN }
  }
}

/**
 * The TWO explicit BrowserWindow option sets (real wall screen vs hidden test hook). Kept as
 * separate literals — NOT one shared object with toggles — so a future option addition can
 * never silently leak a surfacing flag into the hidden set.
 *
 * On macOS, `kiosk: true` / `fullscreen: true` in the constructor override `show: false` and
 * force the window on-screen in fullscreen. That is exactly what happened to the first
 * "hidden" E2E hook (it kept the flags and covered the developer's screen), so the hidden
 * set drops every surfacing flag entirely: no kiosk, no fullscreen, no always-on-top, never
 * shown, non-focusable, off-screen. `backgroundThrottling: false` keeps the renderer's
 * timers/polling at real-window behaviour on a never-shown page.
 */
export function buildKioskWindowOptions(id: string): { real: BrowserWindowConstructorOptions; hidden: BrowserWindowConstructorOptions } {
  const partition = `persist:fengyu-kiosk-${sanitizeKioskPartition(id)}`
  const webPreferences = {
    partition,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    // No preload on purpose: the kiosk renders untrusted third-party pages and needs no
    // host bridge — a compromised page must have no path into the shell.
  }
  // Computed ONCE so x and y come from the same display snapshot.
  const hiddenOrigin = hiddenOffScreenOrigin()
  return {
    // The locked wall-screen posture: fullscreen kiosk above everything, shown.
    real: {
      title: 'FengYu Kiosk',
      kiosk: true,
      fullscreen: true,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      skipTaskbar: false,
      frame: false, // no title bar
      show: true,
      webPreferences,
    },
    // The automated-test hook: CANNOT become fullscreen, kiosk or visible. Everything
    // page-level (isolation, guards, executeJavaScript sampling, chrome injection) still
    // runs exactly like the real window — only the OS-level posture is neutralised.
    hidden: {
      title: 'FengYu Kiosk',
      kiosk: false,
      fullscreen: false,
      alwaysOnTop: false,
      autoHideMenuBar: true,
      skipTaskbar: true,
      focusable: false,
      frame: false,
      show: false,
      x: hiddenOrigin.x,
      y: hiddenOrigin.y,
      width: HIDDEN_WINDOW_SIZE.width,
      height: HIDDEN_WINDOW_SIZE.height,
      webPreferences: { ...webPreferences, backgroundThrottling: false },
    },
  }
}

/**
 * Belt and braces for the hidden test hook: the moment the window exists it must report
 * invisible AND free of any fullscreen/kiosk posture. macOS constructor options or a future
 * option regression could surface it — if any check fails, destroy the window immediately
 * and throw so `kiosk_open` FAILS loudly instead of taking over the developer's screen.
 */
function assertHiddenKioskInert(win: BrowserWindow): void {
  const visible = probe(() => win.isVisible())
  const fullscreen = probe(() => win.isFullScreen())
  const kiosk = probe(() => win.isKiosk())
  if (visible || fullscreen || kiosk) {
    win.destroy()
    throw new Error(HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE)
  }
}

/** A window probe that reports false (not "broken") when the window is already gone. */
function probe(check: () => boolean): boolean {
  try {
    return check()
  } catch {
    return false
  }
}

/**
 * Create one kiosk window for `id` — the locked fullscreen wall screen in real mode.
 *
 * `hidden` is the automated-test hook (`kiosk_open` with `hidden: true`, refused by kiosk-ipc
 * unless the main process env `FENGYU_KIOSK_TEST_HIDDEN=1`): the window is created WITHOUT
 * any surfacing posture — no kiosk/fullscreen/always-on-top, off-screen, never shown (see
 * {@link buildKioskWindowOptions}) — so an E2E run can exercise the real lifecycle without
 * taking over the screen. If the created window still reports visible/fullscreen/kiosk it is
 * destroyed immediately and this call THROWS, failing the open. Everything page-level —
 * isolation, guards, executeJavaScript sampling, chrome injection — is identical.
 *
 * Security posture (mirrors browser/session.ts, tightened for an unattended wall screen):
 *  - dedicated `persist:fengyu-kiosk-<id>` partition — cookies/localStorage survive shell
 *    restarts (the kiosk "stays signed in") but share NOTHING with the main window (default
 *    session) or the AI browser windows (`persist:fengyu-browser*`);
 *  - ALL web permissions denied except the entry's allowlist (`permissions` param — today
 *    only 'fullscreen', the default): dashboards start presentation mode with
 *    element.requestFullscreen(); unlike the main/AI sessions a kiosk does not even get the
 *    sanitized-clipboard/display-capture allowances (Electron auto-approves without handlers,
 *    electron#12931);
 *  - window.open: http(s) targets navigate the kiosk ITSELF (a kiosk must never delegate to
 *    the system browser or spawn unguarded child windows), everything else is denied;
 *  - will-navigate: http(s) only — file:/chrome:/... escapes are blocked.
 */
export function createKioskWindow(id: string, hidden = false, permissions: readonly string[] = ['fullscreen']): KioskWindowHandle {
  const options = buildKioskWindowOptions(id)
  const win = new BrowserWindow(hidden ? options.hidden : options.real)
  if (hidden) {
    // The window must be inert the moment it exists; anything else aborts the open.
    assertHiddenKioskInert(win)
  } else {
    // The constructor option is a plain boolean; the 'screen-saver' level needs the explicit
    // call (highest always-on-top tier, so dashboard overlays cannot float above the kiosk).
    win.setAlwaysOnTop(true, 'screen-saver')
    win.focus()
  }

  const wc = win.webContents
  // Default-DENY every web permission on the kiosk session except the entry's allowlist —
  // including the clipboard-write and display-capture allowances the main/AI sessions grant:
  // an unattended screen runs third-party content nobody is watching, so it must not be able
  // to write the clipboard or record the screen. Electron auto-approves when NO handler is
  // registered (electron#12931), so both the check and the request handler must explicitly
  // refuse. The default allowlist carries exactly one permission, 'fullscreen': customer
  // dashboards start a presentation/demo mode with element.requestFullscreen(), which rejects
  // while everything is denied. Granting it adds no window control — the real window is
  // already kiosk + fullscreen + always-on-top, and the guard below re-asserts that posture on
  // every HTML-fullscreen transition, so a page can never gain or drop real window state (the
  // hidden test window has no posture at all and the guard ignores its transitions).
  const permissionAllowed = (permission: string): boolean => permissions.includes(permission)
  wc.session.setPermissionCheckHandler((_contents, permission) => permissionAllowed(permission))
  wc.session.setPermissionRequestHandler((_contents, permission, callback) => callback(permissionAllowed(permission)))
  // Keep page-level (visual) pinch zoom off so a trackpad pinch arrives as a 'zoom-changed'
  // event — i.e. LAYOUT zoom applied via setZoomFactor, like Chrome — and never reflows the
  // page on its own. Visual zoom is disabled by default in Electron; this pins it.
  void wc.setVisualZoomLevelLimits(1, 1).catch(() => { /* window may be torn down early */ })

  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !win.isDestroyed()) {
      // Navigate the kiosk itself; never shell.openExternal from a kiosk.
      void wc.loadURL(url).catch(() => { /* navigation raced teardown */ })
    }
    return { action: 'deny' }
  })
  wc.on('will-navigate', (e, url) => {
    if (!/^https?:\/\//i.test(url)) e.preventDefault()
  })

  // HTML fullscreen maps onto the window: once the permission above grants a page's
  // element.requestFullscreen(), Chromium drives the window through the enter/leave transitions.
  // Leaving HTML fullscreen on an already-kiosk window can drop the OS-level fullscreen/kiosk
  // state with it (documented macOS behaviour) — i.e. a page's exitFullscreen() or a plain Esc
  // inside the page would un-fullscreen the wall screen. Re-assert the kiosk posture on BOTH
  // transitions so the page can flip HTML fullscreen without ever changing the window's state.
  // The hidden test window never gets the posture back: its transitions are observed but
  // deliberately ignored — no setFullScreen/setKiosk ever touches it (see the hidden option
  // set in buildKioskWindowOptions).
  const assertKioskPosture = (): void => {
    if (hidden || win.isDestroyed()) return
    if (!win.isFullScreen()) win.setFullScreen(true)
    if (!win.isKiosk()) win.setKiosk(true)
  }
  wc.on('enter-html-full-screen', assertKioskPosture)
  wc.on('leave-html-full-screen', assertKioskPosture)

  // ── Esc-held-for-2s exit gesture ────────────────────────────────────────────
  // Plain Esc taps reach the page (untouched) and do NOTHING to the window; only a HOLD of
  // ESCAPE_HOLD_MS fires the exit callback. The progress hint lives in the exit overlay's
  // shadow root (0–100%); with the overlay absent the evaluate is a no-op guarded read.
  // F11 is untouched: kiosk mode already ignores the fullscreen toggle.
  let escapeHoldEnabled = false
  let escapeHeld = false
  let escapeTimer: ReturnType<typeof setTimeout> | null = null
  let escapeProgressTimer: ReturnType<typeof setInterval> | null = null
  let escapeHoldAt = 0
  let escapeCb: () => void = () => {}
  const stopEscapeHold = (hideHint: boolean): void => {
    if (escapeTimer !== null) {
      clearTimeout(escapeTimer)
      escapeTimer = null
    }
    if (escapeProgressTimer !== null) {
      clearInterval(escapeProgressTimer)
      escapeProgressTimer = null
    }
    escapeHeld = false
    if (hideHint && !win.isDestroyed()) {
      void wc.executeJavaScript('window.__fengyuKioskEscHint && window.__fengyuKioskEscHint(-1)')
        .catch(() => { /* page navigating/gone — the hint dies with its document */ })
    }
  }

  // ── browser-style zoom shortcuts ────────────────────────────────────────────
  // Handled in before-input-event so they work without an application menu. Ctrl/Cmd (no
  // Alt, no Shift) + '='/'+'/'NumpadAdd' zooms in, '-'/'NumpadSubtract' zooms out, '0'
  // resets — key auto-repeat zooms repeatedly, exactly like a browser. Every other combo
  // (including Ctrl/Cmd+Alt+M, which belonged to the removed monitoring panel) stays with
  // the page. Handled combos are preventDefault'ed so the page never sees them.
  let zoomEnabled = false
  let zoomCommandCb: (direction: KioskZoomCommand, source: KioskZoomSource) => void = () => {}
  let appliedZoomFactor = 1

  /** Map a keyboard input to a zoom shortcut, or null when the page should keep it. */
  const kioskShortcutOf = (input: { type: string; key: string; code: string; alt: boolean; control: boolean; meta: boolean; shift: boolean }): KioskZoomCommand | null => {
    if (input.type !== 'keyDown') return null
    const mod = input.control || input.meta
    if (!mod || input.alt || input.shift) return null
    if (input.key === '+' || input.key === '=' || input.code === 'NumpadAdd' || input.code === 'Equal') return 'in'
    if (input.key === '-' || input.code === 'NumpadSubtract' || input.code === 'Minus') return 'out'
    if (input.key === '0' || input.code === 'Numpad0' || input.code === 'Digit0') return 'reset'
    return null
  }

  wc.on('before-input-event', (event, input) => {
    const shortcut = kioskShortcutOf(input)
    if (shortcut !== null && zoomEnabled) {
      event.preventDefault()
      zoomCommandCb(shortcut, 'key')
      return
    }
    if (!escapeHoldEnabled || input.key !== 'Escape') return
    if (input.type === 'keyDown') {
      if (escapeHeld) return // key auto-repeat while held — the hold already runs
      escapeHeld = true
      escapeHoldAt = Date.now()
      escapeTimer = setTimeout(() => {
        stopEscapeHold(false)
        escapeCb()
      }, ESCAPE_HOLD_MS)
      escapeProgressTimer = setInterval(() => {
        const pct = Math.round(((Date.now() - escapeHoldAt) / ESCAPE_HOLD_MS) * 100)
        void wc.executeJavaScript(`window.__fengyuKioskEscHint && window.__fengyuKioskEscHint(${pct})`)
          .catch(() => { /* hint document gone */ })
      }, ESCAPE_HOLD_PROGRESS_MS)
    } else if (input.type === 'keyUp' && escapeHeld) {
      stopEscapeHold(true)
    }
  })

  // Ctrl+wheel and trackpad pinch both arrive as 'zoom-changed' (direction only) once
  // visual zoom is pinned off above; the entry rate-limits these into ~×1.1-per-150ms.
  wc.on('zoom-changed', (_event, zoomDirection) => {
    if (zoomEnabled && (zoomDirection === 'in' || zoomDirection === 'out')) {
      zoomCommandCb(zoomDirection, 'wheel')
    }
  })

  const overlayScript = buildExitOverlayScript({ zh: isChineseLocale(systemLocale()) })

  return {
    load: (url) => wc.loadURL(url),
    reload: () => wc.reload(),
    url: () => (win.isDestroyed() ? '' : wc.getURL()),
    title: () => (win.isDestroyed() ? '' : wc.getTitle()),
    evaluate: async <T>(script: string, userGesture = false) => (await wc.executeJavaScript(script, userGesture)) as T,
    processHeapUsedMb: async () => {
      if (win.isDestroyed()) return null
      // Electron 43 has no per-webContents memory API: match the renderer OS process in the
      // app metrics and report its working set (kB → MB).
      const pid = wc.getOSProcessId()
      const metric = app.getAppMetrics().find((m) => m.pid === pid)
      return metric ? metric.memory.workingSetSize / 1024 : null
    },
    sendEnter: () => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    },
    onDidLoad: (cb) => wc.on('did-finish-load', () => cb()),
    onDidFailLoad: (cb) => wc.on('did-fail-load', (_e, errorCode, description, _url, isMainFrame) => cb({
      errorCode,
      description,
      isMainFrame,
    })),
    onDidNavigate: (cb) => wc.on('did-navigate', (_e, url) => cb(url)),
    onRenderGone: (cb) => wc.on('render-process-gone', (_e, details) => cb(details.reason)),
    onClosed: (cb) => win.on('closed', () => cb()),
    injectExitOverlay: async () => {
      await wc.executeJavaScript(overlayScript)
    },
    setEscapeHoldEnabled: (enabled) => {
      escapeHoldEnabled = enabled
      if (!enabled) stopEscapeHold(true)
    },
    onEscapeHold: (cb) => {
      escapeCb = cb
    },
    setZoomEnabled: (enabled) => {
      zoomEnabled = enabled
    },
    onZoomCommand: (cb) => {
      zoomCommandCb = cb
    },
    applyZoom: (factor) => {
      if (!Number.isFinite(factor) || factor <= 0) return
      appliedZoomFactor = factor
      if (!win.isDestroyed()) wc.setZoomFactor(factor)
    },
    zoomFactor: () => appliedZoomFactor,
    destroy: () => {
      if (!win.isDestroyed()) win.destroy()
    },
    isDestroyed: () => win.isDestroyed(),
  }
}
