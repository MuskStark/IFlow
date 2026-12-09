import { describe, it, expect } from 'vitest'

import {
  buildMonitorPanelScript,
  buildMonitorPayload,
  buildMonitorUpdateScript,
  monitorBarTone,
  monitorReasonText,
  monitorSinceText,
  MONITOR_BAD_RATIO,
  MONITOR_POLL_MS,
  MONITOR_REMOVE_SCRIPT,
  MONITOR_WARN_RATIO,
  type MonitorPanelInput,
} from '../src/kiosk/kiosk-monitor'

function payloadInput(overrides: Partial<MonitorPanelInput> = {}): MonitorPanelInput {
  return {
    state: 'running',
    url: 'https://wall.example.com/board',
    heapLimitMb: 512,
    nodeLimit: 100_000,
    reloadCount: 2,
    lastReloadReason: 'heap',
    lastReloadAt: 60_000,
    zoomFactor: 1.1,
    stale: false,
    zh: false,
    now: 360_000,
    heapUsedMb: 120,
    nodes: 4_000,
    ...overrides,
  }
}

describe('monitor bar tones (amber ≥75 %, red ≥90 %)', () => {
  it('ranks ok below 75 %, warn below 90 %, bad at or above 90 %', () => {
    expect(MONITOR_WARN_RATIO).toBe(0.75)
    expect(MONITOR_BAD_RATIO).toBe(0.9)
    expect(monitorBarTone(100, 512)).toBe('ok')
    expect(monitorBarTone(384, 512)).toBe('warn') // exactly 75 %
    expect(monitorBarTone(383, 512)).toBe('ok')
    expect(monitorBarTone(461, 512)).toBe('bad') // ~90 %
    expect(monitorBarTone(600, 512)).toBe('bad') // clamped render, red tone
  })

  it('is ok when there is no sample or no configured limit', () => {
    expect(monitorBarTone(null, 512)).toBe('ok')
    expect(monitorBarTone(500, 0)).toBe('ok')
    expect(monitorBarTone(Number.NaN, 512)).toBe('ok')
  })
})

describe('monitor copy', () => {
  it('maps known reload reasons and shows unknown ones raw', () => {
    expect(monitorReasonText('heap', false)).toBe('memory limit')
    expect(monitorReasonText('nodes', false)).toBe('DOM limit')
    expect(monitorReasonText('session', false)).toBe('scheduled')
    expect(monitorReasonText('crash', false)).toBe('crash')
    expect(monitorReasonText('manual', false)).toBe('manual')
    expect(monitorReasonText('operator-review', false)).toBe('operator-review')
    expect(monitorReasonText('', false)).toBe('—')
    expect(monitorReasonText('heap', true)).toBe('内存阈值')
    expect(monitorReasonText('manual', true)).toBe('手动')
    expect(monitorReasonText('', true)).toBe('—')
  })

  it('formats the time since the last reload in both locales', () => {
    expect(monitorSinceText(0, 360_000, false)).toBe('—')
    expect(monitorSinceText(355_000, 360_000, false)).toBe('just now')
    expect(monitorSinceText(60_000, 360_000, false)).toBe('5 min ago')
    expect(monitorSinceText(0, 360_000, true)).toBe('—')
    expect(monitorSinceText(355_000, 360_000, true)).toBe('刚刚')
    expect(monitorSinceText(60_000, 360_000, true)).toBe('5 分钟前')
    expect(monitorSinceText(-5_000, 360_000, false)).toBe('—') // clock skew → never
  })

  it('localizes the whole payload (zh for zh copy, en otherwise)', () => {
    const en = buildMonitorPayload(payloadInput())
    expect(en.labels.title).toBe('Kiosk monitor')
    expect(en.stateText).toBe('Running')
    expect(en.stateTone).toBe('ok')
    expect(en.host).toBe('wall.example.com')
    expect(en.reloadsText).toBe('2 · memory limit')
    expect(en.lastReloadText).toBe('5 min ago')
    expect(en.zoomText).toBe('110%')
    expect(en.scale).toBeCloseTo(1 / 1.1, 4)
    expect(en.heapMb).toBe(120)
    expect(en.nodes).toBe(4_000)

    const zh = buildMonitorPayload(payloadInput({ zh: true }))
    expect(zh.labels.title).toBe('大屏监控')
    expect(zh.labels.memory).toBe('内存')
    expect(zh.labels.zoom).toBe('缩放')
    expect(zh.reloadsText).toBe('2 · 内存阈值')
    expect(zh.lastReloadText).toBe('5 分钟前')

    const restarting = buildMonitorPayload(payloadInput({ state: 'restarting' }))
    expect(restarting.stateText).toBe('Restarting')
    expect(restarting.stateTone).toBe('warn')
    const stopped = buildMonitorPayload(payloadInput({ state: 'stopped' }))
    expect(stopped.stateText).toBe('Stopped')
    expect(stopped.stateTone).toBe('bad')
  })

  it('marks stale payloads and never-sampled ones', () => {
    const stale = buildMonitorPayload(payloadInput({ stale: true }))
    expect(stale.stale).toBe(true)
    expect(stale.labels.stale).toBe('Stale — last known values')
    const fresh = buildMonitorPayload(payloadInput({ heapUsedMb: null, nodes: null }))
    expect(fresh.heapMb).toBeNull()
    expect(fresh.nodes).toBeNull()
    const noReloads = buildMonitorPayload(payloadInput({ reloadCount: 0, lastReloadReason: '', lastReloadAt: 0 }))
    expect(noReloads.reloadsText).toBe('0')
    expect(noReloads.lastReloadText).toBe('—')
    const zoomedOut = buildMonitorPayload(payloadInput({ zoomFactor: 0.25 }))
    expect(zoomedOut.zoomText).toBe('25%')
    expect(zoomedOut.scale).toBe(4)
    const plain = buildMonitorPayload(payloadInput({ zoomFactor: 1 }))
    expect(plain.scale).toBe(1)
  })
})

describe('monitor page scripts', () => {
  it('the panel script creates a closed shadow host at the top-left with immutable chrome', () => {
    const script = buildMonitorPanelScript(buildMonitorPayload(payloadInput()))
    expect(script).toContain("attachShadow({ mode: 'closed' })")
    expect(script).toContain('fengyu-kiosk-monitor-host')
    expect(script).toContain('z-index:2147483647')
    expect(script).toContain('position:fixed;top:12px;left:12px')
    expect(script).toContain('transform-origin:top left')
    // The initial render happens right away, and the payload mirror lets tests read it.
    expect(script).toContain('window.__fengyuKioskMonitorUpdate(')
    expect(script).toContain('__fengyuKioskMonitorState')
    expect(script).toContain('"Kiosk monitor"')
    // Thresholds ride in from the module constants (single source of truth).
    expect(script).toContain(String(MONITOR_WARN_RATIO))
    expect(script).toContain(String(MONITOR_BAD_RATIO))
  })

  it('the 1 Hz update script samples the page and renders in ONE evaluate', () => {
    const script = buildMonitorUpdateScript(buildMonitorPayload(payloadInput()))
    expect(script).toContain('performance.memory.usedJSHeapSize')
    expect(script).toContain("document.querySelectorAll('*').length")
    expect(script).toContain('__fengyuKioskMonitorUpdate(merged)')
    expect(script).toContain('return { heap: heap, nodes: nodes }')
    expect(script).toContain('1048576') // raw bytes → MB inside the page
  })

  it('uses the documented 1 s cadence and a guarded remove script', () => {
    expect(MONITOR_POLL_MS).toBe(1_000)
    expect(MONITOR_REMOVE_SCRIPT).toContain("getElementById('fengyu-kiosk-monitor-host')")
    expect(MONITOR_REMOVE_SCRIPT).toContain('__fengyuKioskMonitorHost = false')
  })
})
