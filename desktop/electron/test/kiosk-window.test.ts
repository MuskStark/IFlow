import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * kiosk-window security + window posture. The electron module is fully mocked so the test
 * run never opens a real (fullscreen, always-on-top!) kiosk window on the developer screen.
 */
const captured = vi.hoisted(() => {
  const state = {
    windowOptions: null as Record<string, unknown> | null,
    alwaysOnTop: null as { level: string; value: boolean } | null,
    focused: 0,
    destroyed: 0,
    loadURL: vi.fn(async (_url?: string) => undefined),
    executeJavaScript: vi.fn(async () => null),
    reload: vi.fn(),
    getURL: vi.fn(() => 'https://kiosk.example.com/board'),
    getTitle: vi.fn(() => 'Board'),
    getOSProcessId: vi.fn(() => 4242),
    appMetrics: [
      { pid: 999, memory: { workingSetSize: 1_024 } },
      { pid: 4242, memory: { workingSetSize: 262_144 } }, // 256 MB in kB
    ],
    sendInputEvent: vi.fn(),
    openHandler: null as ((details: { url: string }) => { action: string }) | null,
    wcEvents: {} as Record<string, (...args: never[]) => void>,
    permissionCheck: null as ((permission: string) => boolean) | null,
    permissionRequest: null as ((permission: string) => void) | null,
    shellOpenExternal: vi.fn(),
  }
  return state
})

vi.mock('electron', () => ({
  shell: { openExternal: captured.shellOpenExternal },
  session: { defaultSession: {} },
  app: { getAppMetrics: vi.fn(() => captured.appMetrics) },
  BrowserWindow: vi.fn().mockImplementation(function (options: Record<string, unknown>) {
    captured.windowOptions = options
    captured.openHandler = null
    for (const k of Object.keys(captured.wcEvents)) delete captured.wcEvents[k]
    return {
      isDestroyed: vi.fn(() => captured.destroyed > 0),
      destroy: vi.fn(() => { captured.destroyed += 1 }),
      setAlwaysOnTop: vi.fn((value: boolean, level: string) => { captured.alwaysOnTop = { value, level } }),
      focus: vi.fn(() => { captured.focused += 1 }),
      on: vi.fn(),
      webContents: {
        loadURL: captured.loadURL,
        executeJavaScript: captured.executeJavaScript,
        reload: captured.reload,
        getURL: captured.getURL,
        getTitle: captured.getTitle,
        getOSProcessId: captured.getOSProcessId,
        sendInputEvent: captured.sendInputEvent,
        on: vi.fn((evt: string, fn: (...args: never[]) => void) => { captured.wcEvents[evt] = fn }),
        setWindowOpenHandler: vi.fn((fn: (details: { url: string }) => { action: string }) => {
          captured.openHandler = fn
        }),
        session: {
          setPermissionCheckHandler: vi.fn((fn: (permission: string) => boolean) => { captured.permissionCheck = fn }),
          setPermissionRequestHandler: vi.fn((fn: (permission: string) => void) => { captured.permissionRequest = fn }),
        },
      },
    }
  }),
}))

import { createKioskWindow } from '../src/kiosk/kiosk-window'

beforeEach(() => {
  captured.windowOptions = null
  captured.alwaysOnTop = null
  captured.focused = 0
  captured.destroyed = 0
  captured.loadURL.mockClear()
  captured.executeJavaScript.mockClear()
  captured.reload.mockClear()
  captured.getURL.mockClear()
  captured.sendInputEvent.mockClear()
  captured.shellOpenExternal.mockClear()
  captured.openHandler = null
  captured.permissionCheck = null
  captured.permissionRequest = null
  for (const k of Object.keys(captured.wcEvents)) delete captured.wcEvents[k]
})

describe('createKioskWindow window posture', () => {
  it('creates a locked fullscreen window with the documented BrowserWindow options', () => {
    const handle = createKioskWindow('wall-1')
    handle.evaluate('(1+1)')
    expect(captured.windowOptions).toMatchObject({
      kiosk: true,
      fullscreen: true,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      skipTaskbar: false,
      frame: false,
      show: true,
    })
    expect(captured.alwaysOnTop).toEqual({ value: true, level: 'screen-saver' })
    expect(captured.focused).toBe(1)
  })

  it('creates the test-hook window with show:false and the identical posture when hidden', () => {
    const handle = createKioskWindow('wall-1', true)
    void handle
    expect(captured.windowOptions).toMatchObject({
      kiosk: true,
      fullscreen: true,
      alwaysOnTop: true,
      frame: false,
      show: false,
    })
    const webPreferences = captured.windowOptions?.webPreferences as Record<string, unknown>
    expect(webPreferences).toMatchObject({ sandbox: true, contextIsolation: true })
  })

  it('puts the kiosk on its own persistent partition, sandboxed, with NO preload', () => {
    const handle = createKioskWindow('wall-1')
    void handle
    const webPreferences = captured.windowOptions?.webPreferences as Record<string, unknown>
    expect(webPreferences).toMatchObject({
      partition: 'persist:fengyu-kiosk-wall-1',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    })
    expect(webPreferences).not.toHaveProperty('preload')
  })

  it('sanitizes hostile ids into the partition name', () => {
    const handle = createKioskWindow('lobby lobby/../x')
    void handle
    const webPreferences = captured.windowOptions?.webPreferences as Record<string, unknown>
    // Spaces and slashes each become one underscore; the segment is bounded to 80 chars.
    expect(webPreferences.partition).toBe('persist:fengyu-kiosk-lobby_lobby_.._x')
  })

  it('registers default-deny permission handlers on the partition session', () => {
    const handle = createKioskWindow('wall-1')
    void handle
    expect(captured.permissionCheck).not.toBeNull()
    expect(captured.permissionRequest).not.toBeNull()
    // Deny EVERYTHING on a kiosk — including the clipboard-write and display-capture
    // allowances the main/AI sessions grant. Unattended third-party content.
    for (const permission of ['geolocation', 'media', 'clipboard-sanitized-write', 'display-capture', 'notifications', 'fullscreen']) {
      expect(captured.permissionCheck!(permission)).toBe(false)
    }
  })
})

describe('kiosk window navigation guards', () => {
  it('window.open: http(s) targets navigate the kiosk itself and are denied as windows', () => {
    const handle = createKioskWindow('wall-1')
    void handle
    expect(captured.openHandler).not.toBeNull()
    const decision = captured.openHandler!({ url: 'https://other.example.com/deep-link' })
    expect(decision).toEqual({ action: 'deny' })
    expect(captured.loadURL).toHaveBeenCalledWith('https://other.example.com/deep-link')
    // A kiosk never delegates to the system browser.
    expect(captured.shellOpenExternal).not.toHaveBeenCalled()
  })

  it('window.open: non-http(s) targets are denied without navigating anywhere', () => {
    const handle = createKioskWindow('wall-1')
    void handle
    const decision = captured.openHandler!({ url: 'file:///etc/passwd' })
    expect(decision).toEqual({ action: 'deny' })
    expect(captured.loadURL).not.toHaveBeenCalled()
    expect(captured.shellOpenExternal).not.toHaveBeenCalled()
  })

  it('will-navigate allows http(s) and blocks escapes from the web', () => {
    const handle = createKioskWindow('wall-1')
    void handle
    const willNavigate = captured.wcEvents['will-navigate'] as
      | ((e: { preventDefault: () => void }, url: string) => void)
      | undefined
    expect(willNavigate).toBeDefined()
    const blocked = vi.fn()
    willNavigate!({ preventDefault: blocked }, 'file:///etc/passwd')
    expect(blocked).toHaveBeenCalledTimes(1)
    const allowed = vi.fn()
    willNavigate!({ preventDefault: allowed }, 'http://other.example.com/')
    expect(allowed).not.toHaveBeenCalled()
  })
})

describe('kiosk window handle surface', () => {
  it('load/reload/url/title/evaluate delegate to webContents', async () => {
    const handle = createKioskWindow('wall-1')
    await handle.load('https://kiosk.example.com/board')
    expect(captured.loadURL).toHaveBeenCalledWith('https://kiosk.example.com/board')
    handle.reload()
    expect(captured.reload).toHaveBeenCalledTimes(1)
    expect(handle.url()).toBe('https://kiosk.example.com/board')
    expect(handle.title()).toBe('Board')
    captured.executeJavaScript.mockResolvedValueOnce(4)
    await expect(handle.evaluate('2+2')).resolves.toBe(4)
  })

  it('processHeapUsedMb converts the kB working set to MB', async () => {
    const handle = createKioskWindow('wall-1')
    await expect(handle.processHeapUsedMb()).resolves.toBe(256)
  })

  it('sendEnter emits a real keyDown/keyUp pair', () => {
    const handle = createKioskWindow('wall-1')
    handle.sendEnter()
    expect(captured.sendInputEvent).toHaveBeenCalledTimes(2)
    expect(captured.sendInputEvent.mock.calls.map((c) => c[0].type)).toEqual(['keyDown', 'keyUp'])
    expect(captured.sendInputEvent.mock.calls.every((c) => c[0].keyCode === 'Enter')).toBe(true)
  })

  it('destroy delegates to the window exactly once (double destroy is safe)', () => {
    const handle = createKioskWindow('wall-1')
    handle.destroy()
    handle.destroy()
    expect(captured.destroyed).toBe(1)
  })
})

describe('kiosk window load failure / navigation surface', () => {
  it('forwards main-frame did-fail-load with code, description and isMainFrame', () => {
    const handle = createKioskWindow('wall-1')
    const seen: Array<{ errorCode: number; description: string; isMainFrame: boolean }> = []
    handle.onDidFailLoad((info) => seen.push(info))
    const failLoad = captured.wcEvents['did-fail-load'] as
      | ((e: unknown, code: number, desc: string, url: string, main: boolean) => void)
      | undefined
    expect(failLoad).toBeDefined()
    failLoad!({}, -105, 'net::ERR_NAME_NOT_RESOLVED', 'https://kiosk.example.com/', true)
    failLoad!({}, -20, 'net::ERR_BLOCKED_BY_CLIENT', 'https://kiosk.example.com/', false)
    expect(seen).toEqual([
      { errorCode: -105, description: 'net::ERR_NAME_NOT_RESOLVED', isMainFrame: true },
      { errorCode: -20, description: 'net::ERR_BLOCKED_BY_CLIENT', isMainFrame: false },
    ])
  })

  it('forwards committed main-frame navigations to onDidNavigate', () => {
    const handle = createKioskWindow('wall-1')
    const seen: string[] = []
    handle.onDidNavigate((url) => seen.push(url))
    const didNavigate = captured.wcEvents['did-navigate'] as
      | ((e: unknown, url: string) => void)
      | undefined
    expect(didNavigate).toBeDefined()
    didNavigate!({}, 'https://kiosk.example.com/next')
    expect(seen).toEqual(['https://kiosk.example.com/next'])
  })

  it('injectExitOverlay runs the shadow-DOM overlay script through executeJavaScript', async () => {
    const handle = createKioskWindow('wall-1')
    await handle.injectExitOverlay()
    expect(captured.executeJavaScript).toHaveBeenCalledTimes(1)
    const script = String(captured.executeJavaScript.mock.calls[0][0])
    // Closed shadow root host + the no-privileged-bridge action flag + the Esc hint hook.
    expect(script).toContain("attachShadow({ mode: 'closed' })")
    expect(script).toContain('fengyu-kiosk-exit-host')
    expect(script).toContain("__fengyuKioskAction = 'exit'")
    expect(script).toContain('__fengyuKioskEscHint')
    expect(script).toContain('Release to cancel')
  })
})

describe('kiosk window Esc-held exit gesture', () => {
  const fireKey = (type: 'keyDown' | 'keyUp', key: string): void => {
    const handler = captured.wcEvents['before-input-event'] as
      | ((e: { preventDefault: () => void }, input: { type: string; key: string }) => void)
      | undefined
    handler?.({ preventDefault: () => {} }, { type, key })
  }

  it('is inert until enabled; a tap or a held F-key never fires the exit', async () => {
    vi.useFakeTimers()
    const handle = createKioskWindow('wall-1')
    const exited = vi.fn()
    handle.onEscapeHold(exited)
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(exited).not.toHaveBeenCalled() // disabled by default
    handle.setEscapeHoldEnabled(true)
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(500)
    fireKey('keyUp', 'Escape') // plain tap: released before the hold completes
    await vi.advanceTimersByTimeAsync(10_000)
    expect(exited).not.toHaveBeenCalled()
    fireKey('keyDown', 'F11') // never touches non-Esc keys
    await vi.advanceTimersByTimeAsync(10_000)
    expect(exited).not.toHaveBeenCalled()
  })

  it('fires the exit exactly once after a full 2s hold, with progress pushed to the hint', async () => {
    vi.useFakeTimers()
    const handle = createKioskWindow('wall-1')
    const exited = vi.fn()
    handle.onEscapeHold(exited)
    handle.setEscapeHoldEnabled(true)
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(exited).not.toHaveBeenCalled()
    // Progress updates ran through the guarded hint hook (pct grows with the hold).
    const hintCalls = captured.executeJavaScript.mock.calls.map((c) => String(c[0]))
      .filter((s) => s.includes('__fengyuKioskEscHint'))
    expect(hintCalls.length).toBeGreaterThanOrEqual(8)
    expect(Number(/\d+/.exec(hintCalls[hintCalls.length - 1])?.[0])).toBeGreaterThanOrEqual(40)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(exited).toHaveBeenCalledTimes(1)
    // Holding longer must not fire twice (auto-repeat keyDowns are ignored too).
    await vi.advanceTimersByTimeAsync(3_000)
    expect(exited).toHaveBeenCalledTimes(1)
  })

  it('ignores Escape auto-repeat keyDowns while a hold is already running', async () => {
    vi.useFakeTimers()
    const handle = createKioskWindow('wall-1')
    const exited = vi.fn()
    handle.onEscapeHold(exited)
    handle.setEscapeHoldEnabled(true)
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(300)
    fireKey('keyDown', 'Escape') // OS auto-repeat — must not restart the hold timer
    await vi.advanceTimersByTimeAsync(300)
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(1_400)
    expect(exited).toHaveBeenCalledTimes(1) // 300+300+1400 = 2000ms after the FIRST keyDown
  })

  it('releasing the key hides the hint and re-arming works for a second hold', async () => {
    vi.useFakeTimers()
    const handle = createKioskWindow('wall-1')
    const exited = vi.fn()
    handle.onEscapeHold(exited)
    handle.setEscapeHoldEnabled(true)
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(1_000)
    fireKey('keyUp', 'Escape')
    const hintCalls = captured.executeJavaScript.mock.calls.map((c) => String(c[0]))
      .filter((s) => s.includes('__fengyuKioskEscHint'))
    expect(hintCalls[hintCalls.length - 1]).toContain('(-1)') // hide hint on release
    await vi.advanceTimersByTimeAsync(10_000)
    expect(exited).not.toHaveBeenCalled()
    // A second hold still completes.
    fireKey('keyDown', 'Escape')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(exited).toHaveBeenCalledTimes(1)
  })

  it('disabling mid-hold cancels the pending exit and never evaluates a destroyed page', () => {
    vi.useFakeTimers()
    const handle = createKioskWindow('wall-1')
    const exited = vi.fn()
    handle.onEscapeHold(exited)
    handle.setEscapeHoldEnabled(true)
    fireKey('keyDown', 'Escape')
    vi.advanceTimersByTime(1_000)
    handle.setEscapeHoldEnabled(false)
    vi.advanceTimersByTime(10_000)
    expect(exited).not.toHaveBeenCalled()
  })
})
