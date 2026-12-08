import { app, BrowserWindow } from 'electron'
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
  /** Run a script in the page. Rejects when the frame is navigating or gone. */
  evaluate<T = unknown>(script: string): Promise<T>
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
  destroy(): void
  isDestroyed(): boolean
}

export type KioskWindowFactory = (id: string, hidden: boolean) => KioskWindowHandle

/** Partition segment for one kiosk id: filesystem/cookie-jar safe, bounded. */
function sanitizeKioskPartition(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'default'
}

/**
 * Create one locked fullscreen kiosk window for `id`.
 *
 * `hidden` is the automated-test hook (`kiosk_open` with `hidden: true`, refused by kiosk-ipc
 * unless the main process env `FENGYU_KIOSK_TEST_HIDDEN=1`): the window is created with
 * `show: false` so an E2E run can exercise the real lifecycle without taking over the screen.
 * Everything else — kiosk/fullscreen/always-on-top posture, isolation, guards — is identical.
 *
 * Security posture (mirrors browser/session.ts, tightened for an unattended wall screen):
 *  - dedicated `persist:fengyu-kiosk-<id>` partition — cookies/localStorage survive shell
 *    restarts (the kiosk "stays signed in") but share NOTHING with the main window (default
 *    session) or the AI browser windows (`persist:fengyu-browser*`);
 *  - ALL web permissions denied (unlike the main/AI sessions, a kiosk does not even get the
 *    sanitized-clipboard/display-capture allowances — Electron auto-approves without handlers,
 *    electron#12931);
 *  - window.open: http(s) targets navigate the kiosk ITSELF (a kiosk must never delegate to
 *    the system browser or spawn unguarded child windows), everything else is denied;
 *  - will-navigate: http(s) only — file:/chrome:/... escapes are blocked.
 */
export function createKioskWindow(id: string, hidden = false): KioskWindowHandle {
  const win = new BrowserWindow({
    title: 'FengYu Kiosk',
    kiosk: true,
    fullscreen: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    skipTaskbar: false,
    frame: false, // no title bar
    show: !hidden,
    webPreferences: {
      partition: `persist:fengyu-kiosk-${sanitizeKioskPartition(id)}`,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // No preload on purpose: the kiosk renders untrusted third-party pages and needs no
      // host bridge — a compromised page must have no path into the shell.
    },
  })
  // The constructor option is a plain boolean; the 'screen-saver' level needs the explicit
  // call (highest always-on-top tier, so dashboard overlays cannot float above the kiosk).
  win.setAlwaysOnTop(true, 'screen-saver')
  win.focus()

  const wc = win.webContents
  // Default-DENY every web permission on the kiosk session — including the clipboard-write and
  // display-capture allowances the main/AI sessions grant: an unattended screen runs third-party
  // content nobody is watching, so it must not be able to write the clipboard or record the
  // screen. Electron auto-approves when NO handler is registered (electron#12931), so both the
  // check and the request handler must explicitly refuse.
  wc.session.setPermissionCheckHandler(() => false)
  wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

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
  wc.on('before-input-event', (event, input) => {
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

  const overlayScript = buildExitOverlayScript({ zh: isChineseLocale(systemLocale()) })

  return {
    load: (url) => wc.loadURL(url),
    reload: () => wc.reload(),
    url: () => (win.isDestroyed() ? '' : wc.getURL()),
    title: () => (win.isDestroyed() ? '' : wc.getTitle()),
    evaluate: async <T>(script: string) => (await wc.executeJavaScript(script)) as T,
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
    destroy: () => {
      if (!win.isDestroyed()) win.destroy()
    },
    isDestroyed: () => win.isDestroyed(),
  }
}
