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
    navigate: vi.fn(async (id: string, url: string) => {
      calls.push({ op: 'navigate', args: [id, url] })
      return { success: true, summary: `kiosk ${id} navigated to ${url}` }
    }),
    evalOp: vi.fn(async (id: string, script: string, timeoutMs: number) => {
      calls.push({ op: 'evalOp', args: [id, script, timeoutMs] })
      return { success: true, value: 42, summary: `kiosk ${id} script evaluated` }
    }),
    inject: vi.fn((id: string, injection: unknown) => {
      calls.push({ op: 'inject', args: [id, injection] })
      return { success: true, summary: `kiosk ${id} injection applied` }
    }),
    removeInject: vi.fn((id: string, name: string) => {
      calls.push({ op: 'removeInject', args: [id, name] })
      return { success: true, summary: `kiosk ${id} injection ${name} removed` }
    }),
    setZoom: vi.fn((id: string, factor: number) => {
      calls.push({ op: 'setZoom', args: [id, factor] })
      return { success: true, summary: `kiosk ${id} zoom set` }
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
      permissions: ['fullscreen'],
      inject: [],
    })
  })

  it('routes close/status/reload by id', async () => {
    await handleKioskOp(h.manager, 'kiosk_close', { id: 'wall-1' })
    await handleKioskOp(h.manager, 'kiosk_status', { id: 'wall-2' })
    await handleKioskOp(h.manager, 'kiosk_reload', { id: 'wall-3', reason: 'manual' })
    expect(h.calls.map((c) => c.op)).toEqual(['close', 'status', 'reload'])
    expect(h.calls.map((c) => c.args[0])).toEqual(['wall-1', 'wall-2', 'wall-3'])
    expect(h.calls[2].args[1]).toBe('manual')
  })

  it('routes the generic ops to their manager methods', async () => {
    await handleKioskOp(h.manager, 'kiosk_navigate', { id: 'wall-1', url: 'https://next.example.com/' })
    await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: '1+1' })
    await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 'slow()', timeoutMs: 30_000 })
    await handleKioskOp(h.manager, 'kiosk_inject', { id: 'wall-1', name: 'badge', css: '.badge{}', script: 'window.x=1' })
    await handleKioskOp(h.manager, 'kiosk_remove_inject', { id: 'wall-1', name: 'badge' })
    await handleKioskOp(h.manager, 'kiosk_set_zoom', { id: 'wall-1', factor: 1.3 })
    expect(h.calls.map((c) => c.op)).toEqual(['navigate', 'evalOp', 'evalOp', 'inject', 'removeInject', 'setZoom'])
    expect(h.calls[0].args).toEqual(['wall-1', 'https://next.example.com/'])
    expect(h.calls[1].args).toEqual(['wall-1', '1+1', 5_000]) // default timeout
    expect(h.calls[2].args).toEqual(['wall-1', 'slow()', 30_000]) // explicit timeout rides along
    expect(h.calls[3].args[1]).toEqual({ name: 'badge', css: '.badge{}', script: 'window.x=1' })
    expect(h.calls[4].args).toEqual(['wall-1', 'badge'])
    expect(h.calls[5].args).toEqual(['wall-1', 1.3])
  })

  it('kiosk_monitor is GONE from the generic op set (unknown method)', async () => {
    const r = await handleKioskOp(h.manager, 'kiosk_monitor', { id: 'wall-1', visible: true })
    expect(r.success).toBe(false)
    expect(String(r.summary)).toContain('unknown method: kiosk_monitor')
    expect(h.spies.status).not.toHaveBeenCalled()
    expect(h.calls).toHaveLength(0)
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

describe('kiosk_open permissions validation', () => {
  let h: ReturnType<typeof fakeManager>
  beforeEach(() => { h = fakeManager() })

  const run = async (body: Record<string, unknown>) => handleKioskOp(h.manager, 'kiosk_open', body)

  it('defaults to [fullscreen] when absent or null (current behaviour, back-compat)', async () => {
    const absent = openBody()
    delete absent.permissions
    await run(absent)
    expect((h.calls[0].args[0] as KioskConfig).permissions).toEqual(['fullscreen'])
    await run(openBody({ permissions: null }))
    expect((h.calls[1].args[0] as KioskConfig).permissions).toEqual(['fullscreen'])
  })

  it('accepts an explicit fullscreen list (deduplicated) and an empty deny-all list', async () => {
    await run(openBody({ permissions: ['fullscreen'] }))
    expect((h.calls[0].args[0] as KioskConfig).permissions).toEqual(['fullscreen'])
    await run(openBody({ permissions: ['fullscreen', 'fullscreen'] }))
    expect((h.calls[1].args[0] as KioskConfig).permissions).toEqual(['fullscreen'])
    await run(openBody({ permissions: [] }))
    expect((h.calls[2].args[0] as KioskConfig).permissions).toEqual([])
  })

  it('rejects unknown permissions BEFORE any window exists', async () => {
    for (const bad of ['geolocation', 'media', 'clipboard-write', 'FULLSCREEN', '']) {
      const r = await run(openBody({ permissions: [bad] }))
      expect(r.success).toBe(false)
      expect(String(r.summary)).toContain('unsupported permission in permissions')
    }
    expect(h.spies.open).not.toHaveBeenCalled()
  })

  it('rejects non-array and non-string permission values', async () => {
    for (const bad of ['fullscreen', 42, { permissions: [] }, [42], [null]]) {
      const r = await run(openBody({ permissions: bad }))
      expect(r.success).toBe(false)
      expect(String(r.summary)).toContain('permissions must be an array of permission names')
    }
    expect(h.spies.open).not.toHaveBeenCalled()
  })
})

describe('kiosk_open inject validation', () => {
  let h: ReturnType<typeof fakeManager>
  beforeEach(() => { h = fakeManager() })

  const run = async (body: Record<string, unknown>) => handleKioskOp(h.manager, 'kiosk_open', body)

  it('defaults to an empty injection set when absent or null', async () => {
    const absent = openBody()
    delete absent.inject
    await run(absent)
    expect((h.calls[0].args[0] as KioskConfig).inject).toEqual([])
    await run(openBody({ inject: null }))
    expect((h.calls[1].args[0] as KioskConfig).inject).toEqual([])
  })

  it('accepts a validated list preserving array order', async () => {
    await run(openBody({ inject: [
      { name: 'badge', css: '.badge{}', script: 'window.badge = 1' },
      { name: 'telemetry', script: 'window.t = 2' },
    ] }))
    expect((h.calls[0].args[0] as KioskConfig).inject).toEqual([
      { name: 'badge', css: '.badge{}', script: 'window.badge = 1' },
      { name: 'telemetry', css: '', script: 'window.t = 2' },
    ])
  })

  it('rejects bad names, duplicate names, content-free items and oversized items', async () => {
    expect((await run(openBody({ inject: 'yes' }))).success).toBe(false)
    expect((await run(openBody({ inject: ['nope'] }))).success).toBe(false)
    expect((await run(openBody({ inject: [{ name: 'bad name', css: '.x{}' }] }))).success).toBe(false)
    expect((await run(openBody({ inject: [{ name: 'x'.repeat(65), css: '.x{}' }] }))).success).toBe(false)
    expect((await run(openBody({ inject: [{ name: 'a', css: '.a{}' }, { name: 'a', script: 'y()' }] }))).success).toBe(false)
    const empty = await run(openBody({ inject: [{ name: 'void' }] }))
    expect(empty.success).toBe(false)
    expect(String(empty.summary)).toContain('at least one of css or script')
    const tooBig = await run(openBody({ inject: [{ name: 'big', css: 'x'.repeat(256 * 1024 + 1) }] }))
    expect(tooBig.success).toBe(false)
    expect(String(tooBig.summary)).toContain('byte content cap')
    // The cap counts css + script TOGETHER.
    const togetherTooBig = await run(openBody({ inject: [{
      name: 'big', css: 'x'.repeat(128 * 1024), script: 'y'.repeat(128 * 1024 + 1),
    }] }))
    expect(togetherTooBig.success).toBe(false)
    // Exactly at the cap passes.
    await expect(run(openBody({ inject: [{ name: 'edge', css: 'x'.repeat(256 * 1024) }] })))
      .resolves.toMatchObject({ success: true })
    expect(h.spies.open).toHaveBeenCalledTimes(1)
  })

  it('never surfaces injection content in a validation error', async () => {
    const MARKER = 'UNIQUE-CONTENT-MARKER'
    const r = await run(openBody({ inject: [{ name: 'a', css: '.a{}' }, { name: 'a', script: MARKER }] }))
    expect(r.success).toBe(false)
    expect(JSON.stringify(r)).not.toContain(MARKER)
  })
})

describe('generic op parameter validation', () => {
  let h: ReturnType<typeof fakeManager>
  beforeEach(() => { h = fakeManager() })

  it('kiosk_navigate requires an absolute http(s) url', async () => {
    for (const bad of ['ftp://x/', '/relative', 'file:///etc/passwd', '']) {
      const r = await handleKioskOp(h.manager, 'kiosk_navigate', { id: 'wall-1', url: bad })
      expect(r.success).toBe(false)
      expect(String(r.summary)).toContain('url must be an absolute http(s) url')
    }
    expect((await handleKioskOp(h.manager, 'kiosk_navigate', { id: 'wall-1', url: 42 })).summary)
      .toContain('missing required string parameter: url')
    expect((await handleKioskOp(h.manager, 'kiosk_navigate', { id: 'wall-1' })).success).toBe(false)
    expect(h.spies.navigate).not.toHaveBeenCalled()
  })

  it('kiosk_eval requires a script and clamps timeoutMs into 1s–30s', async () => {
    expect((await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1' })).success).toBe(false)
    expect((await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 42 })).success).toBe(false)
    expect((await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 'x()', timeoutMs: '5' })).success).toBe(false)
    expect((await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 'x()', timeoutMs: Number.NaN })).success).toBe(false)

    await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 'a()', timeoutMs: 1 }) // → 1000
    expect(h.calls[0].args[2]).toBe(1_000)
    await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 'a()', timeoutMs: 999_999 }) // → 30000
    expect(h.calls[1].args[2]).toBe(30_000)
    await handleKioskOp(h.manager, 'kiosk_eval', { id: 'wall-1', script: 'a()', timeoutMs: null })
    expect(h.calls[2].args[2]).toBe(5_000)
  })

  it('kiosk_inject validates name, content and size before reaching the manager', async () => {
    for (const bad of [
      { name: 'has space', css: '.x{}' },
      { css: '.x{}' },
      { name: 'ok' },
      { name: 'ok', css: '', script: '' },
      { name: 'ok', css: 'x'.repeat(256 * 1024 + 1) },
    ]) {
      const r = await handleKioskOp(h.manager, 'kiosk_inject', { id: 'wall-1', ...bad })
      expect(r.success).toBe(false)
    }
    expect(h.spies.inject).not.toHaveBeenCalled()
    await handleKioskOp(h.manager, 'kiosk_inject', { id: 'wall-1', name: 'ok', script: 'window.ok = true' })
    expect(h.spies.inject).toHaveBeenCalledTimes(1)
  })

  it('kiosk_remove_inject requires a valid injection name', async () => {
    expect((await handleKioskOp(h.manager, 'kiosk_remove_inject', { id: 'wall-1' })).success).toBe(false)
    expect((await handleKioskOp(h.manager, 'kiosk_remove_inject', { id: 'wall-1', name: 'bad/name' })).success).toBe(false)
    await handleKioskOp(h.manager, 'kiosk_remove_inject', { id: 'wall-1', name: 'badge.v2' })
    expect(h.spies.removeInject).toHaveBeenCalledWith('wall-1', 'badge.v2')
  })

  it('kiosk_set_zoom requires a finite factor', async () => {
    for (const bad of ['2', Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
      expect((await handleKioskOp(h.manager, 'kiosk_set_zoom', { id: 'wall-1', factor: bad })).success).toBe(false)
    }
    expect(h.spies.setZoom).not.toHaveBeenCalled()
    await handleKioskOp(h.manager, 'kiosk_set_zoom', { id: 'wall-1', factor: 0.5 })
    expect(h.spies.setZoom).toHaveBeenCalledWith('wall-1', 0.5)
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
