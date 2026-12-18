import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { KioskStateStore } from '../src/kiosk/kiosk-zoom'
import { injectionStyleId } from '../src/kiosk/kiosk-inject'

/**
 * Kiosk lifecycle tests. The kiosk-window module is mocked with a scriptable fake handle so
 * NOTHING visible is ever opened by the test run — a real kiosk window would take over the
 * developer's screen (fullscreen + always-on-top). All timing goes through vitest fake timers.
 */

const createKioskWindowMock = vi.hoisted(() => vi.fn())
/** Mirrors HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE from the real kiosk-window module (pinned there). */
const HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE = vi.hoisted(() =>
  'hidden kiosk window unexpectedly became visible; aborting so the developer\'s screen is not taken over')
vi.mock('../src/kiosk/kiosk-window', () => ({
  createKioskWindow: createKioskWindowMock,
  systemLocale: () => 'en',
  isChineseLocale: (locale: string) => /^zh\b/i.test(locale),
  HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE,
}))

const { KioskManager } = await import('../src/kiosk/kiosk-manager')

/** True when an evaluate payload is a `fengyu:kiosk` event dispatch (bootstrap + CustomEvent). */
const isKioskEventScript = (script: string): boolean => script.includes("new CustomEvent('fengyu:kiosk'")
const isKioskEventOfType = (script: string, type: string): boolean =>
  isKioskEventScript(script) && script.includes(`"type":"${type}"`)

/** Scriptable fake kiosk window: records calls, replays queued evaluate answers. */
class FakeWindow {
  static all: FakeWindow[] = []
  destroyed = false
  currentUrl = ''
  currentTitle = 'Board'
  loadCalls: string[] = []
  loadFailures: Array<() => void> = []
  reloadCalls: string[] = []
  evals: string[] = []
  /** The userGesture flag of each evaluate call, aligned with `evals`. */
  gestureFlags: boolean[] = []
  /** Popped (in order) for each evaluate call; a function answer receives the script. */
  answers: Array<unknown> = []
  /** Fallback when the queue is empty; null → evaluate resolves null. */
  handler: ((script: string) => unknown) | null = null
  /** Recorded by injectExitOverlay so tests can assert per-load overlay injection. */
  overlaysInjected = 0
  escapeHoldEnabled: boolean | null = null
  zoomEnabled: boolean | null = null
  zoomFactorValue = 1
  applyZoomCalls: number[] = []
  private loadCbs: Array<() => void> = []
  private failCbs: Array<(info: { errorCode: number; description: string; isMainFrame: boolean }) => void> = []
  private navCbs: Array<(url: string) => void> = []
  private renderCbs: Array<(reason: string) => void> = []
  private closedCbs: Array<() => void> = []
  private escCbs: Array<() => void> = []
  private zoomCbs: Array<(direction: 'in' | 'out' | 'reset', source: 'key' | 'wheel') => void> = []

  constructor() { FakeWindow.all.push(this) }

  async load(url: string): Promise<void> {
    this.loadCalls.push(url)
    this.currentUrl = url
  }

  reload(): void {
    this.reloadCalls.push('reload')
  }

  url(): string { return this.destroyed ? '' : this.currentUrl }
  title(): string { return this.currentTitle }

  async evaluate<T>(script: string, userGesture = false): Promise<T> {
    this.evals.push(script)
    this.gestureFlags.push(userGesture)
    if (this.answers.length > 0) {
      const next = this.answers.shift()
      return (typeof next === 'function' ? (next as (s: string) => unknown)(script) : next) as T
    }
    return (this.handler ? this.handler(script) : null) as T
  }

  async processHeapUsedMb(): Promise<number | null> { return null }
  sendEnter(): void { this.enterPressed = true }
  enterPressed = false

  onDidLoad(cb: () => void): void { this.loadCbs.push(cb) }
  onDidFailLoad(cb: (info: { errorCode: number; description: string; isMainFrame: boolean }) => void): void { this.failCbs.push(cb) }
  onDidNavigate(cb: (url: string) => void): void { this.navCbs.push(cb) }
  onRenderGone(cb: (reason: string) => void): void { this.renderCbs.push(cb) }
  onClosed(cb: () => void): void { this.closedCbs.push(cb) }
  async injectExitOverlay(): Promise<void> { this.overlaysInjected += 1 }
  setEscapeHoldEnabled(enabled: boolean): void { this.escapeHoldEnabled = enabled }
  onEscapeHold(cb: () => void): void { this.escCbs.push(cb) }
  setZoomEnabled(enabled: boolean): void { this.zoomEnabled = enabled }
  onZoomCommand(cb: (direction: 'in' | 'out' | 'reset', source: 'key' | 'wheel') => void): void { this.zoomCbs.push(cb) }
  applyZoom(factor: number): void {
    this.applyZoomCalls.push(factor)
    this.zoomFactorValue = factor
  }
  zoomFactor(): number { return this.zoomFactorValue }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.currentUrl = ''
    for (const cb of this.closedCbs) cb()
  }

  isDestroyed(): boolean { return this.destroyed }

  emitLoaded(): void { for (const cb of this.loadCbs) cb() }
  emitDidFailLoad(description: string, errorCode = -105, isMainFrame = true): void {
    for (const cb of this.failCbs) cb({ errorCode, description, isMainFrame })
  }
  emitDidNavigate(url: string): void { for (const cb of this.navCbs) cb(url) }
  emitRenderGone(reason = 'crashed'): void { for (const cb of this.renderCbs) cb(reason) }
  emitEscapeHold(): void { for (const cb of this.escCbs) cb() }
  emitZoomCommand(direction: 'in' | 'out' | 'reset', source: 'key' | 'wheel' = 'key'): void {
    for (const cb of this.zoomCbs) cb(direction, source)
  }
}

const SECRET = 'top-secret-pw'

function openParams(overrides: Record<string, unknown> = {}) {
  return {
    id: 'wall-1',
    url: 'https://kiosk.example.com/board',
    limits: {
      heapLimitMb: 512,
      nodeLimit: 100_000,
      maxSessionMinutes: 0,
      checkIntervalSeconds: 5,
      minReloadIntervalSeconds: 10,
    },
    autoRelaunch: false,
    login: null,
    hidden: false,
    showExit: true,
    allowZoom: true,
    permissions: ['fullscreen'],
    inject: [],
    ...overrides,
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

let manager: InstanceType<typeof KioskManager>

beforeEach(() => {
  FakeWindow.all = []
  createKioskWindowMock.mockReset()
  createKioskWindowMock.mockImplementation((id: string) => {
    const win = new FakeWindow()
    win.currentUrl = '' // set by the first load
    void id
    return win
  })
  manager = new KioskManager(createKioskWindowMock)
})

afterEach(() => {
  manager.closeAll()
  vi.useRealTimers()
})

describe('open', () => {
  it('opens one window per id and reports it running', async () => {
    const r = await manager.open(openParams())
    expect(r.success).toBe(true)
    expect(r.summary).toBe('kiosk wall-1 opened at https://kiosk.example.com/board')
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
    expect(createKioskWindowMock).toHaveBeenCalledWith('wall-1', false, ['fullscreen'])
    expect(FakeWindow.all[0].loadCalls).toEqual(['https://kiosk.example.com/board'])
    const status = manager.status('wall-1')
    expect(status).toMatchObject({
      success: true, state: 'running', url: 'https://kiosk.example.com/board',
      title: 'Board', loggedIn: 'unknown', reloadCount: 0,
    })
    // Every op answer embeds the status snapshot (state/url/…) with the op summary on top.
    expect(r).toMatchObject({ success: true, state: 'running', url: 'https://kiosk.example.com/board' })
  })

  it('forwards the hidden test-hook flag and the permission allowlist to the window factory', async () => {
    await manager.open(openParams({ hidden: true, permissions: [] }))
    expect(createKioskWindowMock).toHaveBeenCalledWith('wall-1', true, [])
  })

  it('reports failure when window creation throws', async () => {
    createKioskWindowMock.mockImplementation(() => { throw new Error('boom') })
    const r = await manager.open(openParams())
    expect(r.success).toBe(false)
    expect(String(r.summary)).toContain('kiosk wall-1 failed to start')
    expect(String(r.summary)).toContain('window creation failed: boom')
  })

  it('a hidden window that reports visible aborts kiosk_open and leaves nothing behind', async () => {
    // What the REAL createKioskWindow does when a hidden window reports visible/fullscreen/
    // kiosk right after creation (asserted against the real implementation in
    // kiosk-window.test.ts): destroys it and throws the abort error.
    createKioskWindowMock.mockImplementation(() => { throw new Error(HIDDEN_KIOSK_VISIBLE_ABORT_MESSAGE) })
    const r = await manager.open(openParams({ hidden: true }))
    expect(r.success).toBe(false)
    expect(String(r.summary)).toBe(
      'kiosk wall-1 failed to start: window creation failed: '
      + 'hidden kiosk window unexpectedly became visible; aborting so the developer\'s screen is not taken over',
    )
    expect(FakeWindow.all).toHaveLength(0)
    expect(manager.status('wall-1')).toMatchObject({ state: 'stopped', success: true })
  })

  it('a failed first navigation swaps in the error page and reports restarting, not stopped', async () => {
    createKioskWindowMock.mockImplementation(() => {
      const win = new FakeWindow()
      // Like the real window: did-fail-load fires first, then loadURL rejects.
      win.load = async (url: string) => {
        win.loadCalls.push(url)
        if (!url.startsWith('data:')) {
          win.emitDidFailLoad('net::ERR_NAME_NOT_RESOLVED', -105)
          throw new Error('net::ERR_NAME_NOT_RESOLVED')
        }
      }
      return win
    })
    const r = await manager.open(openParams())
    expect(r.success).toBe(true)
    expect(String(r.summary)).toContain('unreachable and will be retried')
    expect(r.state).toBe('restarting')
    expect(manager.status('wall-1').state).toBe('restarting')
    expect(manager.status('wall-1').lastError).toContain('load failed: ERR_NAME_NOT_RESOLVED')
    // The error page (data: URL) replaced the blank view.
    expect(FakeWindow.all[0].loadCalls.filter((u) => u.startsWith('data:'))).toHaveLength(1)
  })

  it('re-applies config in place for the same id (never a second window)', async () => {
    await manager.open(openParams())
    const r = await manager.open(openParams({
      limits: { heapLimitMb: 256, nodeLimit: 50_000, maxSessionMinutes: 0, checkIntervalSeconds: 15, minReloadIntervalSeconds: 30 },
    }))
    expect(r.success).toBe(true)
    expect(r.summary).toBe('kiosk wall-1 configuration updated')
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
    // Same url → no re-navigation.
    expect(FakeWindow.all[0].loadCalls).toEqual(['https://kiosk.example.com/board'])
  })

  it('navigates in place when the re-applied url differs', async () => {
    await manager.open(openParams())
    const r = await manager.open(openParams({ url: 'https://kiosk.example.com/board2' }))
    expect(r.success).toBe(true)
    expect(r.summary).toBe('kiosk wall-1 configuration updated; navigated to https://kiosk.example.com/board2')
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
    expect(FakeWindow.all[0].loadCalls).toEqual([
      'https://kiosk.example.com/board',
      'https://kiosk.example.com/board2',
    ])
  })

  it('ignores a permissions change on a LIVE window, keeps reporting the effective allowlist', async () => {
    // The live window's session permission handlers closed over the ORIGINAL allowlist at
    // creation (createKioskWindow cannot swap them in place). A re-applied open must keep
    // config/status on the EFFECTIVE list and defer the change to the next kiosk start.
    await manager.open(openParams({ permissions: ['fullscreen'] }))
    const r = await manager.open(openParams({ permissions: [] }))
    expect(r.success).toBe(true)
    expect(String(r.summary)).toContain('the requested permissions change takes effect on the next kiosk start')
    // Still ONE window, still created with the ORIGINAL allowlist.
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
    expect(createKioskWindowMock).toHaveBeenCalledWith('wall-1', false, ['fullscreen'])
    // status() reports what is ENFORCED, not what was requested.
    expect(manager.status('wall-1').permissions).toEqual(['fullscreen'])

    // An unchanged list re-applies silently (no note).
    const same = await manager.open(openParams({ permissions: ['fullscreen'] }))
    expect(String(same.summary)).toBe('kiosk wall-1 configuration updated')

    // A window-less kiosk (stopped → reopen) accepts the new list: the fresh launch passes
    // it to the factory.
    manager.close('wall-1')
    const r2 = await manager.open(openParams({ permissions: [] }))
    expect(r2.success).toBe(true)
    expect(createKioskWindowMock).toHaveBeenCalledWith('wall-1', false, [])
    expect(manager.status('wall-1').permissions).toEqual([])
  })

  it('reopens a stopped entry and replaces a pending relaunch immediately', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true }))
    FakeWindow.all[0].destroy() // → restarting
    expect(manager.status('wall-1').state).toBe('restarting')
    const r = await manager.open(openParams({ autoRelaunch: true, url: 'https://kiosk.example.com/next' }))
    expect(r.success).toBe(true)
    expect(r.summary).toBe('kiosk wall-1 configuration updated; relaunched')
    expect(createKioskWindowMock).toHaveBeenCalledTimes(2)
    expect(manager.status('wall-1').state).toBe('running')
    // The pending backoff timer was cancelled — no third window pops up later.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(2)
  })
})

describe('close / teardown', () => {
  it('close destroys the window, reports closed:true and is idempotent', async () => {
    await manager.open(openParams())
    const first = manager.close('wall-1')
    expect(first).toEqual({
      success: true,
      closed: true,
      summary: 'kiosk wall-1 closed',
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
    })
    expect(FakeWindow.all[0].destroyed).toBe(true)
    const second = manager.close('wall-1')
    expect(second).toMatchObject({ success: true, closed: false, summary: 'kiosk wall-1 was not open', state: 'stopped' })
  })

  it('status for a closed (unknown) kiosk is stopped with zeros, success true', async () => {
    await manager.open(openParams())
    manager.close('wall-1')
    expect(manager.status('wall-1')).toEqual({
      success: true,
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
      summary: 'kiosk wall-1 is not open',
    })
  })

  it('status for an unknown id reports stopped without opening anything', () => {
    expect(manager.status('never-opened').state).toBe('stopped')
    expect(createKioskWindowMock).not.toHaveBeenCalled()
  })

  it('closeAll destroys every window, drops all entries and is safe to repeat', async () => {
    await manager.open(openParams({ id: 'a' }))
    await manager.open(openParams({ id: 'b' }))
    manager.closeAll()
    manager.closeAll()
    expect(FakeWindow.all.every((w) => w.destroyed)).toBe(true)
    expect(manager.status('a').state).toBe('stopped')
    expect(manager.status('b').state).toBe('stopped')
  })

  it('a close during the relaunch wait cancels the pending relaunch', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true }))
    FakeWindow.all[0].destroy()
    manager.close('wall-1')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
  })

  it('does not leave a window behind when close races an in-flight launch load', async () => {
    const pending: Array<() => void> = []
    createKioskWindowMock.mockImplementation(() => {
      const win = new FakeWindow()
      win.load = (url: string) => new Promise<void>((resolve) => { win.loadCalls.push(url); pending.push(resolve) })
      return win
    })
    const opening = manager.open(openParams({ autoRelaunch: true }))
    // Close while loadURL is still pending, then let it resolve.
    manager.close('wall-1')
    pending.shift()?.()
    await opening
    expect(FakeWindow.all[0].destroyed).toBe(true)
    expect(manager.status('wall-1').state).toBe('stopped')
  })
})

describe('memory guard', () => {
  it('reloads the page on heap threshold and honours the reload cooldown', async () => {
    vi.useFakeTimers()
    const win = { heapMb: 200 }
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.handler = (script) => script.includes('performance.memory')
        ? { heap: win.heapMb * 1024 * 1024, nodes: 10, href: w.currentUrl }
        : null
      return w
    })
    await manager.open(openParams({ limits: { heapLimitMb: 128, nodeLimit: 100_000, maxSessionMinutes: 0, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 } }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWindow.all[0].reloadCalls).toHaveLength(1)
    expect(manager.status('wall-1')).toMatchObject({ reloadCount: 1, lastReloadReason: 'heap', heapUsedMb: 200 })
    // 5s later: still inside the 10s cooldown → no second reload.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWindow.all[0].reloadCalls).toHaveLength(1)
    // Cooldown elapsed → reloads again.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWindow.all[0].reloadCalls).toHaveLength(2)
    expect(manager.status('wall-1').reloadCount).toBe(2)
  })

  it('reloads on DOM node growth with reason nodes', async () => {
    vi.useFakeTimers()
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.handler = (script) => script.includes('performance.memory')
        ? { heap: 10 * 1024 * 1024, nodes: 500_000, href: w.currentUrl }
        : null
      return w
    })
    await manager.open(openParams({ limits: { heapLimitMb: 512, nodeLimit: 100_000, maxSessionMinutes: 0, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 } }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(manager.status('wall-1')).toMatchObject({ lastReloadReason: 'nodes', nodes: 500_000 })
  })

  it('reloads on session age and treats maxSessionMinutes 0 as off', async () => {
    vi.useFakeTimers()
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.handler = (script) => script.includes('performance.memory')
        ? { heap: 1024 * 1024, nodes: 1, href: w.currentUrl }
        : null
      return w
    })
    await manager.open(openParams({ limits: { heapLimitMb: 512, nodeLimit: 100_000, maxSessionMinutes: 30, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 } }))
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(manager.status('wall-1').lastReloadReason).toBe('session')
    expect(manager.status('wall-1').reloadCount).toBe(1)
    manager.closeAll()

    await manager.open(openParams({ id: 'wall-2', limits: { heapLimitMb: 512, nodeLimit: 100_000, maxSessionMinutes: 0, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 } }))
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    expect(manager.status('wall-2').reloadCount).toBe(0)
  })

  it('skips ticks when the page cannot be sampled (no reload, no crash)', async () => {
    vi.useFakeTimers()
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.handler = () => { throw new Error('Execution context was destroyed') }
      return w
    })
    await manager.open(openParams())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWindow.all[0].reloadCalls).toHaveLength(0)
    expect(manager.status('wall-1').state).toBe('running')
  })

  it('falls back to the renderer process working set when performance.memory is missing', async () => {
    vi.useFakeTimers()
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.handler = (script) => script.includes('performance.memory')
        ? { heap: null, nodes: 1, href: w.currentUrl }
        : null
      w.processHeapUsedMb = async () => 300 // MB
      return w
    })
    await manager.open(openParams({ limits: { heapLimitMb: 256, nodeLimit: 100_000, maxSessionMinutes: 0, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 } }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(manager.status('wall-1')).toMatchObject({ heapUsedMb: 300, lastReloadReason: 'heap' })
  })
})

describe('crash recovery / relaunch backoff', () => {
  it('a renderer crash reloads the page in place (reason crash)', async () => {
    await manager.open(openParams())
    FakeWindow.all[0].emitRenderGone('oom')
    expect(FakeWindow.all[0].reloadCalls).toHaveLength(1)
    expect(manager.status('wall-1')).toMatchObject({ reloadCount: 1, lastReloadReason: 'crash' })
    expect(manager.status('wall-1').lastError).toContain('renderer gone (oom)')
  })

  it('relaunches a destroyed window with backoff 2s → 4s → 8s', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true }))
    // Crash #1 → 'restarting' → relaunch after 2s.
    FakeWindow.all[0].destroy()
    expect(manager.status('wall-1').state).toBe('restarting')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(2)
    expect(manager.status('wall-1').state).toBe('running')
    // Crash #2 (immediately) → backoff doubles to 4s.
    FakeWindow.all[1].destroy()
    await vi.advanceTimersByTimeAsync(3_999)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(3)
    // Crash #3 → 8s.
    FakeWindow.all[2].destroy()
    await vi.advanceTimersByTimeAsync(7_999)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(4)
    expect(manager.status('wall-1').state).toBe('running')
  })

  it('a launch that stays up for 60s resets the backoff to 2s', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true }))
    FakeWindow.all[0].destroy()
    // Relaunch at t=2s; keep that launch alive past the 60s stability window (the reset is
    // observed by the guard tick at t=67s), then crash again.
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(66_000)
    FakeWindow.all[1].destroy()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(3)
  })

  it('caps the backoff at 60s', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true }))
    // 1 (initial) + repeated instant crashes walk the backoff 2,4,8,16,32,60,60…
    for (const expected of [2, 4, 8, 16, 32, 60, 60]) {
      FakeWindow.all[FakeWindow.all.length - 1].destroy()
      const before = createKioskWindowMock.mock.calls.length
      await vi.advanceTimersByTimeAsync((expected - 1) * 1_000)
      expect(createKioskWindowMock.mock.calls.length).toBe(before)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(createKioskWindowMock.mock.calls.length).toBe(before + 1)
    }
  })

  it('does not relaunch when autoRelaunch is false', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: false }))
    FakeWindow.all[0].destroy()
    expect(manager.status('wall-1').state).toBe('stopped')
    expect(manager.status('wall-1').lastError).toContain('closed unexpectedly')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(1)
  })

  it('relaunch failure schedules the next backoff instead of looping', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true }))
    FakeWindow.all[0].destroy()
    createKioskWindowMock.mockImplementation(() => { throw new Error('no display') })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(manager.status('wall-1').state).toBe('restarting')
    expect(manager.status('wall-1').lastError).toContain('window creation failed: no display')
    // Factory heals → the next backoff tick comes up running.
    createKioskWindowMock.mockImplementation(() => new FakeWindow())
    await vi.advanceTimersByTimeAsync(4_000)
    expect(manager.status('wall-1').state).toBe('running')
  })
})

describe('auto-login lifecycle', () => {
  // Fresh object per test: closing a kiosk wipes the password on ITS login object (by
  // design), and a shared fixture would leak that wipe into later tests.
  const makeLogin = () => ({
    enabled: true,
    username: 'wall-user',
    password: SECRET,
    userSelector: '#u',
    passwordSelector: '#p',
    submitSelector: '',
    urlPattern: 'login',
  })
  const DASHBOARD = 'https://corp.example.com/dashboard'
  const LOGIN_PAGE = 'https://corp.example.com/login'

  /**
   * A kiosk window that loads the dashboard but lands on the login page (a redirect), or
   * lands on the dashboard when landUrl is empty. The fill script "signs in" by flipping the
   * page URL (unless it stays pinned to the login page) and `location.href` reads follow.
   */
  function loginWindow(landUrl: string, opts: { submitLeaves?: boolean } = {}) {
    const w = new FakeWindow()
    w.currentUrl = landUrl || DASHBOARD
    w.load = async (url: string) => {
      w.loadCalls.push(url)
      w.currentUrl = landUrl || url
    }
    w.handler = (script) => {
      if (script.includes('performance.memory')) return { heap: 1024, nodes: 1, href: w.currentUrl }
      if (script.includes('location.href')) return w.currentUrl
      if (script.includes('const a =')) {
        if (opts.submitLeaves !== false) w.currentUrl = DASHBOARD
        return { ok: true, mode: 'click' }
      }
      return null
    }
    return w
  }

  it('fills and submits once per page load after landing on the login page', async () => {
    createKioskWindowMock.mockImplementation(() => loginWindow(LOGIN_PAGE))
    await manager.open(openParams({ url: DASHBOARD, login: makeLogin() }))
    FakeWindow.all[0].emitLoaded()
    await flush()
    const fill = FakeWindow.all[0].evals.find((s) => s.includes('const a ='))
    expect(fill).toBeTruthy()
    // The password travelled as the JSON literal argument of the fill script.
    expect(fill).toContain('"user":"wall-user","pass":"top-secret-pw"')
    expect(fill).toContain('"userSelector":"#u"')
    FakeWindow.all[0].emitLoaded() // dashboard load after the submit → no second attempt
    await flush()
    expect(FakeWindow.all[0].evals.filter((s) => s.includes('const a ='))).toHaveLength(1)
    expect(manager.status('wall-1').loggedIn).toBe('yes')
  })

  it('never places the password in a summary, status or error detail', async () => {
    vi.useFakeTimers()
    // The submit "happens" but the page never leaves the login pattern → the wait times out.
    const w = loginWindow(LOGIN_PAGE, { submitLeaves: false })
    createKioskWindowMock.mockImplementation(() => w)
    const r = await manager.open(openParams({ url: DASHBOARD, login: makeLogin() }))
    FakeWindow.all[0].emitLoaded()
    await vi.advanceTimersByTimeAsync(31_000)
    const status = manager.status('wall-1')
    expect(JSON.stringify({ r, status })).not.toContain(SECRET)
    expect(status.lastError).toBe('automatic login failed: the page stayed on the login page')
    expect(status.loggedIn).toBe('no') // still sitting on the login page
  })

  it('reports a page-side login failure without values in the error', async () => {
    const w = loginWindow(LOGIN_PAGE)
    w.handler = (script) => {
      if (script.includes('performance.memory')) return { heap: 1024, nodes: 1, href: w.currentUrl }
      if (script.includes('location.href')) return w.currentUrl
      if (script.includes('const a =')) return { ok: false, reason: 'password field not found' }
      return null
    }
    createKioskWindowMock.mockImplementation(() => w)
    const r = await manager.open(openParams({ url: DASHBOARD, login: makeLogin() }))
    FakeWindow.all[0].emitLoaded()
    await flush()
    const status = manager.status('wall-1')
    expect(status.lastError).toBe('automatic login failed: password field not found')
    expect(JSON.stringify({ r, status })).not.toContain(SECRET)
  })

  it('does not attempt login on pages that do not match the pattern', async () => {
    createKioskWindowMock.mockImplementation(() => loginWindow(''))
    await manager.open(openParams({ url: DASHBOARD, login: makeLogin() }))
    FakeWindow.all[0].emitLoaded()
    await flush()
    expect(FakeWindow.all[0].evals.some((s) => s.includes('const a ='))).toBe(false)
    expect(manager.status('wall-1').loggedIn).toBe('unknown')
  })

  it('marks loggedIn no on the login page and yes only once the page is away from it', async () => {
    vi.useFakeTimers()
    // Submit succeeds but the page stays on the login URL during the wait window → 'no'.
    const w = loginWindow(LOGIN_PAGE, { submitLeaves: false })
    createKioskWindowMock.mockImplementation(() => w)
    await manager.open(openParams({ url: DASHBOARD, login: makeLogin() }))
    FakeWindow.all[0].emitLoaded()
    await vi.advanceTimersByTimeAsync(31_000)
    expect(manager.status('wall-1').loggedIn).toBe('no')
    // The late navigation away from the login page flips the observed state to 'yes'.
    w.currentUrl = DASHBOARD
    FakeWindow.all[0].emitLoaded()
    await flush()
    expect(manager.status('wall-1').loggedIn).toBe('yes')
  })

  it('kiosks without usable credentials report unknown off-pattern and no on-pattern', async () => {
    createKioskWindowMock.mockImplementation(() => loginWindow(''))
    await manager.open(openParams({ url: DASHBOARD }))
    FakeWindow.all[0].emitLoaded()
    await flush()
    expect(manager.status('wall-1').loggedIn).toBe('unknown')
    manager.closeAll()

    // Login configured but disabled: the login page is still recognised ('no'), yet no
    // fill script runs and there is nothing to submit.
    createKioskWindowMock.mockImplementation(() => loginWindow(LOGIN_PAGE))
    await manager.open(openParams({ id: 'wall-2', url: DASHBOARD, login: { ...makeLogin(), enabled: false } }))
    FakeWindow.all[1].emitLoaded()
    await flush()
    expect(FakeWindow.all[1].evals.some((s) => s.includes('const a ='))).toBe(false)
    expect(manager.status('wall-2').loggedIn).toBe('no')
  })
})

describe('kiosk_reload op surface', () => {
  it('reloads a running kiosk with the caller reason, bounded', async () => {
    await manager.open(openParams())
    const r = manager.reload('wall-1', 'operator asked\nfor it ' + 'x'.repeat(300))
    expect(r).toMatchObject({
      success: true,
      summary: 'kiosk wall-1 reloaded (reason: operator asked for it ' + 'x'.repeat(98) + ')',
      state: 'running',
      reloadCount: 1,
    })
    expect(FakeWindow.all[0].reloadCalls).toHaveLength(1)
    expect(manager.status('wall-1').reloadCount).toBe(1)
  })

  it('fails cleanly for unknown or closed kiosks', async () => {
    expect(manager.reload('ghost', 'manual')).toEqual({ success: false, summary: 'kiosk ghost is not running' })
    await manager.open(openParams())
    manager.close('wall-1')
    expect(manager.reload('wall-1', 'manual')).toEqual({ success: false, summary: 'kiosk wall-1 is not running' })
  })

  it('retries the dashboard immediately when reloaded on the error page', async () => {
    vi.useFakeTimers()
    await manager.open(openParams())
    FakeWindow.all[0].emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    const win = FakeWindow.all[0]
    const targetLoadsBefore = win.loadCalls.filter((u) => !u.startsWith('data:')).length
    const r = manager.reload('wall-1', 'operator wants it now')
    expect(r.success).toBe(true)
    expect(win.loadCalls.filter((u) => !u.startsWith('data:'))).toHaveLength(targetLoadsBefore + 1)
    expect(manager.status('wall-1').state).toBe('restarting')
  })
})

describe('load failure recovery', () => {
  /** Decode the error-page data: URL load (if any) into its HTML source. */
  const errorPageHtml = (win: FakeWindow): string => {
    const dataUrl = win.loadCalls.find((u) => u.startsWith('data:text/html'))
    if (!dataUrl) return ''
    return decodeURIComponent(dataUrl.replace('data:text/html;charset=utf-8,', ''))
  }

  it.each([
    ['net::ERR_NAME_NOT_RESOLVED', -105, '未连接到内网或 DNS 无法解析', 'Not connected to the intranet'],
    ['net::ERR_CONNECTION_REFUSED', -102, '无法连接到服务器', 'Could not connect to the server'],
    ['net::ERR_CONNECTION_TIMED_OUT', -118, '无法连接到服务器', 'Could not connect to the server'],
    ['net::ERR_INTERNET_DISCONNECTED', -106, '网络未连接', 'No network connection'],
    ['net::ERR_CERT_AUTHORITY_INVALID', -201, '证书校验失败', 'Certificate verification failed'],
    ['net::ERR_SSL_PROTOCOL_ERROR', -336, '证书校验失败', 'Certificate verification failed'],
  ])('renders the error page for %s with the mapped reason', async (description, code, zh, en) => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad(description, code)
    const html = errorPageHtml(win)
    expect(html).toContain('Cannot open the dashboard') // mock locale is en
    expect(html).toContain(en)
    expect(html).toContain(`"kiosk.example.com"`) // the failed URL's host
    expect(html).toContain(description.replace('net::', ''))
    // The in-page channel: action flag initialised, retry fires it at countdown zero.
    expect(html).toContain('window.__fengyuKioskAction = null')
    expect(html).toContain(`window.__fengyuKioskAction = 'retry'`)
    expect(html).toContain(`window.__fengyuKioskAction = 'exit'`)
    void zh // zh copy is covered by the dedicated zh-locale test below
  })

  it('renders the generic reason with the raw code for unmapped errors', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_SOMETHING_ODD', -999)
    const html = errorPageHtml(win)
    expect(html).toContain('The page failed to load')
    expect(html).toContain('ERR_SOMETHING_ODD')
  })

  it('renders Chinese copy when the locale is zh', async () => {
    const zhManager = new KioskManager(createKioskWindowMock, () => 'zh-CN')
    try {
      await zhManager.open(openParams())
      FakeWindow.all[0].emitDidFailLoad('net::ERR_NAME_NOT_RESOLVED', -105)
      const html = errorPageHtml(FakeWindow.all[0])
      expect(html).toContain('无法打开大屏页面')
      expect(html).toContain('未连接到内网或 DNS 无法解析')
      expect(html).toContain('重试')
      expect(html).toContain('退出大屏')
    } finally {
      zhManager.closeAll()
    }
  })

  it('status during a failure reports restarting, the mapped lastError, and no live url', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.handler = (script) => script.includes('performance.memory')
      ? { heap: 900 * 1024 * 1024, nodes: 5, href: win.currentUrl }
      : null
    win.emitDidFailLoad('net::ERR_NAME_NOT_RESOLVED', -105)
    const s = manager.status('wall-1')
    expect(s).toMatchObject({
      state: 'restarting',
      url: '',
      lastError: 'load failed: ERR_NAME_NOT_RESOLVED',
      heapUsedMb: 0,
      nodes: 0,
    })
  })

  it('blocks a committed non-http(s) navigation with the same error page', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate('file:///etc/passwd')
    expect(errorPageHtml(win)).toContain('The page failed to load')
    expect(manager.status('wall-1').lastError).toContain('non-web address')
    // Our own data: error page and http(s) navigations never trigger the failover.
    win.emitDidNavigate('data:text/html;charset=utf-8,hi')
    win.emitDidNavigate('https://kiosk.example.com/other')
    expect(win.loadCalls.filter((u) => u.startsWith('data:'))).toHaveLength(1)
  })

  it('retries with backoff 5s → 10s → 20s → 40s → 60s → 60s and resets after a success', async () => {
    vi.useFakeTimers()
    const reachable = { http: false }
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      // A realistic target: every load to the dashboard fails like a real net error did; the
      // data: error page loads fine. Only a flipped flag makes the dashboard reachable again.
      w.load = async (url: string) => {
        w.loadCalls.push(url)
        if (url.startsWith('data:')) return
        if (!reachable.http) {
          w.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
          throw new Error('net::ERR_CONNECTION_REFUSED')
        }
        w.currentUrl = url
      }
      return w
    })
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    const targetLoads = () => win.loadCalls.filter((u) => !u.startsWith('data:')).length

    // The initial load already failed over (state restarting, error page shown, 5s armed).
    expect(manager.status('wall-1').state).toBe('restarting')
    expect(targetLoads()).toBe(1)
    for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      const before = targetLoads()
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(targetLoads()).toBe(before)
      await vi.advanceTimersByTimeAsync(1)
      expect(targetLoads()).toBe(before + 1) // the retry attempt (fails again inside load)
      const targetCalls = win.loadCalls.filter((u) => !u.startsWith('data:'))
      expect(targetCalls[targetCalls.length - 1]).toBe('https://kiosk.example.com/board')
    }

    // One retry finally succeeds → state running, backoff reset, error cleared.
    reachable.http = true
    const beforeRecovery = targetLoads()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(targetLoads()).toBe(beforeRecovery + 1)
    expect(manager.status('wall-1')).toMatchObject({ state: 'running', lastError: '' })

    // The next failure starts over at 5s.
    reachable.http = false
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    const beforeRestart = targetLoads()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(targetLoads()).toBe(beforeRestart)
    await vi.advanceTimersByTimeAsync(1)
    expect(targetLoads()).toBe(beforeRestart + 1)
  })

  it('pauses the memory guard while failing and resumes it after recovery', async () => {
    vi.useFakeTimers()
    const reachable = { http: false }
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.handler = (script) => script.includes('performance.memory')
        ? { heap: 900 * 1024 * 1024, nodes: 10, href: w.currentUrl }
        : null
      w.load = async (url: string) => {
        w.loadCalls.push(url)
        if (url.startsWith('data:')) return
        if (!reachable.http) {
          w.emitDidFailLoad('net::ERR_NAME_NOT_RESOLVED', -105)
          throw new Error('net::ERR_NAME_NOT_RESOLVED')
        }
      }
      return w
    })
    await manager.open(openParams({ limits: { heapLimitMb: 128, nodeLimit: 100_000, maxSessionMinutes: 0, checkIntervalSeconds: 5, minReloadIntervalSeconds: 10 } }))
    const win = FakeWindow.all[0]
    const evalsAtFailure = win.evals.length
    await vi.advanceTimersByTimeAsync(30_000)
    // Guard is paused: retries fail (5s/10s/20s…) but no memory samples and no guard reloads.
    expect(manager.status('wall-1').state).toBe('restarting')
    expect(win.reloadCalls).toHaveLength(0)
    expect(win.evals.slice(evalsAtFailure).some((s) => s.includes('performance.memory'))).toBe(false)

    // The pending retry succeeds → the guard resumes and catches the oversized heap again.
    reachable.http = true
    await vi.advanceTimersByTimeAsync(5_000) // pending retry fires and succeeds
    expect(manager.status('wall-1')).toMatchObject({ state: 'running', reloadCount: 0 })
    const evalsAtRecovery = win.evals.length
    await vi.advanceTimersByTimeAsync(5_000) // first resumed guard tick: samples, then reloads
    expect(win.evals.slice(evalsAtRecovery).some((s) => s.includes('performance.memory'))).toBe(true)
    expect(win.reloadCalls).toHaveLength(1)
    expect(manager.status('wall-1')).toMatchObject({ reloadCount: 1, lastReloadReason: 'heap', heapUsedMb: 900 })
    // Next tick is inside the 10s cooldown → sampled, but not reloaded again.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(win.reloadCalls).toHaveLength(1)
  })

  it('treats a load that hangs for 60s as a failure and retries', async () => {
    vi.useFakeTimers()
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      // The dashboard hangs forever; the error page itself loads fine.
      w.load = async (url: string) => {
        if (url.startsWith('data:')) { w.loadCalls.push(url); w.currentUrl = url; return }
        w.loadCalls.push(url)
        w.currentUrl = url
        await new Promise<void>(() => {}) // never settles
      }
      return w
    })
    // kiosk_open itself must NOT block on the hung load — the hang timer releases it at 60s.
    const opening = manager.open(openParams())
    const win = FakeWindow.all[0]
    await vi.advanceTimersByTimeAsync(59_999)
    expect(win.loadCalls.filter((u) => u.startsWith('data:'))).toHaveLength(0)
    expect(manager.status('wall-1').state).toBe('restarting') // initial launch state, not failed yet
    await vi.advanceTimersByTimeAsync(1)
    await opening // the hang fired: the error page replaced the blank view, open() answered
    expect(win.loadCalls.filter((u) => u.startsWith('data:'))).toHaveLength(1)
    expect(manager.status('wall-1').lastError).toContain('load timed out')
    // The retry gets the same hang treatment.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(win.loadCalls.filter((u) => !u.startsWith('data:'))).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(win.loadCalls.filter((u) => u.startsWith('data:'))).toHaveLength(2)
    expect(manager.status('wall-1').state).toBe('restarting')
  })

  it('ignores subframe failures and ERR_ABORTED', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_CONTENT_BLOCKED', -20, false)
    win.emitDidFailLoad('net::ERR_ABORTED', -3, true)
    expect(win.loadCalls.some((u) => u.startsWith('data:'))).toBe(false)
    expect(manager.status('wall-1').state).toBe('running')
    expect(manager.status('wall-1').lastError).toBe('')
  })

  it('the Retry button flag triggers an immediate retry and cancels the pending backoff', async () => {
    vi.useFakeTimers()
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    // The real page clears the flag when the poll reads it — simulate a single press.
    let flag: string | null = 'retry'
    win.handler = (script) => {
      if (!script.includes('__fengyuKioskAction')) return null
      const value = flag
      flag = null
      return value
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(win.loadCalls.filter((u) => !u.startsWith('data:'))).toHaveLength(2)
    // The pending 5s backoff was cancelled by the immediate retry — no second attempt at t=5s.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(win.loadCalls.filter((u) => !u.startsWith('data:'))).toHaveLength(2)
  })

  it('auto-heals when a later retry reaches a server that came back', async () => {
    vi.useFakeTimers()
    const reachable = { http: false }
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.load = async (url: string) => {
        w.loadCalls.push(url)
        if (!url.startsWith('data:') && !reachable.http) throw new Error('net::ERR_CONNECTION_REFUSED')
        w.currentUrl = url
      }
      return w
    })
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    await vi.advanceTimersByTimeAsync(5_000) // first retry — server still down
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    expect(manager.status('wall-1').state).toBe('restarting')
    reachable.http = true // the server comes back
    await vi.advanceTimersByTimeAsync(10_000) // second retry succeeds
    expect(manager.status('wall-1')).toMatchObject({ state: 'running', lastError: '' })
  })
})

describe('exit affordances', () => {
  it('injects the exit overlay after every successful page load and enables the Esc hold', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitLoaded()
    expect(win.overlaysInjected).toBe(1)
    expect(win.escapeHoldEnabled).toBe(true)
    win.emitLoaded() // second load (e.g. guard reload) re-injects into the new document
    expect(win.overlaysInjected).toBe(2)
  })

  it('showExit:false suppresses the overlay, the Esc hold and the healthy-state poll', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ showExit: false }))
    const win = FakeWindow.all[0]
    win.emitLoaded()
    expect(win.overlaysInjected).toBe(0)
    expect(win.escapeHoldEnabled).toBe(false)
    const evalsAfterLoad = win.evals.length
    await vi.advanceTimersByTimeAsync(6_000)
    // No action-flag reads while healthy (only the guard's own samples run).
    expect(win.evals.slice(evalsAfterLoad).every((s) => !s.includes('__fengyuKioskAction'))).toBe(true)
    // The error page still offers retry/exit (poll runs while failing)…
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    await vi.advanceTimersByTimeAsync(500)
    expect(win.evals.some((s) => s.includes('__fengyuKioskAction'))).toBe(true)
    // …but the overlay never appears on it and the Esc hold stays off.
    expect(win.overlaysInjected).toBe(0)
    expect(win.escapeHoldEnabled).toBe(false)
  })

  it('the overlay exit flag closes the kiosk exactly like kiosk_close', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({
      login: { enabled: true, username: 'u', password: 'top-secret-pw', userSelector: '', passwordSelector: '', submitSelector: '', urlPattern: '' },
    }))
    const win = FakeWindow.all[0]
    win.emitLoaded()
    win.handler = (script) => (script.includes('__fengyuKioskAction') ? 'exit' : null)
    await vi.advanceTimersByTimeAsync(500)
    // Same cleanup as manager.close(): window destroyed, entry dropped, password gone.
    expect(win.destroyed).toBe(true)
    expect(manager.status('wall-1')).toEqual({
      success: true,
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
      summary: 'kiosk wall-1 is not open',
    })
    expect(JSON.stringify(manager.status('wall-1'))).not.toContain('top-secret-pw')
    // The poll stopped with the entry — the destroyed window is never evaluated again.
    const evalsAtExit = win.evals.length
    await vi.advanceTimersByTimeAsync(2_000)
    expect(win.evals).toHaveLength(evalsAtExit)
  })

  it('a held Esc exits exactly like kiosk_close', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitEscapeHold()
    expect(win.destroyed).toBe(true)
    expect(manager.status('wall-1').state).toBe('stopped')
    expect(manager.status('wall-1').summary).toBe('kiosk wall-1 is not open')
  })

  it('exits also from the error page state', async () => {
    vi.useFakeTimers()
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_NAME_NOT_RESOLVED', -105)
    expect(manager.status('wall-1').state).toBe('restarting')
    win.handler = (script) => (script.includes('__fengyuKioskAction') ? 'exit' : null)
    await vi.advanceTimersByTimeAsync(500)
    expect(win.destroyed).toBe(true)
    expect(manager.status('wall-1').state).toBe('stopped')
  })
})

// ── browser-style zoom (window-level input, stays in the shell) ──────────────────────

describe('browser-style zoom', () => {
  const URL_A = 'https://kiosk.example.com/board'
  const URL_B = 'https://other.example.com/wall'

  const mkdtempDirs: string[] = []

  /** Real store on a temp file — persistence is exercised, not faked. */
  function newTrackedStore(): KioskStateStore {
    const dir = mkdtempSync(join(tmpdir(), 'fengyu-kiosk-state-'))
    mkdtempDirs.push(dir)
    return new KioskStateStore(join(dir, 'kiosk-state.json'))
  }

  afterEach(() => {
    for (const dir of mkdtempDirs) rmSync(dir, { recursive: true, force: true })
    mkdtempDirs.length = 0
  })

  it('steps in/out multiplicative, reports the zoom event and persists per origin', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A) // committed navigation applies the stored (default) factor

    win.emitZoomCommand('in', 'key')
    expect(win.applyZoomCalls).toEqual([1, 1.1]) // [0]: the default apply on did-navigate
    expect(manager.status('wall-1').zoomFactor).toBe(1.1)
    // The zoom indicator is gone; the page learns the factor via the fengyu:kiosk event.
    expect(win.evals.some((s) => isKioskEventOfType(s, 'zoom')
      && s.includes(JSON.stringify({ type: 'zoom', factor: 1.1 })))).toBe(true)
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBe(1.1)

    win.emitZoomCommand('in', 'key')
    expect(win.applyZoomCalls[2]).toBe(1.21) // 1.1 × 1.1 without float drift
    win.emitZoomCommand('out', 'key')
    expect(win.applyZoomCalls[3]).toBe(1.1)
    win.emitZoomCommand('out', 'key')
    expect(win.applyZoomCalls[4]).toBeCloseTo(1, 10)

    // Reset returns exactly 100 % and deletes the stored origin (defaults apply again).
    win.emitZoomCommand('reset', 'key')
    expect(win.applyZoomCalls[5]).toBe(1)
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBeNull()
    expect(manager.status('wall-1').zoomFactor).toBe(1)
  })

  it('clamps to 25 %…500 %', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    for (let i = 0; i < 30; i++) win.emitZoomCommand('in', 'key')
    expect(manager.status('wall-1').zoomFactor).toBe(5)
    for (let i = 0; i < 60; i++) win.emitZoomCommand('out', 'key')
    expect(manager.status('wall-1').zoomFactor).toBe(0.25)
  })

  it('re-applies the per-origin zoom after a reload, crash relaunch and restart', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    win.emitZoomCommand('in', 'key')

    // A guard/manual reload re-commits the same URL → did-navigate → the factor returns.
    manager.reload('wall-1', 'manual')
    win.emitDidNavigate(URL_A)
    expect(win.applyZoomCalls[win.applyZoomCalls.length - 1]).toBe(1.1)
    expect(manager.status('wall-1').zoomFactor).toBe(1.1)

    // A relaunch (fresh window/manager, i.e. an app restart) re-applies from the store.
    FakeWindow.all[0].destroy()
    manager.close('wall-1')
    const manager2 = new KioskManager(createKioskWindowMock, () => 'en', store)
    try {
      await manager2.open(openParams())
      FakeWindow.all[1].emitDidNavigate(URL_A)
      expect(FakeWindow.all[1].applyZoomCalls).toEqual([1.1]) // the stored factor, first paint
      expect(manager2.status('wall-1').zoomFactor).toBe(1.1)
    } finally {
      manager2.closeAll()
    }
  })

  it('starts a different origin at the default and keeps the first site zoomed', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    win.emitZoomCommand('in', 'key')

    win.emitDidNavigate(URL_B)
    expect(win.applyZoomCalls[win.applyZoomCalls.length - 1]).toBe(1)
    win.emitDidNavigate(URL_A)
    expect(win.applyZoomCalls[win.applyZoomCalls.length - 1]).toBe(1.1)
    expect(store.loadZoom('wall-1', new URL(URL_B).origin)).toBeNull()
  })

  it('renders the data: error page at 100 % regardless of the stored factor', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    win.emitZoomCommand('in', 'key')
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    const dataUrl = win.loadCalls.find((u) => u.startsWith('data:text/html'))
    expect(dataUrl).toBeTruthy()
    win.emitDidNavigate(dataUrl!)
    expect(win.applyZoomCalls[win.applyZoomCalls.length - 1]).toBe(1)
    // The stored factor is untouched — the dashboard comes back zoomed after recovery.
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBe(1.1)
  })

  it('allowZoom:false suppresses commands, events and persistence (fixed layout)', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams({ allowZoom: false }))
    const win = FakeWindow.all[0]
    expect(win.zoomEnabled).toBe(false)
    win.emitDidNavigate(URL_A)
    win.emitZoomCommand('in', 'key')
    win.emitZoomCommand('reset', 'key')
    expect(win.applyZoomCalls).toEqual([]) // never zoomed
    expect(win.evals.some((s) => isKioskEventOfType(s, 'zoom'))).toBe(false)
    expect(manager.status('wall-1').zoomFactor).toBe(1)
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBeNull()

    // Re-opening with zoom enabled re-arms the shortcuts and resets to 100 %.
    await manager.open(openParams())
    expect(FakeWindow.all[0].zoomEnabled).toBe(true)
  })

  it('coalesces wheel/pinch commands to one step per 150 ms (keys stay unthrottled)', async () => {
    vi.useFakeTimers()
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    // A pinch flick fires dozens of zoom-changed events — they must step ONCE here.
    win.emitZoomCommand('in', 'wheel')
    win.emitZoomCommand('in', 'wheel')
    win.emitZoomCommand('in', 'wheel')
    expect(win.applyZoomCalls).toEqual([1, 1.1])
    await vi.advanceTimersByTimeAsync(150)
    win.emitZoomCommand('in', 'wheel')
    expect(win.applyZoomCalls).toEqual([1, 1.1, 1.21])
    // Keyboard shortcuts are never gated.
    win.emitZoomCommand('in', 'key')
    expect(win.applyZoomCalls).toEqual([1, 1.1, 1.21, 1.331])
  })

  it('applies the exit-overlay compensation transform with the page chrome', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    win.emitZoomCommand('in', 'key')
    win.emitLoaded() // afterLoad → armPageChrome
    // The zoom indicator is gone from the shell (plugins render their own chrome from the
    // zoom events); only the exit overlay is compensated now.
    expect(win.evals.some((s) => s.includes('fengyu-kiosk-zoom-host'))).toBe(false)
    const scale = win.evals.filter((s) => s.includes('fengyu-kiosk-exit-host') && s.includes('transform'))
    expect(scale[scale.length - 1]).toContain(String(Math.round((1 / 1.1) * 10_000) / 10_000))
  })
})

// ── generic base: kiosk_set_zoom ─────────────────────────────────────────────────────

describe('kiosk_set_zoom op', () => {
  const URL_A = 'https://kiosk.example.com/board'
  const mkdtempDirs: string[] = []

  function newTrackedStore(): KioskStateStore {
    const dir = mkdtempSync(join(tmpdir(), 'fengyu-kiosk-state-'))
    mkdtempDirs.push(dir)
    return new KioskStateStore(join(dir, 'kiosk-state.json'))
  }

  afterEach(() => {
    for (const dir of mkdtempDirs) rmSync(dir, { recursive: true, force: true })
    mkdtempDirs.length = 0
  })

  it('applies a clamped factor, persists it per origin and reports the zoom event', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    const applied = () => win.applyZoomCalls[win.applyZoomCalls.length - 1]

    const r = manager.setZoom('wall-1', 1.3)
    expect(r.success).toBe(true)
    expect(String(r.summary)).toContain('zoom set to 130%')
    expect(manager.status('wall-1').zoomFactor).toBe(1.3)
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBe(1.3)
    const zoomEvent = win.evals.filter((s) => isKioskEventOfType(s, 'zoom'))
    expect(zoomEvent[zoomEvent.length - 1]).toContain(JSON.stringify({ type: 'zoom', factor: 1.3 }))

    // Out-of-range factors are clamped into the documented 25 %–500 % window.
    manager.setZoom('wall-1', 99)
    expect(applied()).toBe(5)
    expect(manager.status('wall-1').zoomFactor).toBe(5)
    manager.setZoom('wall-1', 0.01)
    expect(applied()).toBe(0.25)

    // 1 (reset) deletes the stored origin like a keyboard reset.
    manager.setZoom('wall-1', 1)
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBeNull()
  })

  it('is a no-op with a summary for fixed-layout kiosks (allowZoom:false)', async () => {
    const store = newTrackedStore()
    manager = new KioskManager(createKioskWindowMock, () => 'en', store)
    await manager.open(openParams({ allowZoom: false }))
    const win = FakeWindow.all[0]
    win.emitDidNavigate(URL_A)
    const r = manager.setZoom('wall-1', 2)
    expect(r.success).toBe(true)
    expect(String(r.summary)).toContain('zoom is disabled')
    expect(win.applyZoomCalls).toEqual([])
    expect(store.loadZoom('wall-1', new URL(URL_A).origin)).toBeNull()
    expect(win.evals.some((s) => isKioskEventOfType(s, 'zoom'))).toBe(false)
  })

  it('fails for unknown or window-less kiosks', async () => {
    expect(manager.setZoom('ghost', 2)).toEqual({ success: false, summary: 'kiosk ghost is not running' })
    await manager.open(openParams({ autoRelaunch: false }))
    FakeWindow.all[0].destroy()
    expect(manager.setZoom('wall-1', 2)).toEqual({ success: false, summary: 'kiosk wall-1 is not running' })
  })
})

// ── generic base: persistent injections + the fengyu:kiosk event channel ─────────────

describe('persistent injections', () => {
  const injections = [
    { name: 'badge', css: '.badge{}', script: 'window.__badge = 1' },
    { name: 'telemetry', script: 'window.__telemetry = 2' },
  ]

  it('applies kiosk_open.inject in array order on the first load', async () => {
    await manager.open(openParams({ inject: injections }))
    const win = FakeWindow.all[0]
    win.emitLoaded()
    const cssIdx = win.evals.findIndex((s) => s.includes(injectionStyleId('badge')))
    const scriptAIdx = win.evals.findIndex((s) => s.includes('window.__badge = 1'))
    const scriptBIdx = win.evals.findIndex((s) => s.includes('window.__telemetry = 2'))
    expect(cssIdx).toBeGreaterThanOrEqual(0)
    expect(scriptAIdx).toBeGreaterThan(cssIdx)
    expect(scriptBIdx).toBeGreaterThan(scriptAIdx)
    // The 'load' event fires BEFORE the injections of that load run.
    const loadEventIdx = win.evals.findIndex((s) => isKioskEventOfType(s, 'load'))
    expect(loadEventIdx).toBeGreaterThanOrEqual(0)
    expect(loadEventIdx).toBeLessThan(cssIdx)
    expect(manager.status('wall-1').inject).toEqual(['badge', 'telemetry'])
  })

  it('re-applies every injection on every load, including guard/manual reloads', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ inject: injections }))
    const win = FakeWindow.all[0]
    win.emitLoaded()
    const cssPerLoad = win.evals.filter((s) => s.includes(injectionStyleId('badge'))).length
    win.emitLoaded() // a plain reload's did-finish-load
    expect(win.evals.filter((s) => s.includes(injectionStyleId('badge'))).length).toBe(cssPerLoad * 2)

    manager.reload('wall-1', 'manual') // guard reloads ride the same reloadNow path
    win.emitLoaded()
    expect(win.evals.filter((s) => s.includes(injectionStyleId('badge'))).length).toBe(cssPerLoad * 3)
    // The reload reason reached the page through the event channel.
    expect(win.evals.some((s) => isKioskEventOfType(s, 'reload') && s.includes('"manual"'))).toBe(true)
  })

  it('re-applies after a crash relaunch onto the fresh window', async () => {
    vi.useFakeTimers()
    await manager.open(openParams({ autoRelaunch: true, inject: injections }))
    FakeWindow.all[0].destroy() // → restarting → relaunch backoff
    await vi.advanceTimersByTimeAsync(2_000)
    expect(createKioskWindowMock).toHaveBeenCalledTimes(2)
    const relaunched = FakeWindow.all[1]
    expect(manager.status('wall-1').state).toBe('running')
    relaunched.emitLoaded()
    expect(relaunched.evals.some((s) => s.includes(injectionStyleId('badge')))).toBe(true)
    expect(relaunched.evals.some((s) => s.includes('window.__telemetry = 2'))).toBe(true)
    // The load event + state event reached the fresh document too.
    expect(relaunched.evals.some((s) => isKioskEventOfType(s, 'load'))).toBe(true)
    expect(relaunched.evals.some((s) => isKioskEventOfType(s, 'state') && s.includes('"running"'))).toBe(true)
  })

  it('kiosk_open re-applies the injection set declaratively (replaces, in array order)', async () => {
    await manager.open(openParams({ inject: injections }))
    const win = FakeWindow.all[0]
    win.emitLoaded()
    await manager.open(openParams({ inject: [{ name: 'solo', css: '.solo{}', script: 'window.__solo = 3' }] }))
    expect(manager.status('wall-1').inject).toEqual(['solo'])
    win.emitLoaded() // the re-armed chrome applies the NEW set on the current document
    expect(win.evals.some((s) => s.includes(injectionStyleId('badge')))).toBe(true) // from the first load
    const lastLoadStart = win.evals.findIndex((s) => s.includes(injectionStyleId('solo')))
    expect(lastLoadStart).toBeGreaterThan(0)
    expect(win.evals.slice(lastLoadStart).some((s) => s.includes('window.__badge = 1'))).toBe(false)
    expect(win.evals.slice(lastLoadStart).some((s) => s.includes('window.__solo = 3'))).toBe(true)
  })

  it('kiosk_inject adds or replaces one injection; replacements keep their position', async () => {
    await manager.open(openParams({ inject: injections }))
    const win = FakeWindow.all[0]
    win.emitLoaded()

    const added = manager.inject('wall-1', { name: 'late', css: '.late{}', script: '' })
    expect(added.success).toBe(true)
    expect(String(added.summary)).toContain('applied to the current page')
    expect(manager.status('wall-1').inject).toEqual(['badge', 'telemetry', 'late'])
    expect(win.evals.some((s) => s.includes(injectionStyleId('late')))).toBe(true)

    // Replace an existing name: same registry position, new content pushed to the page.
    const replaced = manager.inject('wall-1', { name: 'badge', css: '.badge-v2{}', script: 'window.__badge = 9' })
    expect(replaced.success).toBe(true)
    expect(manager.status('wall-1').inject).toEqual(['badge', 'telemetry', 'late'])
    expect(win.evals.some((s) => s.includes(injectionStyleId('badge')) && s.includes('.badge-v2{}'))).toBe(true)
    expect(win.evals.some((s) => s.includes('window.__badge = 9'))).toBe(true)

    // The replaced item is part of the set that the next load applies.
    const before = win.evals.filter((s) => s.includes('.badge-v2{}')).length
    win.emitLoaded()
    expect(win.evals.filter((s) => s.includes('.badge-v2{}')).length).toBe(before + 1)
  })

  it('kiosk_inject while the error page is up stores the injection without touching it', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102) // error page shown
    const evalsAtError = win.evals.length
    const r = manager.inject('wall-1', { name: 'late', css: '.late{}', script: 'window.__late = 1' })
    expect(r.success).toBe(true)
    expect(String(r.summary)).toContain('stored')
    expect(manager.status('wall-1').inject).toEqual(['late'])
    // Nothing of the injection landed on the data: error page (shared shell chrome).
    expect(win.evals.slice(evalsAtError).some((s) => s.includes('window.__late = 1'))).toBe(false)

    // Recovery brings the injection to the real page: a retry (here via kiosk_reload on the
    // error page) drops the error page, and the recovered load's chrome applies the set.
    manager.reload('wall-1', 'retry now')
    await flush()
    expect(win.evals.slice(evalsAtError).some((s) => s.includes('window.__late = 1'))).toBe(true)
  })

  it('kiosk_remove_inject removes one injection (and its css on the live page)', async () => {
    await manager.open(openParams({ inject: injections }))
    const win = FakeWindow.all[0]
    win.emitLoaded()

    const missing = manager.removeInject('wall-1', 'ghost')
    expect(missing.success).toBe(false)
    expect(String(missing.summary)).toContain('no injection named ghost')

    const removed = manager.removeInject('wall-1', 'badge')
    expect(removed.success).toBe(true)
    expect(manager.status('wall-1').inject).toEqual(['telemetry'])
    // The style element is removed from the live document immediately (empty-css script).
    const lastBadgeEval = [...win.evals].reverse().find((s) => s.includes(injectionStyleId('badge')))
    expect(lastBadgeEval).toContain('el.remove()')

    // The next load no longer applies the removed injection.
    const before = win.evals.length
    win.emitLoaded()
    expect(win.evals.slice(before).some((s) => s.includes('window.__badge = 1'))).toBe(false)
    expect(win.evals.slice(before).some((s) => s.includes('window.__telemetry = 2'))).toBe(true)
  })

  it('injection ops fail cleanly for unknown kiosks', async () => {
    expect(manager.inject('ghost', { name: 'x', css: '.x{}', script: '' }).success).toBe(false)
    expect(manager.removeInject('ghost', 'x').success).toBe(false)
    expect(manager.status('ghost').inject).toEqual([])
  })
})

// ── generic base: kiosk_eval ─────────────────────────────────────────────────────────

describe('kiosk_eval op', () => {
  it('returns the JSON-serialisable result of the page script', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.handler = (script) => {
      if (script === 'PROBE-OBJECT') return { a: 1, nested: { b: 'two', nil: null } }
      if (script === 'PROBE-UNDEFINED') return undefined
      if (script === 'PROBE-NULL') return null
      if (script === 'PROBE-42') return 42
      return null
    }
    const objectCase = await manager.evalOp('wall-1', 'PROBE-OBJECT', 5_000)
    expect(objectCase.success).toBe(true)
    expect(objectCase.value).toEqual({ a: 1, nested: { b: 'two', nil: null } })
    expect(objectCase.summary).toContain('evaluated')

    expect((await manager.evalOp('wall-1', 'PROBE-UNDEFINED', 5_000)).value).toBeNull()
    expect((await manager.evalOp('wall-1', 'PROBE-NULL', 5_000)).value).toBeNull()
    expect((await manager.evalOp('wall-1', 'PROBE-42', 5_000)).value).toBe(42)
    // kiosk_eval runs in the page's main world as a user gesture (the lifecycle's own
    // evaluate calls stay gesture-less).
    const gestureOf = (script: string): boolean | undefined => {
      const idx = win.evals.indexOf(script)
      return win.gestureFlags[idx]
    }
    expect(gestureOf('PROBE-OBJECT')).toBe(true)
    expect(gestureOf('PROBE-42')).toBe(true)
  })

  it('reports page errors without echoing the script', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    const SCRIPT = 'SENSITIVE-SCRIPT-TEXT'
    win.handler = (script) => { if (script === SCRIPT) throw new Error('ReferenceError: x is not defined') }
    const r = await manager.evalOp('wall-1', SCRIPT, 5_000)
    expect(r.success).toBe(false)
    expect(r.value).toBeNull()
    expect(String(r.summary)).toContain('ReferenceError: x is not defined')
    // The script text itself never comes back in ANY field of the answer.
    expect(JSON.stringify(r)).not.toContain(SCRIPT)
  })

  it('fails scripts whose result is not JSON-serialisable', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.handler = (script) => (script === 'PROBE-BIGINT' ? 1n : null)
    const r = await manager.evalOp('wall-1', 'PROBE-BIGINT', 5_000)
    expect(r.success).toBe(false)
    expect(r.value).toBeNull()
    expect(String(r.summary)).toContain('not JSON-serialisable')
    expect(JSON.stringify(r)).not.toContain('PROBE-BIGINT')
  })

  it('times out at the clamped op timeout without pinning the queue', async () => {
    vi.useFakeTimers()
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.handler = () => new Promise<void>(() => {}) // the page never answers
    const pending = manager.evalOp('wall-1', 'SLOW-SCRIPT', 2_000)
    await vi.advanceTimersByTimeAsync(2_001)
    const r = await pending
    expect(r.success).toBe(false)
    expect(r.value).toBeNull()
    expect(String(r.summary)).toContain('timed out after 2 s')
    expect(JSON.stringify(r)).not.toContain('SLOW-SCRIPT')
  })

  it('fails for unknown kiosks (value null, snapshot shape)', async () => {
    const r = await manager.evalOp('ghost', '1+1', 5_000)
    expect(r.success).toBe(false)
    expect(r.value).toBeNull()
    expect(r.state).toBe('stopped')
  })
})

// ── generic base: kiosk_navigate ─────────────────────────────────────────────────────

describe('kiosk_navigate op', () => {
  it('loads the new URL in the live window and makes it the configured target', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    const r = await manager.navigate('wall-1', 'https://kiosk.example.com/board2')
    expect(r.success).toBe(true)
    expect(String(r.summary)).toBe('kiosk wall-1 navigated to https://kiosk.example.com/board2')
    expect(win.loadCalls).toEqual([
      'https://kiosk.example.com/board',
      'https://kiosk.example.com/board2',
    ])
    expect(manager.status('wall-1')).toMatchObject({ state: 'running', url: 'https://kiosk.example.com/board2' })
    // The switch is durable: a later guard reload re-commits the NEW target.
    manager.reload('wall-1', 'manual')
    win.emitDidNavigate('https://kiosk.example.com/board2')
    expect(manager.status('wall-1').url).toBe('https://kiosk.example.com/board2')
    // The navigation landed as a load: chrome (event + overlay + injections) re-armed.
    expect(win.evals.some((s) => isKioskEventOfType(s, 'load'))).toBe(true)
  })

  it('navigating on the error page drops it and heads for the new URL', async () => {
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    win.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
    expect(manager.status('wall-1').state).toBe('restarting')
    const r = await manager.navigate('wall-1', 'https://kiosk.example.com/recovered')
    expect(r.success).toBe(true)
    expect(win.loadCalls).toContain('https://kiosk.example.com/recovered')
    expect(manager.status('wall-1')).toMatchObject({
      state: 'running',
      url: 'https://kiosk.example.com/recovered',
      lastError: '',
    })
  })

  it('reports a failed navigation honestly and keeps retrying the new URL', async () => {
    vi.useFakeTimers()
    const reachable = { http: false }
    createKioskWindowMock.mockImplementation(() => {
      const w = new FakeWindow()
      w.load = async (url: string) => {
        w.loadCalls.push(url)
        if (!url.startsWith('data:') && !reachable.http) {
          w.emitDidFailLoad('net::ERR_CONNECTION_REFUSED', -102)
          throw new Error('net::ERR_CONNECTION_REFUSED')
        }
        w.currentUrl = url
      }
      return w
    })
    await manager.open(openParams())
    const win = FakeWindow.all[0]
    const r = await manager.navigate('wall-1', 'https://down.example.com/x')
    expect(r.success).toBe(true) // the kiosk is still up — it shows the error page and retries
    expect(String(r.summary)).toContain('navigation failed')
    expect(manager.status('wall-1').state).toBe('restarting')
    // The retry loop aims at the new URL. (The failure after the earlier one backs off to
    // 10s — the backoff never reset because no load succeeded in between.)
    const before = win.loadCalls.filter((u) => !u.startsWith('data:')).length
    await vi.advanceTimersByTimeAsync(10_000)
    const targetCalls = win.loadCalls.filter((u) => !u.startsWith('data:'))
    expect(targetCalls.length).toBe(before + 1)
    expect(targetCalls[targetCalls.length - 1]).toBe('https://down.example.com/x')
  })

  it('fails for unknown or window-less kiosks', async () => {
    expect((await manager.navigate('ghost', 'https://kiosk.example.com/')).success).toBe(false)
    await manager.open(openParams({ autoRelaunch: false }))
    FakeWindow.all[0].destroy()
    expect((await manager.navigate('wall-1', 'https://kiosk.example.com/')).success).toBe(false)
  })
})

// ── status additions (generic base telemetry surface) ────────────────────────────────

describe('kiosk_status additions', () => {
  function sampleHandlerFor(win: FakeWindow, heapMb: number): void {
    win.handler = (script) => script.includes('performance.memory')
      ? { heap: heapMb * 1024 * 1024, nodes: 3, href: win.currentUrl }
      : null
  }

  it('carries uptimeSeconds, lastReloadAt, sampledAt, permissions and inject names', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    await manager.open(openParams({ permissions: ['fullscreen'], inject: [{ name: 'badge', css: '.x{}', script: '' }] }))
    const win = FakeWindow.all[0]
    sampleHandlerFor(win, 5)
    const before = manager.status('wall-1')
    expect(before.uptimeSeconds).toBe(0)
    expect(before.lastReloadAt).toBeNull()
    expect(before.sampledAt).toBeNull()
    expect(before.permissions).toEqual(['fullscreen'])
    expect(before.inject).toEqual(['badge'])

    // A guard tick samples the page → sampledAt lands; a reload → lastReloadAt lands.
    await vi.advanceTimersByTimeAsync(5_000)
    const sampled = manager.status('wall-1').sampledAt
    expect(typeof sampled).toBe('number')
    expect(sampled as number).toBeGreaterThanOrEqual(1_000_000)
    manager.reload('wall-1', 'manual')
    const reloadedAt = manager.status('wall-1').lastReloadAt
    expect(typeof reloadedAt).toBe('number')
    expect(reloadedAt as number).toBeGreaterThanOrEqual(1_000_000)

    // Uptime counts from the kiosk_open, not from the reload.
    vi.setSystemTime(1_000_000 + 65_000)
    expect(manager.status('wall-1').uptimeSeconds).toBe(65)
  })

  it('reflects an empty permission allowlist (fullscreen denied) in the snapshot', async () => {
    await manager.open(openParams({ permissions: [] }))
    expect(manager.status('wall-1').permissions).toEqual([])
    expect(createKioskWindowMock).toHaveBeenCalledWith('wall-1', false, [])
  })
})
