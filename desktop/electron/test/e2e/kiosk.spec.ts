import { test, expect, type Page, _electron as electron, type ElectronApplication } from '@playwright/test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * REAL end-to-end for the plugin kiosk chain — the piece unit tests (which mock Electron)
 * cannot see:
 *
 *   kiosk_open (bridge HTTP) ─▶ KioskManager ─▶ real inert kiosk BrowserWindow (test hook)
 *   plugin worker (spawned by the REAL backend on invoke) ─HTTP─▶ backend kiosk broker
 *   ─HTTP─▶ this Electron bridge ─▶ the same kiosk window
 *
 * The kiosk is created with `hidden: true`, which the shell accepts ONLY because this
 * launch sets FENGYU_KIOSK_TEST_HIDDEN=1 — the automated-test hook documented in
 * src/kiosk/kiosk-ipc.ts. "Hidden" means the window CANNOT surface: no kiosk/fullscreen/
 * always-on-top posture, positioned off-screen, never shown — on macOS the kiosk/fullscreen
 * constructor flags would override `show: false` and put a real fullscreen window over the
 * developer's screen. Every kiosk_open issued by this spec passes `hidden: true` (the
 * worker-driven ops exercised here — status/reload/stop — never open a kiosk), and the
 * src/kiosk/kiosk-test-guard.ts gate refuses to run unless the hook env is set BOTH in the
 * launch env (before anything is created) and in the MAIN process after the launch.
 *
 * Opt-in (FENGYU_E2E_KIOSK=1) for the same reason as browser-bridge.spec.ts: it drives a
 * real Electron app against a live backend (FENGYU_DEV_BACKEND) and a local dashboard
 * server this spec starts on an OS-assigned loopback port. The release workflow does not
 * set the env, so the gating desktop E2E there still runs only launch.spec.ts.
 *
 * The whole app runs against a THROWAWAY userData dir (`--user-data-dir`), so the kiosk
 * partitions AND the persisted kiosk state (per-origin zoom) never touch the developer's
 * real profile — the restart test below depends on that profile surviving between two
 * launches of the same spec run.
 *
 * Required env:
 *   FENGYU_E2E_KIOSK=1                     opt-in switch
 *   FENGYU_DEV_BACKEND=http://127.0.0.1:P  external test backend (started by the runner)
 *   FENGYU_BROWSER_BRIDGE_PORT / _TOKEN    pinned bridge address the backend was given too
 *
 * TODO(e2e, needs a real run in a developer-chosen time window): cover the GENERIC BASE ops
 * that unit tests exercise with fakes — kiosk_navigate (incl. on the error page), kiosk_eval
 * (value round-trip, timeout, official-plugin FORBIDDEN via the backend broker), kiosk_inject
 * / kiosk_remove_inject (apply on every load incl. guard reloads), kiosk_set_zoom, the
 * `permissions` allowlist beyond the fullscreen default, and the `fengyu:kiosk` event channel
 * (bootstrap + replay visible from an injected script).
 */

import { assertKioskTestHidden, KIOSK_TEST_HIDDEN_ENV } from '../../src/kiosk/kiosk-test-guard'

const enabled = process.env.FENGYU_E2E_KIOSK === '1'
const backend = process.env.FENGYU_DEV_BACKEND ?? ''
const bridgePort = process.env.FENGYU_BROWSER_BRIDGE_PORT ?? ''
const bridgeToken = process.env.FENGYU_BROWSER_BRIDGE_TOKEN ?? ''

const KIOSK_ID = 'fan.summer.webkiosk'
const LOGIN_USER = 'kiosk-user'
// $-substitution sequences on purpose: they prove the fill script embeds the credential as a
// JSON literal through the REAL chain (a string-replacement would mangle $& / $` / $' / $$).
const LOGIN_PASS = 'korv$&-pw$d$\'x$$y$1'

interface DashRecord {
  /** Loads of /leak with wall-clock ms, for the cooldown assertion. */
  leakLoads: number[]
  /** Bodies POSTed by the login form: [user, pass] pairs. */
  loginPosts: Array<[string, string]>
}

/** Tiny dashboard server: steady board, leaking page, login form + cookie, whoami probe. */
async function startDashboard(): Promise<{ url: (path: string) => string; record: DashRecord; close: () => Promise<void> }> {
  const record: DashRecord = { leakLoads: [], loginPosts: [] }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/'
    const ok = (body: string, type = 'text/html; charset=utf-8', status = 200) => {
      res.writeHead(status, { 'Content-Type': type }).end(body)
    }
    if (url === '/') {
      ok('<!doctype html><html><head><title>Kiosk Steady Board</title></head><body><h1>steady</h1></body></html>')
      return
    }
    if (url === '/leak') {
      record.leakLoads.push(Date.now())
      // ~30MB per 700ms up to a hard cap: fast enough to cross the 128MB guard floor in a few
      // seconds, capped so the renderer cannot OOM-crash before the guard reloads it.
      ok(`<!doctype html><html><head><title>Leaky Board</title></head><body><h1>leaking</h1><script>
const keep = [];
const timer = setInterval(() => {
  if (keep.length >= 60) { clearInterval(timer); return; }
  keep.push(new Uint8Array(30 * 1024 * 1024).fill(1));
}, 700);
</script></body></html>`)
      return
    }
    if (url === '/login') {
      ok(`<!doctype html><html><head><title>Sign in</title></head><body>
<form method="POST" action="/do-login">
<input type="text" name="user" autocomplete="username"/>
<input type="password" name="pass" autocomplete="current-password"/>
<button type="submit">Sign in</button>
</form></body></html>`)
      return
    }
    if (url === '/do-login' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const params = new URLSearchParams(body)
        record.loginPosts.push([params.get('user') ?? '', params.get('pass') ?? ''])
        const good = params.get('user') === LOGIN_USER && params.get('pass') === LOGIN_PASS
        res.writeHead(302, {
          'Set-Cookie': `kiosk_e2e=${good ? 'granted' : 'denied'}; Path=/; HttpOnly`,
          Location: good ? '/' : '/login?error=1',
        }).end()
      })
      return
    }
    if (url === '/whoami') {
      const signedIn = (req.headers.cookie ?? '').includes('kiosk_e2e=granted')
      ok(`<!doctype html><html><head><title>${signedIn ? `Signed in as ${LOGIN_USER}` : 'Anonymous'}</title></head><body></body></html>`)
      return
    }
    ok('not found', 'text/plain', 404)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  return {
    url: (path: string) => `http://127.0.0.1:${port}${path}`,
    record,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/**
 * Grab a free loopback port and immediately release it. While nothing listens there, any
 * connection is refused — exactly the "unreachable dashboard" a wall screen hits when the
 * backend host is down.
 */
async function reserveClosedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      s.close(() => resolve(port))
    })
  })
}

/** Start the steady board on a SPECIFIC port (for the self-healing retry scenario). */
async function startDashboardOn(port: number): Promise<{ url: (path: string) => string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<!doctype html><html><head><title>Recovered Board</title></head><body><h1>recovered</h1></body></html>')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    url: (path: string) => `http://127.0.0.1:${port}${path}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/** Wait until `probe` returns a truthy value; poll every second up to `timeoutMs`. */
async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

test.describe('kiosk chain end to end', () => {
  test.skip(!enabled, 'kiosk E2E is opt-in (set FENGYU_E2E_KIOSK=1); needs a live backend + display')
  test.skip(!backend || !bridgePort || !bridgeToken,
    'needs FENGYU_DEV_BACKEND + FENGYU_BROWSER_BRIDGE_PORT/TOKEN pointing at the test backend')

  test.setTimeout(300_000)

  let dash: Awaited<ReturnType<typeof startDashboard>>
  let app: ElectronApplication | null = null
  /** Throwaway profile shared by the first launch and the restart-persistence test. */
  const profileDir = mkdtempSync(join(tmpdir(), 'fengyu-kiosk-e2e-profile-'))

  /**
   * The launch env for every app start in this spec. The hidden-window test hook MUST ride
   * along on each one — assertKioskTestHidden is checked against exactly this object before
   * electron.launch is ever called.
   */
  const kioskLaunchEnv = () => ({
    ...process.env,
    FENGYU_DEV_BACKEND: backend,
    // Pin the bridge so the externally started backend already knows the address.
    FENGYU_BROWSER_BRIDGE_PORT: bridgePort,
    FENGYU_BROWSER_BRIDGE_TOKEN: bridgeToken,
    // The test hook: without this the shell refuses hidden kiosk windows.
    FENGYU_KIOSK_TEST_HIDDEN: '1',
    NODE_ENV: 'test',
  })

  test.beforeAll(async () => {
    dash = await startDashboard()
    const env = kioskLaunchEnv()
    // Guard 1, BEFORE anything is created: refuse to launch without the hook env — a kiosk
    // opened without it is a real fullscreen, always-on-top window.
    assertKioskTestHidden(env)
    app = await electron.launch({
      args: ['--user-data-dir=' + profileDir, join(__dirname, '../../dist/main.js')],
      env,
    })
    // Wait for the MAIN window (skip splash/devtools) to guarantee main.ts async init finished
    // (bridge listening) — same pattern as launch.spec.ts / browser-bridge.spec.ts.
    const isAux = (w: Page) => w.url().startsWith('devtools://') || w.url().includes('splash.html')
    const first = await app.firstWindow()
    const win = isAux(first) ? await app.waitForEvent('window', { predicate: (w) => !isAux(w) }) : first
    await win.waitForLoadState('domcontentloaded', { timeout: 90_000 })
    // Guard 2, independent of the runner: confirm the env really reached the MAIN process
    // (closure-free evaluate — the function body runs in the main process).
    const mainHidden = await app.evaluate(() => process.env.FENGYU_KIOSK_TEST_HIDDEN)
    assertKioskTestHidden({ [KIOSK_TEST_HIDDEN_ENV]: mainHidden })
  })

  test.afterAll(async () => {
    await app?.close().catch(() => {})
    await dash?.close()
    rmSync(profileDir, { recursive: true, force: true })
  })

  async function invoke(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/invoke`, {
      method: 'POST',
      headers: { 'X-Browser-Token': bridgeToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as Record<string, unknown>
  }

  /**
   * Drive the REAL worker through the backend's public invoke path (auth disabled on the test
   * backend). Tolerates backend errors while the worker JVM is still starting and retries
   * until the call succeeds or the timeout hits.
   */
  async function workerInvoke(method: string, params: Record<string, unknown>, timeoutMs = 90_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    let last: Record<string, unknown> = {}
    for (;;) {
      try {
        const res = await fetch(`${backend}/api/plugin-runtime/${KIOSK_ID}/invoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callId: `kiosk-e2e-${method}-${Date.now()}`, method, params }),
        })
        last = (await res.json()) as Record<string, unknown>
        if (last.success === true) return last
      } catch (e) {
        last = { success: false, error: String(e) }
      }
      if (Date.now() > deadline) throw new Error(`worker ${method} never succeeded; last=${JSON.stringify(last)}`)
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  }

  const kioskStatus = () => invoke('kiosk_status', { id: KIOSK_ID })

  // The kiosk window's TITLE is the page title (Chromium updates it on load), so identify the
  // kiosk window by its webContents URL — the dashboard origin, which no other window uses.
  // The prefix is passed as an explicit argument: app.evaluate runs in the MAIN process, where
  // spec-scope closures do not exist.
  const kioskWindows = () => app!.evaluate(
    ({ BrowserWindow }, prefix: string) =>
      BrowserWindow.getAllWindows()
        .filter((w) => w.webContents.getURL().startsWith(prefix))
        .map((w) => ({ title: w.getTitle(), visible: w.isVisible(), fullScreen: w.isFullScreen(), kiosk: w.isKiosk() })),
    dash.url('/'),
  )

  const limits = { heapLimitMb: 128, nodeLimit: 500_000, maxSessionMinutes: 0, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 }

  test('kiosk_open creates a hidden window; kiosk_status reports it; the worker reaches it over the real broker', async () => {
    const open = await invoke('kiosk_open', {
      id: KIOSK_ID,
      url: dash.url('/'),
      limits,
      autoRelaunch: false,
      login: null,
      hidden: true,
    })
    expect(open.success).toBe(true)
    expect(open.state).toBe('running')
    expect(open.url).toBe(`${dash.url('/')}`)
    expect(String(open.summary)).toContain('opened')

    const status = await kioskStatus()
    expect(status).toMatchObject({ success: true, state: 'running', title: 'Kiosk Steady Board', loggedIn: 'unknown' })
    // Generic-base additive status fields (uptime since kiosk_open; the entry's permission
    // allowlist; the persistent injection names; epoch-ms sample/reload timestamps or null).
    expect(typeof status.uptimeSeconds).toBe('number')
    expect(status.permissions).toEqual(['fullscreen'])
    expect(status.inject).toEqual([])
    expect(status.lastReloadAt === null || typeof status.lastReloadAt === 'number').toBe(true)
    expect(status.sampledAt === null || typeof status.sampledAt === 'number').toBe(true)

    // The hidden hook really produced an inert window: exactly one kiosk window, invisible
    // and free of any kiosk/fullscreen posture (on macOS those flags would override
    // show:false), but alive and driving the real lifecycle.
    const kioskWins = await kioskWindows()
    expect(kioskWins).toHaveLength(1)
    expect(kioskWins[0].visible).toBe(false)
    expect(kioskWins[0].fullScreen).toBe(false)
    expect(kioskWins[0].kiosk).toBe(false)

    // The REAL worker (spawned by the backend with the real injected FENGYU_KIOSK_BROKER_* env)
    // reaches the same kiosk through the broker and reports the live state.
    const workerStatus = await workerInvoke('status', {})
    expect(workerStatus.running).toBe(true)
    expect(workerStatus.state).toBe('running')
    expect(workerStatus.url).toBe(`${dash.url('/')}`)
  })

  test('worker reload goes through the broker and bumps the shell reload counter', async () => {
    const before = await kioskStatus()
    expect(before.state).toBe('running')
    const reloaded = await workerInvoke('reload', { reason: 'e2e-worker' })
    expect(Number(reloaded.reloadCount)).toBe(Number(before.reloadCount) + 1)
    const after = await kioskStatus()
    expect(Number(after.reloadCount)).toBe(Number(before.reloadCount) + 1)
  })

  test('the memory guard reloads a leaking page on the heap threshold within the cooldown rules', async () => {
    const open = await invoke('kiosk_open', { id: KIOSK_ID, url: dash.url('/leak'), limits, autoRelaunch: false, login: null, hidden: true })
    expect(open.success).toBe(true)
    // reloadCount is cumulative for this kiosk id (earlier tests reloaded too) — measure the
    // DELTA this leak page produces, not the absolute counter.
    const startCount = Number(open.reloadCount)

    // ~30MB/s leak vs the 128MB floor sampled every 5s: the first heap reload lands well under 45s.
    const heapReloaded = await waitFor(async () => {
      const s = await kioskStatus()
      return Number(s.reloadCount) >= startCount + 1 && s.lastReloadReason === 'heap' ? s : null
    }, 60_000, 'first heap-threshold reload')
    expect(Number(heapReloaded.heapUsedMb)).toBeGreaterThanOrEqual(128)

    // Keep leaking: a second reload must respect the 10s cooldown — the gap between the last
    // two /leak loads proves the guard did not burst.
    await waitFor(async () => {
      const s = await kioskStatus()
      return Number(s.reloadCount) >= startCount + 2 ? s : null
    }, 90_000, 'second heap reload')
    const loads = dash.record.leakLoads
    expect(loads.length).toBeGreaterThanOrEqual(3) // initial load + >= 2 heap reloads
    const gapSeconds = (loads[loads.length - 1] - loads[loads.length - 2]) / 1000
    expect(gapSeconds).toBeGreaterThanOrEqual(9)
    expect(gapSeconds).toBeLessThan(60)
  })

  test('auto-login fills the form, keeps the cookie, and reports loggedIn yes', async () => {
    const open = await invoke('kiosk_open', {
      id: KIOSK_ID,
      url: dash.url('/login'),
      limits,
      autoRelaunch: false,
      hidden: true,
      login: { enabled: true, username: LOGIN_USER, password: LOGIN_PASS, urlPattern: 'login' },
    })
    expect(open.success).toBe(true)

    const signedIn = await waitFor(async () => {
      const s = await kioskStatus()
      return s.loggedIn === 'yes' ? s : null
    }, 60_000, 'loggedIn yes after auto-login')
    expect(signedIn.state).toBe('running')

    // The form POSTed the exact credentials — including the $-substitution sequences.
    expect(dash.record.loginPosts).toEqual([[LOGIN_USER, LOGIN_PASS]])

    // The session cookie survives; navigating to /whoami renders the signed-in title.
    const whoami = await invoke('kiosk_open', { id: KIOSK_ID, url: dash.url('/whoami'), limits, autoRelaunch: false, login: null, hidden: true })
    expect(whoami.success).toBe(true)
    const title = await waitFor(async () => {
      const s = await kioskStatus()
      return String(s.title).startsWith('Signed in as') ? s.title : null
    }, 30_000, 'signed-in whoami title')
    expect(title).toBe(`Signed in as ${LOGIN_USER}`)
  })

  test('kiosk_reload records the caller reason', async () => {
    const r = await invoke('kiosk_reload', { id: KIOSK_ID, reason: 'operator-review' })
    expect(r.success).toBe(true)
    const s = await kioskStatus()
    expect(s.lastReloadReason).toBe('operator-review')
  })

  test('render-process-gone is recovered in place (crash reload, still running)', async () => {
    const before = Number((await kioskStatus()).reloadCount)
    await app!.evaluate(
      ({ BrowserWindow }, prefix: string) => {
        const kiosk = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
        if (!kiosk) throw new Error('no kiosk window to crash')
        kiosk.webContents.forcefullyCrashRenderer()
      },
      dash.url('/'),
    )
    const recovered = await waitFor(async () => {
      const s = await kioskStatus()
      return Number(s.reloadCount) === before + 1 && s.lastReloadReason === 'crash' && s.state === 'running' ? s : null
    }, 60_000, 'crash recovery reload')
    expect(String(recovered.lastError)).toContain('renderer gone')
    expect(recovered.url).toBe(dash.url('/whoami'))
  })

  test('worker stop closes the shell kiosk; kiosk_close is then a clean no-op; nothing is left behind', async () => {
    const stopped = await workerInvoke('stop', {})
    expect(stopped.success).toBe(true)

    const status = await kioskStatus()
    expect(status).toMatchObject({ success: true, state: 'stopped', url: '', heapUsedMb: 0 })

    const closed = await invoke('kiosk_close', { id: KIOSK_ID })
    expect(closed).toMatchObject({ success: true, closed: false })

    const windows = await app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((w) => w.getTitle() === 'FengYu Kiosk'))
    expect(windows).toHaveLength(0)
  })

  // ── load-failure recovery + exit affordances (REAL windows, hidden test hook) ──

  /** The hidden kiosk window currently showing our data: error page, or null. */
  const errorPageWindow = () => app!.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('data:text/html'))
    if (!win) return null
    return win.webContents.executeJavaScript(`({
      title: document.getElementById('kiosk-title') && document.getElementById('kiosk-title').textContent,
      host: document.getElementById('kiosk-host') && document.getElementById('kiosk-host').textContent,
      reason: document.getElementById('kiosk-reason') && document.getElementById('kiosk-reason').textContent,
      code: document.getElementById('kiosk-code') && document.getElementById('kiosk-code').textContent,
      countdown: document.getElementById('kiosk-countdown') && document.getElementById('kiosk-countdown').textContent,
      retryBtn: !!document.getElementById('kiosk-retry-btn'),
      exitBtn: !!document.getElementById('kiosk-exit-btn'),
      overlayInjected: !!document.getElementById('fengyu-kiosk-exit-host'),
    })`)
  })

  test('an unreachable host shows the in-app error page (not a blank screen) and keeps restarting', async () => {
    const port = await reserveClosedPort()
    const open = await invoke('kiosk_open', {
      id: KIOSK_ID,
      url: `http://127.0.0.1:${port}/board`,
      limits,
      autoRelaunch: false,
      login: null,
      hidden: true,
    })
    // The kiosk IS open — the window shows the error page and self-heals — but it is not
    // running: state 'restarting' with the mapped net error in lastError.
    expect(open.success).toBe(true)
    expect(open.state).toBe('restarting')
    expect(String(open.lastError)).toContain('ERR_CONNECTION_REFUSED')

    const page = await waitFor(errorPageWindow, 15_000, 'the in-app error page to render')
    expect(page!.title).toBe('Cannot open the dashboard')
    expect(page!.host).toBe(`127.0.0.1:${port}`)
    expect(page!.reason).toBe('Could not connect to the server')
    expect(page!.code).toBe('ERR_CONNECTION_REFUSED')
    expect(page!.retryBtn).toBe(true)
    expect(page!.exitBtn).toBe(true)
    // The exit overlay is NOT injected on the error page (the page has its own Exit button).
    expect(page!.overlayInjected).toBe(false)

    // The retry countdown matches the armed backoff (first retry is 5s out).
    expect(page!.countdown).toMatch(/Retrying in [1-5]s/)

    // And the failure is visible through the plain kiosk_status surface too.
    const status = await kioskStatus()
    expect(status).toMatchObject({ state: 'restarting', url: '', lastError: 'load failed: ERR_CONNECTION_REFUSED' })
  })

  test('a later-reachable URL recovers by itself (the retry loop heals the kiosk)', async () => {
    const port = await reserveClosedPort()
    await invoke('kiosk_open', { id: KIOSK_ID, url: `http://127.0.0.1:${port}/late`, limits, autoRelaunch: false, login: null, hidden: true })
    expect((await kioskStatus()).state).toBe('restarting')

    // "The network comes back": start serving on the very port the kiosk is retrying.
    const late = await startDashboardOn(port)

    try {
      const recovered = await waitFor(async () => {
        const s = await kioskStatus()
        return s.state === 'running' && s.lastError === '' ? s : null
      }, 45_000, 'the retry loop to reach the server that came back')
      expect(recovered.title).toBe('Recovered Board')

      // The real page is back WITH the exit overlay injected into it.
      const overlay = await app!.evaluate(({ BrowserWindow }, prefix: string) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
        if (!win) return null
        return win.webContents.executeJavaScript(`({
          overlay: !!document.getElementById('fengyu-kiosk-exit-host'),
          zTop: getComputedStyle(document.getElementById('fengyu-kiosk-exit-host')).zIndex,
          escHint: typeof window.__fengyuKioskEscHint,
        })`)
      }, late.url('/late'))
      expect(overlay!.overlay).toBe(true)
      expect(overlay!.zTop).toBe('2147483647')
      expect(overlay!.escHint).toBe('function')
    } finally {
      await late.close()
    }
  })

  test('the overlay exit action closes the kiosk exactly like kiosk_close', async () => {
    // Reopen on the still-running steady dashboard (the late server was stopped above;
    // reapply also revives an entry that fell over onto the error page meanwhile).
    const open = await invoke('kiosk_open', { id: KIOSK_ID, url: dash.url('/'), limits, autoRelaunch: false, login: null, hidden: true })
    expect(open).toMatchObject({ success: true, state: 'running' })

    // What the overlay button's click handler does (the shadow root is closed to the page):
    // set the polled action flag.
    await app!.evaluate(({ BrowserWindow }, prefix: string) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
      if (!win) throw new Error('no kiosk window for the exit action')
      return win.webContents.executeJavaScript('window.__fengyuKioskAction = "exit"')
    }, dash.url('/'))

    const stopped = await waitFor(async () => {
      const s = await kioskStatus()
      return s.state === 'stopped' ? s : null
    }, 10_000, 'the polled exit action to close the kiosk')
    expect(stopped).toMatchObject({ success: true, state: 'stopped', url: '', heapUsedMb: 0 })

    // Identical to kiosk_close afterwards: the entry is GONE (close, not crash-stop).
    const closed = await invoke('kiosk_close', { id: KIOSK_ID })
    expect(closed).toMatchObject({ success: true, closed: false, summary: `kiosk ${KIOSK_ID} was not open` })
    const windows = await app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((w) => w.getTitle() === 'FengYu Kiosk'))
    expect(windows).toHaveLength(0)
  })

  test('holding Esc for 2 seconds exits the kiosk; plain taps do nothing', async () => {
    const open = await invoke('kiosk_open', { id: KIOSK_ID, url: dash.url('/'), limits, autoRelaunch: false, login: null, hidden: true })
    expect(open).toMatchObject({ success: true, state: 'running' })

    // A plain tap (down+up immediately) must NOT close the kiosk.
    await app!.evaluate(({ BrowserWindow }, prefix: string) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
      if (!win) throw new Error('no kiosk window for the Esc tap')
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    }, dash.url('/'))
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect((await kioskStatus()).state).toBe('running')

    // Now HOLD: keyDown with no keyUp. The 2s hold exits exactly like kiosk_close.
    await app!.evaluate(({ BrowserWindow }, prefix: string) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
      if (!win) throw new Error('no kiosk window for the Esc hold')
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    }, dash.url('/'))
    const stopped = await waitFor(async () => {
      const s = await kioskStatus()
      return s.state === 'stopped' ? s : null
    }, 10_000, 'the Esc hold to exit the kiosk')
    expect(stopped).toMatchObject({ success: true, state: 'stopped', url: '' })
    const closed = await invoke('kiosk_close', { id: KIOSK_ID })
    expect(closed).toMatchObject({ success: true, closed: false })
  })

  // ── browser-style zoom (REAL hidden windows; the shell injects NO indicator — plugins
  //    render their own chrome from the fengyu:kiosk zoom events) ──

  /** The kiosk window's shell shadow host (the exit overlay), or null. */
  const kioskChrome = () => app!.evaluate(({ BrowserWindow }, prefix: string) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
    if (!win) return null
    return win.webContents.executeJavaScript(`({
      exitHost: !!document.getElementById('fengyu-kiosk-exit-host'),
    })`)
  }, dash.url('/'))

  /** One trusted key press (down+up) with modifiers through the REAL input pipeline. */
  const sendKey = (keyCode: string, mods: Array<'alt' | 'control' | 'meta' | 'shift'>) => app!.evaluate(
    ({ BrowserWindow }, payload: { prefix: string; keyCode: string; mods: Array<'alt' | 'control' | 'meta' | 'shift'> }) => {
      const kiosk = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(payload.prefix))
      if (!kiosk) throw new Error('no kiosk window to type into')
      for (const type of ['keyDown', 'keyUp'] as const) {
        kiosk.webContents.sendInputEvent({ type, keyCode: payload.keyCode, modifiers: payload.mods })
      }
    },
    { prefix: dash.url('/'), keyCode, mods },
  )

  test('Ctrl/Cmd + +/-/0 zooms the page and kiosk_status.zoomFactor follows', async () => {
    const open = await invoke('kiosk_open', { id: KIOSK_ID, url: dash.url('/'), limits, autoRelaunch: false, login: null, hidden: true })
    expect(open).toMatchObject({ success: true, state: 'running' })
    expect(Number(open.zoomFactor)).toBe(1)

    const mod = process.platform === 'darwin' ? 'meta' : 'control'
    const statusZoom = () => kioskStatus().then((s) => Number(s.zoomFactor))

    await sendKey('=', [mod])
    await waitFor(async () => (Math.abs(await statusZoom() - 1.1) < 1e-6 ? true : null), 10_000, 'Ctrl/Cmd+= to zoom to 1.1')
    // The exit overlay host (closed shadow DOM) is the only shell chrome on the page —
    // the old zoom indicator is gone from the shell.
    const chrome = await waitFor(async () => {
      const c = await kioskChrome()
      return c && c.exitHost ? c : null
    }, 10_000, 'the exit overlay host')
    expect(chrome!.exitHost).toBe(true)
    const zoomHostGone = await app!.evaluate(({ BrowserWindow }, prefix: string) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
      return win!.webContents.executeJavaScript('document.getElementById("fengyu-kiosk-zoom-host") === null')
    }, dash.url('/'))
    expect(zoomHostGone).toBe(true)

    await sendKey('=', [mod])
    await sendKey('=', [mod])
    await waitFor(async () => (Math.abs(await statusZoom() - 1.331) < 1e-6 ? true : null), 10_000, 'two more steps to 1.331')

    await sendKey('0', [mod])
    await waitFor(async () => (Math.abs(await statusZoom() - 1) < 1e-6 ? true : null), 10_000, 'Ctrl/Cmd+0 to reset to 1')

    await sendKey('-', [mod])
    await waitFor(async () => (Math.abs(await statusZoom() - 0.9091) < 1e-3 ? true : null), 10_000, 'Ctrl/Cmd+- to zoom out below 100 %')
    await sendKey('0', [mod])
    await waitFor(async () => (Math.abs(await statusZoom() - 1) < 1e-6 ? true : null), 10_000, 'reset back to 1')
  })

  test('a reload keeps the per-origin zoom', async () => {
    const mod = process.platform === 'darwin' ? 'meta' : 'control'
    const statusZoom = () => kioskStatus().then((s) => Number(s.zoomFactor))
    await sendKey('=', [mod])
    await sendKey('=', [mod])
    await waitFor(async () => (Math.abs(await statusZoom() - 1.21) < 1e-6 ? true : null), 10_000, 'zoom to 1.21')

    const reloaded = await invoke('kiosk_reload', { id: KIOSK_ID, reason: 'e2e-zoom' })
    expect(reloaded.success).toBe(true)
    await waitFor(async () => {
      const s = await kioskStatus()
      return s.lastReloadReason === 'e2e-zoom' ? s : null
    }, 30_000, 'the reload to settle')
    expect(Math.abs(Number((await kioskStatus()).zoomFactor) - 1.21)).toBeLessThan(1e-6)
  })

  test('the removed kiosk_monitor op is gone (no monitoring panel exists in the shell)', async () => {
    // kiosk_monitor no longer rides the kiosk route: the bridge hands it to the browser
    // dispatcher, which answers "unknown method" — the monitoring panel was removed from
    // the shell (a plugin can build its own panel from injected scripts + fengyu:kiosk
    // events). Ctrl/Cmd+Alt+M now falls through to the page untouched.
    const gone = await invoke('kiosk_monitor', { id: KIOSK_ID, visible: true })
    expect(gone.success).toBe(false)
    const panelGone = await app!.evaluate(({ BrowserWindow }, prefix: string) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith(prefix))
      return win!.webContents.executeJavaScript(
        'document.getElementById("fengyu-kiosk-monitor-host") === null && typeof window.__fengyuKioskMonitorState === "undefined"')
    }, dash.url('/'))
    expect(panelGone).toBe(true)
  })

  test('an app restart keeps the per-origin zoom', async () => {
    expect(Math.abs(Number((await kioskStatus()).zoomFactor) - 1.21)).toBeLessThan(1e-6)

    const closed = await invoke('kiosk_close', { id: KIOSK_ID })
    expect(closed).toMatchObject({ success: true, closed: true })

    await app!.close().catch(() => {})
    app = null
    const restartEnv = kioskLaunchEnv()
    // Same guard as beforeAll: this launch re-opens kiosks, so the hook env must ride along.
    assertKioskTestHidden(restartEnv)
    app = await electron.launch({
      args: ['--user-data-dir=' + profileDir, join(__dirname, '../../dist/main.js')],
      env: restartEnv,
    })
    const isAux = (w: Page) => w.url().startsWith('devtools://') || w.url().includes('splash.html')
    const first = await app.firstWindow()
    const win = isAux(first) ? await app.waitForEvent('window', { predicate: (w) => !isAux(w) }) : first
    await win.waitForLoadState('domcontentloaded', { timeout: 90_000 })

    const open = await invoke('kiosk_open', { id: KIOSK_ID, url: dash.url('/'), limits, autoRelaunch: false, login: null, hidden: true })
    expect(open).toMatchObject({ success: true, state: 'running' })
    // The zoom factor persisted per origin in the shared userData dir.
    await waitFor(async () => {
      const s = await kioskStatus()
      return Math.abs(Number(s.zoomFactor) - 1.21) < 1e-6 ? s : null
    }, 15_000, 'the stored zoom factor to re-apply after the restart')

    // Clean state for later readers of this spec run.
    await invoke('kiosk_close', { id: KIOSK_ID })
  })

  test('hidden kiosk windows are refused without FENGYU_KIOSK_TEST_HIDDEN=1 (real bridge)', async () => {
    // The main app is closed by now; boot a second one WITHOUT the hook env and confirm the
    // gate refuses the request before any window exists. This is the ONE intentional
    // hook-less launch in this spec — it must never create a kiosk (the shell refuses the
    // hidden open below, which the assertions check), so the kiosk-test guard does not apply.
    await app?.close().catch(() => {})
    app = null
    const app2 = await electron.launch({
      args: [join(__dirname, '../../dist/main.js')],
      env: { ...process.env, FENGYU_DEV_BACKEND: backend, FENGYU_BROWSER_BRIDGE_PORT: bridgePort, FENGYU_BROWSER_BRIDGE_TOKEN: bridgeToken, NODE_ENV: 'test' },
    })
    try {
      const isAux = (w: Page) => w.url().startsWith('devtools://') || w.url().includes('splash.html')
      const first = await app2.firstWindow()
      const win = isAux(first) ? await app2.waitForEvent('window', { predicate: (w) => !isAux(w) }) : first
      await win.waitForLoadState('domcontentloaded', { timeout: 90_000 })
      const port2 = await app2.evaluate(() => process.env.FENGYU_BROWSER_BRIDGE_PORT)
      const token2 = await app2.evaluate(() => process.env.FENGYU_BROWSER_BRIDGE_TOKEN)
      // In connect mode main.ts honours the pinned env, so port2 === bridgePort here.
      const res = await fetch(`http://127.0.0.1:${port2}/invoke`, {
        method: 'POST',
        headers: { 'X-Browser-Token': String(token2), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'kiosk_open',
          params: { id: KIOSK_ID, url: dash.url('/'), limits, autoRelaunch: false, login: null, hidden: true },
        }),
      })
      const refused = (await res.json()) as Record<string, unknown>
      expect(refused.success).toBe(false)
      expect(String(refused.summary)).toContain('FENGYU_KIOSK_TEST_HIDDEN=1')
      const titles = await app2.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()))
      expect(titles).not.toContain('FengYu Kiosk')
    } finally {
      await app2.close().catch(() => {})
    }
  })
})
