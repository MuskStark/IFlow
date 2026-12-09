import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { handleKioskOp } from '../src/kiosk/kiosk-ipc'
import type { KioskConfig, KioskManager } from '../src/kiosk/kiosk-manager'

/** Manager double: records the typed calls the dispatcher is supposed to make. */
function fakeManager() {
  const calls: Array<{ op: string; args: unknown[] }> = []
  const manager = {
    open: vi.fn(async (config: KioskConfig) => {
      calls.push({ op: 'open', args: [config] })
      return { success: true, summary: `kiosk ${config.id} opened at ${config.url}` }
    }),
    close: vi.fn((id: string) => {
      calls.push({ op: 'close', args: [id] })
      return { success: true, closed: true, summary: `kiosk ${id} closed` }
    }),
    status: vi.fn((id: string) => {
      calls.push({ op: 'status', args: [id] })
      return { success: true, state: 'stopped' }
    }),
    reload: vi.fn((id: string, reason: string) => {
      calls.push({ op: 'reload', args: [id, reason] })
      return { success: true, summary: `kiosk ${id} reloaded` }
    }),
    monitor: vi.fn((id: string, visible: boolean) => {
      calls.push({ op: 'monitor', args: [id, visible] })
      return { success: true, monitorVisible: visible, summary: `kiosk ${id} monitoring panel ${visible ? 'shown' : 'hidden'}` }
    }),
    closeAll: vi.fn(),
  }
  return { manager: manager as unknown as KioskManager, calls, spies: manager }
}

const SECRET = 's3cret'

function openBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'wall-1',
    url: 'https://kiosk.example.com/board',
    limits: {
      heapLimitMb: 1536,
      nodeLimit: 600_000,
      maxSessionMinutes: 360,
      checkIntervalSeconds: 15,
      minReloadIntervalSeconds: 60,
    },
    autoRelaunch: true,
    login: null,
    ...overrides,
  }
}

describe('handleKioskOp dispatch routing', () => {
  let h: ReturnType<typeof fakeManager>
  beforeEach(() => { h = fakeManager() })

  it('routes kiosk_open to manager.open with the typed config', async () => {
    const r = await handleKioskOp(h.manager, 'kiosk_open', openBody())
    expect(r).toEqual({ success: true, summary: 'kiosk wall-1 opened at https://kiosk.example.com/board' })
    expect(h.spies.open).toHaveBeenCalledTimes(1)
    const config = h.calls[0].args[0] as KioskConfig
    expect(config).toEqual({
      id: 'wall-1',
      url: 'https://kiosk.example.com/board',
      limits: {
        heapLimitMb: 1536,
        nodeLimit: 600_000,
        maxSessionMinutes: 360,
        checkIntervalSeconds: 15,
        minReloadIntervalSeconds: 60,
      },
      autoRelaunch: true,
      login: null,
      hidden: false,
      showExit: true,
      allowZoom: true,
    })
  })

  it('routes kiosk_monitor by id with a strict boolean visibility', async () => {
    await handleKioskOp(h.manager, 'kiosk_monitor', { id: 'wall-1', visible: true })
    expect(h.calls[0]).toEqual({ op: 'monitor', args: ['wall-1', true] })
    await handleKioskOp(h.manager, 'kiosk_monitor', { id: 'wall-2', visible: false })
    expect(h.calls[1]).toEqual({ op: 'monitor', args: ['wall-2', false] })
    for (const bad of ['true', 1, null, undefined]) {
      expect((await handleKioskOp(h.manager, 'kiosk_monitor', { id: 'wall-3', visible: bad })).success).toBe(false)
    }
    expect((await handleKioskOp(h.manager, 'kiosk_monitor', {})).success).toBe(false)
    expect(h.spies.monitor).toHaveBeenCalledTimes(2)
  })

  it('routes close/status/reload by id', async () => {
    await handleKioskOp(h.manager, 'kiosk_close', { id: 'wall-1' })
    await handleKioskOp(h.manager, 'kiosk_status', { id: 'wall-2' })
    await handleKioskOp(h.manager, 'kiosk_reload', { id: 'wall-3', reason: 'manual' })
    expect(h.calls.map((c) => c.op)).toEqual(['close', 'status', 'reload'])
    expect(h.calls.map((c) => c.args[0])).toEqual(['wall-1', 'wall-2', 'wall-3'])
    expect(h.calls[2].args[1]).toBe('manual')
  })

  it('rejects unknown ops and missing ids with success false', async () => {
    expect((await handleKioskOp(h.manager, 'kiosk_launch', {})).success).toBe(false)
    expect((await handleKioskOp(h.manager, 'kiosk_close', {})).success).toBe(false)
    expect((await handleKioskOp(h.manager, 'browser_navigate', {})).success).toBe(false)
    expect(h.spies.open).not.toHaveBeenCalled()
    expect(h.spies.close).not.toHaveBeenCalled()
  })
})

describe('kiosk_open validation', () => {
  let h: ReturnType<typeof fakeManager>
  beforeEach(() => { h = fakeManager() })

  const run = async (body: Record<string, unknown>) => handleKioskOp(h.manager, 'kiosk_open', body)

  it('accepts only absolute http(s) urls', async () => {
    for (const bad of ['ftp://x/y', '/relative/path', 'not a url', 'file:///etc/passwd', '']) {
      const r = await run(openBody({ url: bad }))
      expect(r.success).toBe(false)
      expect(String(r.summary)).toContain('url must be an absolute http(s) url')
    }
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('clamps numeric limits into the documented ranges', async () => {
    await run(openBody({
      limits: {
        heapLimitMb: 1, // → 128
        nodeLimit: 5, // → 10_000
        maxSessionMinutes: -5, // → 0
        checkIntervalSeconds: 10_000, // → 600
        minReloadIntervalSeconds: 43_200, // → 3600
      },
    }))
    expect(h.calls[0].args[0]).toMatchObject({
      limits: {
        heapLimitMb: 128,
        nodeLimit: 10_000,
        maxSessionMinutes: 0,
        checkIntervalSeconds: 600,
        minReloadIntervalSeconds: 3600,
      },
    })
  })

  it('clamps upper bounds down and keeps in-range values untouched', async () => {
    await run(openBody({
      limits: {
        heapLimitMb: 999_999, // → 8192
        nodeLimit: 99_999_999, // → 5_000_000
        maxSessionMinutes: 999_999, // → 10_080
        checkIntervalSeconds: 5, // kept
        minReloadIntervalSeconds: 3_600, // kept
      },
    }))
    expect(h.calls[0].args[0]).toMatchObject({
      limits: {
        heapLimitMb: 8192,
        nodeLimit: 5_000_000,
        maxSessionMinutes: 10_080,
        checkIntervalSeconds: 5,
        minReloadIntervalSeconds: 3600,
      },
    })
  })

  it('rejects non-numeric limits instead of silently defaulting them', async () => {
    for (const bad of ['512', Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
      const r = await run(openBody({ limits: { ...openBody().limits as object, heapLimitMb: bad } }))
      expect(r.success).toBe(false)
      expect(String(r.summary)).toContain('heapLimitMb must be a finite number')
    }
    const noLimits = openBody()
    delete noLimits.limits
    expect((await run(noLimits)).success).toBe(false)
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('requires autoRelaunch to be a boolean', async () => {
    for (const bad of ['true', 1, null, undefined]) {
      expect((await run(openBody({ autoRelaunch: bad }))).success).toBe(false)
    }
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('defaults showExit to true and accepts an explicit boolean', async () => {
    const absent = openBody()
    delete absent.showExit
    await run(absent) // absent → true (the plugin/backend payloads need no change)
    expect((h.calls[0].args[0] as KioskConfig).showExit).toBe(true)
    await run(openBody({ showExit: null }))
    expect((h.calls[1].args[0] as KioskConfig).showExit).toBe(true)
    await run(openBody({ showExit: false }))
    expect((h.calls[2].args[0] as KioskConfig).showExit).toBe(false)
    await run(openBody({ showExit: true }))
    expect((h.calls[3].args[0] as KioskConfig).showExit).toBe(true)
  })

  it('rejects non-boolean showExit values', async () => {
    for (const bad of ['false', 0, 1, { showExit: true }]) {
      expect((await run(openBody({ showExit: bad }))).success).toBe(false)
      expect(String((await run(openBody({ showExit: bad }))).summary)).toContain('showExit must be a boolean')
    }
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('defaults allowZoom to true and accepts an explicit boolean', async () => {
    const absent = openBody()
    delete absent.allowZoom
    await run(absent) // absent → true (existing plugin/backend payloads keep zooming)
    expect((h.calls[0].args[0] as KioskConfig).allowZoom).toBe(true)
    await run(openBody({ allowZoom: null }))
    expect((h.calls[1].args[0] as KioskConfig).allowZoom).toBe(true)
    await run(openBody({ allowZoom: false }))
    expect((h.calls[2].args[0] as KioskConfig).allowZoom).toBe(false)
    await run(openBody({ allowZoom: true }))
    expect((h.calls[3].args[0] as KioskConfig).allowZoom).toBe(true)
  })

  it('rejects non-boolean allowZoom values', async () => {
    for (const bad of ['false', 0, 1, { allowZoom: true }]) {
      const r = await run(openBody({ allowZoom: bad }))
      expect(r.success).toBe(false)
      expect(String(r.summary)).toContain('allowZoom must be a boolean')
    }
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('requires id and url as strings; rejects empty or oversized ids', async () => {
    expect((await run(openBody({ id: undefined }))).success).toBe(false)
    expect((await run(openBody({ id: 42 }))).success).toBe(false)
    expect((await run(openBody({ id: '   ' }))).success).toBe(false)
    expect((await run(openBody({ id: 'x'.repeat(201) }))).success).toBe(false)
    expect((await run(openBody({ url: 7 }))).success).toBe(false)
    await expect(run(openBody({ id: 'x'.repeat(200) }))).resolves.toMatchObject({ success: true })
  })

  it('parses a full login block', async () => {
    await run(openBody({
      login: {
        enabled: true,
        username: 'wall-user',
        password: SECRET,
        userSelector: '#u',
        passwordSelector: '#p',
        submitSelector: '#s',
        urlPattern: 'login',
      },
    }))
    expect(h.calls[0].args[0]).toMatchObject({
      login: {
        enabled: true, username: 'wall-user', password: SECRET,
        userSelector: '#u', passwordSelector: '#p', submitSelector: '#s', urlPattern: 'login',
      },
    })
  })

  it('defaults omitted optional selector fields to empty strings', async () => {
    await run(openBody({ login: { enabled: false, username: '', password: '' } }))
    expect(h.calls[0].args[0]).toMatchObject({
      login: {
        enabled: false, username: '', password: '',
        userSelector: '', passwordSelector: '', submitSelector: '', urlPattern: '',
      },
    })
  })

  it('rejects malformed login blocks with field-name-only errors', async () => {
    expect((await run(openBody({ login: 'yes' }))).success).toBe(false)
    expect((await run(openBody({ login: [] }))).success).toBe(false)
    expect((await run(openBody({ login: { enabled: 'yes', username: 'u', password: SECRET } }))).success).toBe(false)
    expect((await run(openBody({ login: { enabled: true, username: 1, password: SECRET } }))).success).toBe(false)
    expect((await run(openBody({ login: { enabled: true, username: 'u' } }))).success).toBe(false)
    const r = await run(openBody({ login: { enabled: true, username: 'u', password: { value: SECRET } } }))
    expect(r.success).toBe(false)
    // The rejected VALUE never reaches the summary.
    expect(String(r.summary)).not.toContain(SECRET)
    expect(String(r.summary)).toContain('password')
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('validates in a fixed order that never surfaces parameter values', async () => {
    const r = await run(openBody({ id: '', url: 'https://ok.example.com/', login: { enabled: true, username: 'u', password: SECRET } }))
    expect(r.success).toBe(false)
    expect(JSON.stringify(r)).not.toContain(SECRET)
  })
})

describe('kiosk_open hidden:true test hook', () => {
  let h: ReturnType<typeof fakeManager>
  beforeEach(() => {
    h = fakeManager()
    vi.unstubAllEnvs()
  })
  afterEach(() => { vi.unstubAllEnvs() })

  const run = async (body: Record<string, unknown>) => handleKioskOp(h.manager, 'kiosk_open', body)

  it('refuses hidden:true when FENGYU_KIOSK_TEST_HIDDEN is not set, and opens nothing', async () => {
    delete process.env.FENGYU_KIOSK_TEST_HIDDEN
    const r = await run(openBody({ hidden: true }))
    expect(r.success).toBe(false)
    expect(String(r.summary)).toContain('FENGYU_KIOSK_TEST_HIDDEN=1')
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('refuses hidden:true when the env has any other value', async () => {
    vi.stubEnv('FENGYU_KIOSK_TEST_HIDDEN', 'true')
    expect((await run(openBody({ hidden: true }))).success).toBe(false)
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('accepts hidden:true only with FENGYU_KIOSK_TEST_HIDDEN=1 and forwards the flag', async () => {
    vi.stubEnv('FENGYU_KIOSK_TEST_HIDDEN', '1')
    const r = await run(openBody({ hidden: true }))
    expect(r.success).toBe(true)
    expect(h.spies.open).toHaveBeenCalledTimes(1)
    expect((h.calls[0].args[0] as KioskConfig).hidden).toBe(true)
  })

  it('treats an absent or null hidden as false and rejects non-boolean values', async () => {
    vi.stubEnv('FENGYU_KIOSK_TEST_HIDDEN', '1')
    await run(openBody()) // absent
    expect((h.calls[0].args[0] as KioskConfig).hidden).toBe(false)
    await run(openBody({ hidden: null }))
    expect((h.calls[1].args[0] as KioskConfig).hidden).toBe(false)
    expect((await run(openBody({ hidden: 'yes' }))).success).toBe(false)
    expect(h.spies.open).toHaveBeenCalledTimes(2)
  })
})
