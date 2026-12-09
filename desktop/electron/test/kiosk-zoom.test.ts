import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildOverlayScaleScript,
  buildZoomIndicatorScript,
  clampZoom,
  defaultKioskStateFile,
  KioskStateStore,
  stepZoom,
  zoomOriginKey,
  zoomPercent,
  ZoomWheelGate,
  WHEEL_STEP_INTERVAL_MS,
  ZOOM_MAX,
  ZOOM_MIN,
} from '../src/kiosk/kiosk-zoom'

describe('zoom math', () => {
  it('steps multiplicative ×1.1 / ÷1.1 and clamps to 25 %…500 %', () => {
    expect(stepZoom(1, 'in')).toBe(1.1)
    expect(stepZoom(1.1, 'in')).toBe(1.21)
    expect(stepZoom(1.21, 'out')).toBe(1.1)
    expect(stepZoom(1.1, 'out')).toBeCloseTo(1, 10)
    expect(stepZoom(5, 'in')).toBe(ZOOM_MAX)
    expect(stepZoom(0.25, 'out')).toBe(ZOOM_MIN)
    expect(stepZoom(0.27, 'out')).toBe(ZOOM_MIN) // 0.27/1.1 ≈ 0.245 → clamps to the floor
    expect(stepZoom(4.6, 'in')).toBe(ZOOM_MAX) // 5.06 → clamps to the ceiling
  })

  it('resets to exactly 100 % and collapses non-finite factors to 1', () => {
    expect(stepZoom(3.3, 'reset')).toBe(1)
    expect(clampZoom(Number.NaN)).toBe(1)
    expect(clampZoom(0)).toBe(1)
    expect(clampZoom(-2)).toBe(1)
    expect(clampZoom(2)).toBe(2)
  })

  it('formats the display percent', () => {
    expect(zoomPercent(1)).toBe(100)
    expect(zoomPercent(1.1)).toBe(110)
    expect(zoomPercent(0.25)).toBe(25)
    expect(zoomPercent(5)).toBe(500)
  })

  it('keys per-site zoom to the origin and rejects non-web URLs', () => {
    expect(zoomOriginKey('https://wall.example.com/a?b=c#d')).toBe('https://wall.example.com')
    expect(zoomOriginKey('http://127.0.0.1:45921/board')).toBe('http://127.0.0.1:45921')
    expect(zoomOriginKey('data:text/html;charset=utf-8,hi')).toBeNull()
    expect(zoomOriginKey('file:///etc/passwd')).toBeNull()
    expect(zoomOriginKey('not a url')).toBeNull()
  })
})

describe('ZoomWheelGate', () => {
  it('lets the first command through then coalesces within the window', () => {
    let now = 1_000
    const gate = new ZoomWheelGate(WHEEL_STEP_INTERVAL_MS, () => now)
    expect(gate.tryAcquire()).toBe(true)
    expect(gate.tryAcquire()).toBe(false)
    now += WHEEL_STEP_INTERVAL_MS - 1
    expect(gate.tryAcquire()).toBe(false)
    now += 1
    expect(gate.tryAcquire()).toBe(true)
  })

  it('coalesces a rapid pinch flick to one step per the documented 150 ms window', () => {
    let now = 0
    const gate = new ZoomWheelGate(150, () => now)
    const accepted: number[] = []
    for (now = 0; now < 1_000; now += 20) {
      if (gate.tryAcquire()) accepted.push(now)
    }
    // 20 ms gesture ticks → one accepted step every 150 ms.
    expect(accepted).toEqual([0, 160, 320, 480, 640, 800, 960])
  })
})

describe('zoom indicator + overlay scale scripts', () => {
  it('builds a closed-shadow indicator with the guarded hint hook and a fade', () => {
    const script = buildZoomIndicatorScript({ zh: false })
    expect(script).toContain("attachShadow({ mode: 'closed' })")
    expect(script).toContain('fengyu-kiosk-zoom-host')
    expect(script).toContain('__fengyuKioskZoomHint')
    expect(script).toContain('__fengyuKioskZoomScale')
    expect(script).toContain('"Zoom"') // en copy embedded
    expect(buildZoomIndicatorScript({ zh: true })).toContain('页面缩放')
  })

  it('compensates the top-right overlays so they keep a constant on-screen size', () => {
    expect(buildOverlayScaleScript(1)).toContain('var t = "";') // no transform at 100 %
    const scaled = buildOverlayScaleScript(1.21)
    expect(scaled).toContain('scale(0.8264)')
    expect(scaled).toContain('fengyu-kiosk-exit-host')
    expect(scaled).toContain('fengyu-kiosk-zoom-host')
    expect(scaled).toContain('transformOrigin')
  })
})

describe('KioskStateStore', () => {
  const dirs: string[] = []
  const newStore = (): KioskStateStore => {
    const dir = mkdtempSync(join(tmpdir(), 'fengyu-kiosk-state-'))
    dirs.push(dir)
    return new KioskStateStore(join(dir, 'kiosk-state.json'))
  }
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  it('round-trips per-origin factors and deletes them on reset', () => {
    const store = newStore()
    expect(store.loadZoom('wall-1', 'https://a.example.com')).toBeNull()
    store.saveZoom('wall-1', 'https://a.example.com', 1.21)
    store.saveZoom('wall-1', 'https://b.example.com', 0.5)
    store.saveZoom('wall-2', 'https://a.example.com', 2)
    expect(store.loadZoom('wall-1', 'https://a.example.com')).toBe(1.21)
    expect(store.loadZoom('wall-1', 'https://b.example.com')).toBe(0.5)
    expect(store.loadZoom('wall-2', 'https://a.example.com')).toBe(2)

    store.saveZoom('wall-1', 'https://a.example.com', null) // reset deletes only that origin
    expect(store.loadZoom('wall-1', 'https://a.example.com')).toBeNull()
    expect(store.loadZoom('wall-1', 'https://b.example.com')).toBe(0.5)
    expect(store.loadZoom('wall-2', 'https://a.example.com')).toBe(2)
  })

  it('persists monitor visibility including an explicit OFF', () => {
    const store = newStore()
    expect(store.loadMonitorVisible('wall-1')).toBeNull()
    store.saveMonitorVisible('wall-1', false)
    expect(store.loadMonitorVisible('wall-1')).toBe(false)
    store.saveMonitorVisible('wall-1', true)
    expect(store.loadMonitorVisible('wall-1')).toBe(true)
  })

  it('survives an app restart: a fresh instance over the same file reads everything back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fengyu-kiosk-state-'))
    dirs.push(dir)
    const file = join(dir, 'kiosk-state.json')
    const first = new KioskStateStore(file)
    first.saveZoom('wall-1', 'https://a.example.com', 1.21)
    first.saveMonitorVisible('wall-1', true)
    const second = new KioskStateStore(file) // simulates the restart
    expect(second.loadZoom('wall-1', 'https://a.example.com')).toBe(1.21)
    expect(second.loadMonitorVisible('wall-1')).toBe(true)
  })

  it('creates missing parent dirs, stays readable on disk, tolerates corruption', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fengyu-kiosk-state-'))
    dirs.push(dir)
    const file = join(dir, 'nested', 'kiosk-state.json') // missing parent dir is created
    const store = new KioskStateStore(file)
    store.saveZoom('wall-1', 'https://a.example.com', 1.1)
    expect(existsSync(file)).toBe(true)
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { zoom: Record<string, Record<string, number>> }
    expect(onDisk.zoom['wall-1']['https://a.example.com']).toBe(1.1)

    // Corrupt the file: the next read starts from the empty state instead of throwing.
    writeFileSync(file, '<html>not json</html>')
    const broken = new KioskStateStore(file)
    expect(broken.loadZoom('wall-1', 'https://a.example.com')).toBeNull()
    expect(broken.loadMonitorVisible('wall-1')).toBeNull()

    // An out-of-range stored factor is clamped back into the documented bounds.
    writeFileSync(file, JSON.stringify({ version: 1, zoom: { 'wall-1': { 'https://a.example.com': 42 } }, monitor: {} }))
    const clamping = new KioskStateStore(file)
    expect(clamping.loadZoom('wall-1', 'https://a.example.com')).toBe(5)
  })

  it('resolves the default file under the given userData dir', () => {
    expect(defaultKioskStateFile('/data')).toBe(join('/data', 'kiosk-state.json'))
  })
})
