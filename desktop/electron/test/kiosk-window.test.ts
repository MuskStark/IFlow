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
    shown: 0,
    showInactive: 0,
    moveTop: 0,
    destroyed: 0,
    /** The fake reports visibility from this flag (derived from `show` on construction). */
    visible: false,
    /** Test overrides simulating a window that misreports its state despite its options. */
    visibleOverride: null as boolean | null,
    windowStateOverride: null as { fullScreen: boolean; kiosk: boolean } | null,
    windowState: { fullScreen: true, kiosk: true },
    fullScreenSet: [] as boolean[],
    kioskSet: [] as boolean[],
    /** Fake display list for the hidden window's off-screen origin computation. */
    screenDisplays: [] as Array<{ bounds: { x: number; y: number; width: number; height: number } }>,
    getAllDisplays: vi.fn((): Array<{ bounds: { x: number; y: number; width: number; height: number } }> => state.screenDisplays),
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
    permissionCheck: null as
      ((_contents: unknown, permission: string, requestingOrigin: string, details: unknown) => boolean) | null,
    permissionRequest: null as
      ((_contents: unknown, permission: string, callback: (allow: boolean) => void, details: unknown) => void) | null,
    shellOpenExternal: vi.fn(),
    visualZoomLimits: null as { min: number; max: number } | null,
    zoomFactor: 1,
  }
  return state
})

vi.mock('electron', () => ({
  shell: { openExternal: captured.shellOpenExternal },
  session: { defaultSession: {} },
  app: { getAppMetrics: vi.fn(() => captured.appMetrics) },
  screen: { getAllDisplays: captured.getAllDisplays },
  BrowserWindow: vi.fn().mockImplementation(function (options: Record<string, unknown>) {
    captured.windowOptions = options
    captured.openHandler = null
    captured.visualZoomLimits = null
    captured.zoomFactor = 1
    // Like Electron: the constructor's fullscreen/kiosk/show options are observable
    // immediately through isFullScreen()/isKiosk()/isVisible(). Overrides simulate a
    // window that misreports its state despite its (hidden) options.
    captured.windowState = captured.windowStateOverride
      ?? { fullScreen: options.fullscreen === true, kiosk: options.kiosk === true }
    captured.visible = captured.visibleOverride ?? options.show === true
    captured.fullScreenSet = []
    captured.kioskSet = []
    for (const k of Object.keys(captured.wcEvents)) delete captured.wcEvents[k]
    return {
      isDestroyed: vi.fn(() => captured.destroyed > 0),
      destroy: vi.fn(() => { captured.destroyed += 1 }),
      setAlwaysOnTop: vi.fn((value: boolean, level: string) => { captured.alwaysOnTop = { value, level } }),
      focus: vi.fn(() => { captured.focused += 1 }),
      show: vi.fn(() => { captured.shown += 1 }),
      showInactive: vi.fn(() => { captured.showInactive += 1 }),
      moveTop: vi.fn(() => { captured.moveTop += 1 }),
      isVisible: vi.fn(() => captured.visible),
      isFullScreen: vi.fn(() => captured.windowState.fullScreen),
      setFullScreen: vi.fn((flag: boolean) => {
        captured.windowState.fullScreen = flag
        captured.fullScreenSet.push(flag)
      }),
      isKiosk: vi.fn(() => captured.windowState.kiosk),
      setKiosk: vi.fn((flag: boolean) => {
        captured.windowState.kiosk = flag
        captured.kioskSet.push(flag)
      }),
      on: vi.fn(),
      webContents: {
        loadURL: captured.loadURL,
        executeJavaScript: captured.executeJavaScript,
        reload: captured.reload,
        getURL: captured.getURL,
        getTitle: captured.getTitle,
        getOSProcessId: captured.getOSProcessId,
        sendInputEvent: captured.sendInputEvent,
        setZoomFactor: vi.fn((factor: number) => { captured.zoomFactor = factor }),
        setVisualZoomLevelLimits: vi.fn((min: number, max: number) => {
          captured.visualZoomLimits = { min, max }
          return Promise.resolve()
        }),
        on: vi.fn((evt: string, fn: (...args: never[]) => void) => { captured.wcEvents[evt] = fn }),
        setWindowOpenHandler: vi.fn((fn: (details: { url: string }) => { action: string }) => {
          captured.openHandler = fn
        }),
        session: {
          setPermissionCheckHandler: vi.fn((fn: NonNullable<typeof captured.permissionCheck>) => { captured.permissionCheck = fn }),
          setPermissionRequestHandler: vi.fn((fn: NonNullable<typeof captured.permissionRequest>) => { captured.permissionRequest = fn }),
        },
      },
    }
  }),
}))

import { createKioskWindow, buildKioskWindowOptions, HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE } from '../src/kiosk/kiosk-window'

beforeEach(() => {
  captured.windowOptions = null
  captured.alwaysOnTop = null
  captured.focused = 0
  captured.shown = 0
  captured.showInactive = 0
  captured.moveTop = 0
  captured.destroyed = 0
  captured.visible = false
  captured.visibleOverride = null
  captured.windowStateOverride = null
  captured.windowState = { fullScreen: true, kiosk: true }
  captured.screenDisplays = [
    { bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
    { bounds: { x: 2560, y: 0, width: 1920, height: 1080 } },
  ]
  captured.getAllDisplays.mockClear()
  captured.getAllDisplays.mockImplementation(() => captured.screenDisplays)
  captured.fullScreenSet = []
  captured.kioskSet = []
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

  it('creates the hidden test window with NO surfacing posture: no kiosk/fullscreen/always-on-top, show:false, off-screen', () => {
    const handle = createKioskWindow('wall-1', true)
    void handle
    const o = captured.windowOptions
    // On macOS kiosk:true / fullscreen:true in the constructor override show:false, so the
    // hidden hook must drop the flags entirely — belt-and-braces asserted literally here.
    expect(o?.kiosk).toBe(false)
    expect(o?.fullscreen).toBe(false)
    expect(o?.alwaysOnTop).toBe(false)
    expect(o?.show).toBe(false)
    expect(o?.skipTaskbar).toBe(true)
    expect(o?.focusable).toBe(false)
    expect(o?.frame).toBe(false)
    // Off-screen: right of the rightmost display edge (2560+1920) + margin, below the
    // deepest bottom edge (1440) + margin — from the fake screen.getAllDisplays().
    expect(o?.x).toBe(4480 + 10_000)
    expect(o?.y).toBe(1440 + 10_000)
    // A sane page size so polling/layout still behave like the real window.
    expect(o?.width).toBe(1280)
    expect(o?.height).toBe(800)
    // The real-mode posture calls never happen on a hidden window.
    expect(captured.alwaysOnTop).toBeNull()
    expect(captured.focused).toBe(0)
    const webPreferences = o?.webPreferences as Record<string, unknown>
    expect(webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, backgroundThrottling: false })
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

  it('registers permission handlers that deny everything except the allowlist', () => {
    const handle = createKioskWindow('wall-1', false, ['fullscreen'])
    void handle
    expect(captured.permissionCheck).not.toBeNull()
    expect(captured.permissionRequest).not.toBeNull()
    // Deny EVERYTHING on a kiosk except the entry's allowlist ('fullscreen' — presentation/
    // demo mode via element.requestFullscreen) — including the clipboard-write and
    // display-capture allowances the main/AI sessions grant. Unattended third-party content.
    const denied = [
      'geolocation', 'media', 'mediaKeySystem', 'clipboard-sanitized-write', 'display-capture',
      'notifications', 'pointerLock', 'window-management', 'accessibility-events', 'idle-detection',
    ]
    const origin = 'https://kiosk.example.com/'
    for (const permission of denied) {
      expect(captured.permissionCheck!(null, permission, origin, {})).toBe(false)
    }
    expect(captured.permissionCheck!(null, 'fullscreen', origin, {})).toBe(true)

    const granted: Array<{ permission: string; allow: boolean }> = []
    const request = (permission: string): void => {
      captured.permissionRequest!(null, permission, (allow) => granted.push({ permission, allow }), {})
    }
    for (const permission of denied) request(permission)
    request('fullscreen')
    expect(granted).toEqual([
      ...denied.map((permission) => ({ permission, allow: false })),
      { permission: 'fullscreen', allow: true },
    ])
  })

  it('grants only what the kiosk entry allowlists: permissions:[] denies even fullscreen', () => {
    const handle = createKioskWindow('wall-1', false, [])
    void handle
    const origin = 'https://kiosk.example.com/'
    for (const permission of ['fullscreen', 'geolocation', 'media']) {
      expect(captured.permissionCheck!(null, permission, origin, {})).toBe(false)
      captured.permissionRequest!(null, permission, (allow) => expect(allow).toBe(false), {})
    }
  })

  it('defaults to the fullscreen allowlist when the entry passes no list (back-compat)', () => {
    const handle = createKioskWindow('wall-1')
    void handle
    const origin = 'https://kiosk.example.com/'
    expect(captured.permissionCheck!(null, 'fullscreen', origin, {})).toBe(true)
    expect(captured.permissionCheck!(null, 'media', origin, {})).toBe(false)
  })
})

describe('createKioskWindow hidden test hook (can never surface)', () => {
  it('builds two explicit option sets; the hidden set carries no fullscreen-ish flag', () => {
    const sets = buildKioskWindowOptions('wall-1')
    expect(sets.real).toMatchObject({ kiosk: true, fullscreen: true, alwaysOnTop: true, show: true })
    for (const flag of ['kiosk', 'fullscreen', 'alwaysOnTop'] as const) {
      expect(sets.hidden[flag]).toBeFalsy()
    }
    expect(sets.hidden.show).toBe(false)
    // Identical security posture in both sets.
    const realPrefs = sets.real.webPreferences as Record<string, unknown>
    const hiddenPrefs = sets.hidden.webPreferences as Record<string, unknown>
    expect(realPrefs.partition).toBe('persist:fengyu-kiosk-wall-1')
    expect(hiddenPrefs.partition).toBe(realPrefs.partition)
    expect(hiddenPrefs.sandbox).toBe(true)
    expect(hiddenPrefs.contextIsolation).toBe(true)
    expect(hiddenPrefs).not.toHaveProperty('preload')
  })

  it('destroys a hidden window that reports visible right after creation and aborts with the fixed error', () => {
    captured.visibleOverride = true
    expect(() => createKioskWindow('wall-1', true)).toThrow(HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE)
    expect(captured.destroyed).toBe(1)
    expect(captured.focused).toBe(0)
    expect(captured.shown).toBe(0)
    expect(captured.alwaysOnTop).toBeNull()
  })

  it('aborts when a hidden window reports fullscreen or kiosk posture even while invisible', () => {
    captured.windowStateOverride = { fullScreen: true, kiosk: false }
    expect(() => createKioskWindow('wall-1', true)).toThrow(HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE)
    captured.windowStateOverride = { fullScreen: false, kiosk: true }
    expect(() => createKioskWindow('wall-1', true)).toThrow(HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE)
    expect(captured.destroyed).toBe(2)
  })

  it('falls back to a fixed far off-screen origin when the screen API is not ready', () => {
    captured.getAllDisplays.mockImplementation(() => { throw new Error('screen API unavailable before app ready') })
    const handle = createKioskWindow('wall-1', true)
    void handle
    expect(captured.windowOptions?.x).toBe(-32_000)
    expect(captured.windowOptions?.y).toBe(-32_000)
  })

  it('never surfaces the hidden window across HTML-fullscreen transitions and load/crash events', () => {
    const handle = createKioskWindow('wall-1', true)
    // Fire every event class the entry listens to; none of them may surface the window.
    const fire = (evt: string, ...args: unknown[]): void => {
      const handler = captured.wcEvents[evt] as unknown as ((...a: unknown[]) => void) | undefined
      handler?.(...args)
    }
    captured.windowState = { fullScreen: false, kiosk: false } // as if the posture had been lost
    fire('enter-html-full-screen', {})
    fire('leave-html-full-screen', {})
    fire('did-finish-load')
    fire('did-fail-load', {}, -105, 'net::ERR_NAME_NOT_RESOLVED', 'https://kiosk.example.com/', true)
    fire('did-navigate', {}, 'https://kiosk.example.com/next')
    fire('render-process-gone', {}, { reason: 'crashed' })
    fire('zoom-changed', {}, 'in')
    expect(captured.fullScreenSet).toEqual([])
    expect(captured.kioskSet).toEqual([])
    expect(captured.focused).toBe(0)
    expect(captured.shown).toBe(0)
    expect(captured.showInactive).toBe(0)
    expect(captured.moveTop).toBe(0)
    expect(captured.alwaysOnTop).toBeNull()
    expect(captured.destroyed).toBe(0)
    void handle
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

describe('kiosk window HTML fullscreen posture', () => {
  /** Fire one of the webContents HTML-fullscreen transitions (granted via the permission). */
  const fireHtmlFullscreen = (evt: 'enter-html-full-screen' | 'leave-html-full-screen'): void => {
    const handler = captured.wcEvents[evt] as ((e: unknown) => void) | undefined
    expect(handler).toBeDefined()
    handler?.({})
  }

  it('observes both HTML fullscreen transitions (enter + leave)', () => {
    createKioskWindow('wall-1')
    expect(captured.wcEvents['enter-html-full-screen']).toBeDefined()
    expect(captured.wcEvents['leave-html-full-screen']).toBeDefined()
  })

  it('re-asserts kiosk + fullscreen when a page exits HTML fullscreen (Esc in the page)', () => {
    createKioskWindow('wall-1')
    // The macOS mapping: leaving HTML fullscreen on an already-fullscreen kiosk window can
    // drop the OS-level fullscreen/kiosk state with it. The fake simulates that aftermath:
    // by the time the event fires, the window reports neither fullscreen nor kiosk.
    captured.windowState = { fullScreen: false, kiosk: false }
    fireHtmlFullscreen('leave-html-full-screen')
    expect(captured.fullScreenSet).toEqual([true])
    expect(captured.kioskSet).toEqual([true])
    expect(captured.windowState).toEqual({ fullScreen: true, kiosk: true })
  })

  it('re-asserts the same posture on enter when the window already lost it', () => {
    createKioskWindow('wall-1')
    captured.windowState = { fullScreen: false, kiosk: false }
    fireHtmlFullscreen('enter-html-full-screen')
    expect(captured.fullScreenSet).toEqual([true])
    expect(captured.kioskSet).toEqual([true])
  })

  it('is a no-op while the kiosk posture already holds (no flicker, no redundant calls)', () => {
    createKioskWindow('wall-1')
    fireHtmlFullscreen('enter-html-full-screen')
    fireHtmlFullscreen('leave-html-full-screen')
    expect(captured.fullScreenSet).toEqual([])
    expect(captured.kioskSet).toEqual([])
  })

  it('ignores the transitions on a destroyed window', () => {
    const handle = createKioskWindow('wall-1')
    handle.destroy()
    fireHtmlFullscreen('leave-html-full-screen')
    fireHtmlFullscreen('enter-html-full-screen')
    expect(captured.fullScreenSet).toEqual([])
    expect(captured.kioskSet).toEqual([])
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
    // kiosk_eval runs with the user-gesture flag through to executeJavaScript.
    await handle.evaluate('pickFile()', true)
    expect(captured.executeJavaScript).toHaveBeenLastCalledWith('pickFile()', true)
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

describe('kiosk window zoom shortcuts', () => {
  /** The shared before-input-event handler; `input` mirrors Electron's Input shape. */
  const fireKey = (
    input: { type: string; key: string; code?: string; control?: boolean; meta?: boolean; alt?: boolean; shift?: boolean },
  ): { preventDefault: () => void; prevented: boolean } => {
    const handler = captured.wcEvents['before-input-event'] as
      | ((e: { preventDefault: () => void }, input: Record<string, unknown>) => void)
      | undefined
    const prevented = { current: false }
    handler?.({ preventDefault: () => { prevented.current = true } }, {
      code: '', control: false, meta: false, alt: false, shift: false, isAutoRepeat: false,
      ...input,
    })
    return { preventDefault: () => {}, get prevented() { return prevented.current } }
  }

  const fireZoomChanged = (direction: 'in' | 'out'): void => {
    const handler = captured.wcEvents['zoom-changed'] as ((e: unknown, dir: string) => void) | undefined
    handler?.({}, direction)
  }

  it('pins visual zoom off so pinch arrives as zoom-changed (layout zoom, like Chrome)', () => {
    createKioskWindow('wall-1')
    expect(captured.visualZoomLimits).toEqual({ min: 1, max: 1 })
  })

  it('Ctrl/Cmd + =/+ and numpad variants zoom in; Ctrl/Cmd + - and numpad zoom out', () => {
    const handle = createKioskWindow('wall-1')
    handle.setZoomEnabled(true)
    const commands: Array<[string, string]> = []
    handle.onZoomCommand((direction, source) => commands.push([direction, source]))

    expect(fireKey({ type: 'keyDown', key: '=', control: true }).prevented).toBe(true)
    expect(fireKey({ type: 'keyDown', key: '+', meta: true }).prevented).toBe(true)
    expect(fireKey({ type: 'keyDown', key: '+', code: 'NumpadAdd', control: true }).prevented).toBe(true)
    expect(fireKey({ type: 'keyDown', key: '-', code: 'NumpadSubtract', control: true }).prevented).toBe(true)
    expect(fireKey({ type: 'keyDown', key: '-', control: true }).prevented).toBe(true)
    expect(commands).toEqual([
      ['in', 'key'], ['in', 'key'], ['in', 'key'], ['out', 'key'], ['out', 'key'],
    ])
  })

  it('Ctrl/Cmd + 0 resets, key auto-repeat keeps stepping, keyUp is ignored', () => {
    const handle = createKioskWindow('wall-1')
    handle.setZoomEnabled(true)
    const commands: string[] = []
    handle.onZoomCommand((direction) => commands.push(direction))
    expect(fireKey({ type: 'keyDown', key: '0', control: true }).prevented).toBe(true)
    expect(fireKey({ type: 'keyDown', key: '0', code: 'Numpad0', meta: true }).prevented).toBe(true)
    expect(commands).toEqual(['reset', 'reset'])

    // Auto-repeat (held key) zooms repeatedly, like a browser.
    const repeat = { type: 'keyDown', key: '=', control: true, isAutoRepeat: true }
    expect(fireKey(repeat).prevented).toBe(true)
    expect(commands).toEqual(['reset', 'reset', 'in'])

    // keyUp of the same combo does nothing and is not swallowed.
    expect(fireKey({ type: 'keyUp', key: '=', control: true }).prevented).toBe(false)
    expect(commands).toEqual(['reset', 'reset', 'in'])
  })

  it('plain keys and Alt/Shift combos stay with the page (no preventDefault)', () => {
    const handle = createKioskWindow('wall-1')
    handle.setZoomEnabled(true)
    const commands: Array<[string, string]> = []
    handle.onZoomCommand((direction, source) => commands.push([direction, source]))
    expect(fireKey({ type: 'keyDown', key: '=', control: false }).prevented).toBe(false)
    // Ctrl/Cmd+Alt+M belonged to the removed monitoring panel — it reaches the page now.
    expect(fireKey({ type: 'keyDown', key: 'm', alt: true, control: true }).prevented).toBe(false)
    expect(fireKey({ type: 'keyDown', key: '=', alt: true, control: true }).prevented).toBe(false)
    expect(fireKey({ type: 'keyDown', key: '=', shift: true, control: true }).prevented).toBe(false)
    expect(commands).toEqual([])
  })

  it('disabled zoom (allowZoom:false) lets the keys fall through to the page', () => {
    const handle = createKioskWindow('wall-1')
    handle.setZoomEnabled(false)
    const commands: string[] = []
    handle.onZoomCommand((direction) => commands.push(direction))
    expect(fireKey({ type: 'keyDown', key: '=', control: true }).prevented).toBe(false)
    expect(commands).toEqual([])
    fireZoomChanged('in') // wheel/pinch while disabled: ignored too
    expect(commands).toEqual([])
  })

  it('Ctrl+wheel and trackpad pinch arrive as zoom-changed and are forwarded', () => {
    const handle = createKioskWindow('wall-1')
    handle.setZoomEnabled(true)
    const commands: Array<[string, string]> = []
    handle.onZoomCommand((direction, source) => commands.push([direction, source]))
    fireZoomChanged('in')
    fireZoomChanged('out')
    expect(commands).toEqual([['in', 'wheel'], ['out', 'wheel']])
  })

  it('applyZoom drives setZoomFactor and zoomFactor() reports the applied factor', () => {
    const handle = createKioskWindow('wall-1')
    expect(handle.zoomFactor()).toBe(1)
    handle.applyZoom(1.21)
    expect(handle.zoomFactor()).toBe(1.21)
    handle.applyZoom(0) // non-factors are ignored
    expect(handle.zoomFactor()).toBe(1.21)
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
