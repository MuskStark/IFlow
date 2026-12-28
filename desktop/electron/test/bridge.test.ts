import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer } from 'node:http'

/** Grab an OS-assigned free port then release it, so the next bind can pin it. */
async function freePort(): Promise<number> {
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

// We test the bridge as a real HTTP round-trip: start the listener, then fetch.
const handleBrowserOp = vi.fn()
const handleKioskOp = vi.fn()
const handleShellOp = vi.fn()
const kioskCloseAll = vi.fn()
vi.mock('../src/browser/handlers', () => ({ handleBrowserOp: (...a: unknown[]) => handleBrowserOp(...a) }))
vi.mock('../src/browser/session', () => ({ BrowserSession: class {
  ensureWindow() { return {} }
  describe() { return { open: true, url: '', title: '' } }
  close() {}
} }))
// The kiosk subsystem owns real BrowserWindows (fullscreen kiosks!) — keep the HTTP-level
// bridge tests hermetic with a manager double.
vi.mock('../src/kiosk/kiosk-ipc', () => ({ handleKioskOp: (...a: unknown[]) => handleKioskOp(...a) }))
vi.mock('../src/kiosk/kiosk-manager', () => ({ KioskManager: class {
  closeAll = kioskCloseAll
} }))
// The shell ops (fleet app_restart/app_update_apply) arm real quit handovers — double them.
vi.mock('../src/browser/shell-ops', () => ({ handleShellOp: (...a: unknown[]) => handleShellOp(...a) }))

const { startBrowserBridge } = await import('../src/browser/bridge')

describe('startBrowserBridge', () => {
  let bridge: { port: number; token: string; close: () => void } | null = null
  beforeEach(() => { handleBrowserOp.mockReset(); handleKioskOp.mockReset(); handleShellOp.mockReset(); kioskCloseAll.mockReset() })
  afterEach(() => { bridge?.close(); bridge = null })

  it('rejects requests with no/wrong token', async () => {
    bridge = await startBrowserBridge({} as never)
    const res = await fetch(`http://127.0.0.1:${bridge.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'browser_close', params: {} }),
    })
    expect(res.status).toBe(401)
  })

  it('routes invoke to handleBrowserOp and returns the envelope', async () => {
    bridge = await startBrowserBridge({} as never)
    handleBrowserOp.mockResolvedValue({ success: true, summary: 'ok', closed: true })
    const res = await fetch(`http://127.0.0.1:${bridge.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge.token },
      body: JSON.stringify({ method: 'browser_close', params: {} }),
    })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.success).toBe(true)
    expect(handleBrowserOp).toHaveBeenCalledTimes(1)
  })

  it('serializes overlapping browser operations', async () => {
    bridge = await startBrowserBridge({} as never)
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve })
    const order: string[] = []
    handleBrowserOp.mockImplementation(async (_session, method: string) => {
      order.push(`start:${method}`)
      if (method === 'first') await firstBlocked
      order.push(`end:${method}`)
      return { success: true, summary: method }
    })
    const invoke = (method: string) => fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method, params: {} }),
    })
    const first = invoke('first')
    await vi.waitFor(() => expect(order).toEqual(['start:first']))
    const second = invoke('second')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(['start:first'])
    releaseFirst()
    await Promise.all([first, second])
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second'])
  })

  it('rejects non-POST / non-/invoke paths', async () => {
    bridge = await startBrowserBridge({} as never)
    const res = await fetch(`http://127.0.0.1:${bridge.port}/foo`, {
      headers: { 'X-Browser-Token': bridge.token },
    })
    expect(res.status).toBe(404)
  })

  it('routes kiosk_* ops to the kiosk dispatcher and closes kiosks with the bridge', async () => {
    bridge = await startBrowserBridge({} as never)
    handleKioskOp.mockResolvedValue({ success: true, state: 'stopped', summary: 'kiosk wall-1 is not open' })
    const res = await fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method: 'kiosk_status', params: { id: 'wall-1' } }),
    })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.success).toBe(true)
    expect(handleKioskOp).toHaveBeenCalledTimes(1)
    // First argument is the bridge-owned manager instance; the envelope flows through.
    expect(String(handleKioskOp.mock.calls[0][1])).toBe('kiosk_status')
    expect(handleKioskOp.mock.calls[0][2]).toEqual({ id: 'wall-1' })
    // A kiosk op must not reach the browser dispatcher.
    expect(handleBrowserOp).not.toHaveBeenCalled()
    // Bridge close (app quit / teardownShell path) tears the kiosks down.
    bridge!.close()
    bridge = null
    expect(kioskCloseAll).toHaveBeenCalledTimes(1)
  })

  it('routes the generic kiosk ops (navigate/eval/inject/set_zoom) to the kiosk dispatcher', async () => {
    bridge = await startBrowserBridge({} as never)
    handleKioskOp.mockResolvedValue({ success: true, value: 42, summary: 'kiosk wall-1 script evaluated' })
    const res = await fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method: 'kiosk_eval', params: { id: 'wall-1', script: '21*2' } }),
    })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toMatchObject({ success: true, value: 42 })
    expect(handleKioskOp).toHaveBeenCalledTimes(1)
    expect(String(handleKioskOp.mock.calls[0][1])).toBe('kiosk_eval')
    expect(handleKioskOp.mock.calls[0][2]).toEqual({ id: 'wall-1', script: '21*2' })
    expect(handleBrowserOp).not.toHaveBeenCalled()

    // kiosk_monitor was removed from the generic op set — the bridge no longer special-cases
    // it into the kiosk route: it falls through to the BROWSER dispatcher (which answers
    // "unknown method" there), never to the kiosk dispatcher.
    await fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method: 'kiosk_monitor', params: { id: 'wall-1', visible: true } }),
    })
    expect(handleKioskOp).toHaveBeenCalledTimes(1) // still only the kiosk_eval call
    expect(handleBrowserOp).toHaveBeenCalledTimes(1)
    expect(String(handleBrowserOp.mock.calls[0][1])).toBe('kiosk_monitor')
  })

  it('routes the shell ops (app_restart / app_update_apply) to the fleet dispatcher', async () => {
    bridge = await startBrowserBridge({} as never)
    handleShellOp.mockResolvedValue({ success: true, summary: 'restart armed (reason: fleet)' })
    const invoke = (method: string, params: Record<string, unknown>) => fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method, params }),
    }).then((res) => res.json())

    const restarted = await invoke('app_restart', { reason: 'fleet' })
    expect(restarted).toMatchObject({ success: true, summary: 'restart armed (reason: fleet)' })
    expect(handleShellOp).toHaveBeenCalledWith('app_restart', { reason: 'fleet' })

    const applied = await invoke('app_update_apply', {
      filePath: '/home/u/.fengyu/fleet/downloads/iFlow-4.0.9-win32-x64-portable.zip',
      sha256: 'a'.repeat(64),
      version: '4.0.9',
      kind: 'portable-zip',
    })
    expect(applied.success).toBe(true)
    expect(handleShellOp).toHaveBeenCalledTimes(2)
    expect(String(handleShellOp.mock.calls[1][0])).toBe('app_update_apply')
    expect(handleShellOp.mock.calls[1][1]).toMatchObject({ version: '4.0.9', kind: 'portable-zip' })
    // Shell ops must never reach the browser or kiosk dispatchers.
    expect(handleBrowserOp).not.toHaveBeenCalled()
    expect(handleKioskOp).not.toHaveBeenCalled()
  })

  it('rejects shell ops with a wrong token like every other bridge op', async () => {
    bridge = await startBrowserBridge({} as never)
    const res = await fetch(`http://127.0.0.1:${bridge.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': 'wrong' },
      body: JSON.stringify({ method: 'app_restart', params: { reason: 'fleet' } }),
    })
    expect(res.status).toBe(401)
    expect(handleShellOp).not.toHaveBeenCalled()
  })

  it('does not block the bridge queue on a shell op whose handover continues in the background', async () => {
    bridge = await startBrowserBridge({} as never)
    // Simulate the arm-and-return contract: the op resolves immediately, but its quit handover
    // (like finishFleetApply / destroyWindowsAndQuitForRestart) keeps running afterwards.
    let handoverDone = false
    handleShellOp.mockImplementation(async () => {
      setTimeout(() => { handoverDone = true }, 80)
      return { success: true, summary: 'armed' }
    })
    const shell = await fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method: 'app_restart', params: { reason: 'fleet' } }),
    })
    expect((await shell.json()).success).toBe(true)

    // A later browser op must run while the simulated handover is still pending.
    handleBrowserOp.mockResolvedValue({ success: true, summary: 'ok' })
    const browser = await fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method: 'browser_close', params: {} }),
    })
    expect((await browser.json()).success).toBe(true)
    expect(handoverDone).toBe(false) // the handover did not hold the queue hostage
    await vi.waitFor(() => expect(handoverDone).toBe(true))
  })

  it('honours a pinned port and token from opts', async () => {
    const port = await freePort()
    const token = 'zf-fixed-dev-token'
    bridge = await startBrowserBridge({} as never, { port, token })
    // Effective address is exactly the pinned one (used by the dev connect-mode flow so the
    // IDE-launched JVM can be told where to call back).
    expect(bridge.port).toBe(port)
    expect(bridge.token).toBe(token)
    // The pinned token authenticates; a wrong one is rejected.
    const ok = await fetch(`http://127.0.0.1:${bridge.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': token },
      body: JSON.stringify({ method: 'browser_close', params: {} }),
    })
    expect(ok.status).toBe(200)
    const bad = await fetch(`http://127.0.0.1:${bridge.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': 'wrong' },
      body: JSON.stringify({ method: 'browser_close', params: {} }),
    })
    expect(bad.status).toBe(401)
  })

  it('defaults to OS-assigned port and generated token when opts omitted', async () => {
    bridge = await startBrowserBridge({} as never)
    // Regression guard: no opts → keeps the original random-address behaviour.
    expect(bridge.port).toBeGreaterThan(0)
    expect(bridge.token).toMatch(/^zf-[0-9a-f]{64}$/)
  })

  it('creates and selects independently routed tabs', async () => {
    bridge = await startBrowserBridge({ close: () => undefined } as never)
    handleBrowserOp.mockResolvedValue({ success: true, summary: 'navigated', url: 'https://example.com', title: 'Example' })
    const invoke = (method: string, params: Record<string, unknown>) => fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method, params: { _sessionId: 'java-session', ...params } }),
    }).then((res) => res.json())

    const opened = await invoke('browser_new_tab', { url: 'https://example.com' })
    expect(opened.success).toBe(true)
    expect(opened.sessionId).toBe('java-session')
    expect(opened.contextId).toBe('default')
    expect(opened.tabId).toMatch(/^tab_/)

    const selected = await invoke('browser_select_tab', { tabId: opened.tabId })
    expect(selected.success).toBe(true)
    expect(selected.tabId).toBe(opened.tabId)
  })

  it('creates contexts that remain isolated from the default context', async () => {
    bridge = await startBrowserBridge({ close: () => undefined } as never)
    const invoke = (method: string, params: Record<string, unknown> = {}) => fetch(`http://127.0.0.1:${bridge!.port}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Browser-Token': bridge!.token },
      body: JSON.stringify({ method, params: { _sessionId: 'context-session', ...params } }),
    }).then((res) => res.json())

    const created = await invoke('browser_new_context')
    expect(created.success).toBe(true)
    expect(created.contextId).toMatch(/^context_/)
    const listed = await invoke('browser_contexts', { _contextId: created.contextId })
    expect(listed.contexts).toHaveLength(2)
    expect(listed.contexts).toEqual(expect.arrayContaining([
      expect.objectContaining({ contextId: 'default' }),
      expect.objectContaining({ contextId: created.contextId, active: true }),
    ]))
  })
})
