import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  KioskGuard,
  decideReloadReason,
  type KioskGuardLimits,
  type KioskGuardReason,
} from '../src/kiosk/kiosk-guard'

const BASE_LIMITS: KioskGuardLimits = {
  heapLimitMb: 512,
  nodeLimit: 100_000,
  maxSessionMinutes: 0,
  checkIntervalSeconds: 5,
  minReloadIntervalSeconds: 10,
}

describe('decideReloadReason', () => {
  const ok = { heapUsedMb: 100, nodes: 1_000 }
  const ctx = { now: 1_000_000, sessionStartedAt: 0, lastReloadAt: 0 }

  it('returns null below every threshold', () => {
    expect(decideReloadReason(ok, BASE_LIMITS, ctx)).toBeNull()
  })

  it('fires heap at exactly the limit (>= semantics)', () => {
    expect(decideReloadReason({ ...ok, heapUsedMb: 511.9 }, BASE_LIMITS, ctx)).toBeNull()
    expect(decideReloadReason({ ...ok, heapUsedMb: 512 }, BASE_LIMITS, ctx)).toBe('heap')
  })

  it('fires nodes at exactly the limit, heap first when both exceed', () => {
    expect(decideReloadReason({ ...ok, nodes: 99_999 }, BASE_LIMITS, ctx)).toBeNull()
    expect(decideReloadReason({ ...ok, nodes: 100_000 }, BASE_LIMITS, ctx)).toBe('nodes')
    expect(decideReloadReason({ heapUsedMb: 999, nodes: 999_999 }, BASE_LIMITS, ctx)).toBe('heap')
  })

  it('fires session after maxSessionMinutes, measured from the last reload', () => {
    const limits = { ...BASE_LIMITS, maxSessionMinutes: 30 }
    // 29 minutes after start, never reloaded → below the session age.
    expect(decideReloadReason(ok, limits, { ...ctx, now: 29 * 60_000 })).toBeNull()
    // 30 minutes after start → fires.
    expect(decideReloadReason(ok, limits, { ...ctx, now: 30 * 60_000 })).toBe('session')
    // Reloaded 10 minutes ago → the age clock restarted with the reload.
    const reloaded = { sessionStartedAt: 0, lastReloadAt: 20 * 60_000, now: 30 * 60_000 }
    expect(decideReloadReason(ok, limits, reloaded)).toBeNull()
    expect(decideReloadReason(ok, limits, { ...reloaded, now: 50 * 60_000 })).toBe('session')
  })

  it('maxSessionMinutes 0 disables the session reload entirely', () => {
    expect(decideReloadReason(ok, { ...BASE_LIMITS, maxSessionMinutes: 0 }, { ...ctx, now: 10 * 24 * 60 * 60_000 })).toBeNull()
  })

  it('the cooldown suppresses every reason until minReloadIntervalSeconds elapsed', () => {
    const recent = { ...ctx, lastReloadAt: ctx.now - 5_000 } // 5s ago < 10s cooldown
    expect(decideReloadReason({ heapUsedMb: 9_999, nodes: 9_999_999 }, BASE_LIMITS, recent)).toBeNull()
    const cooled = { ...ctx, lastReloadAt: ctx.now - 10_000 } // exactly the cooldown
    expect(decideReloadReason({ heapUsedMb: 9_999 }, BASE_LIMITS, cooled)).toBe('heap')
  })

  it('ignores non-finite samples instead of firing on garbage metrics', () => {
    expect(decideReloadReason({ heapUsedMb: Number.NaN, nodes: Number.NaN }, BASE_LIMITS, ctx)).toBeNull()
  })
})

describe('KioskGuard interval', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function harness(sampleValue: { heapUsedMb: number; nodes: number } | null) {
    const sample = vi.fn(async () => sampleValue)
    const reloads: KioskGuardReason[] = []
    const reload = vi.fn(async (reason: KioskGuardReason) => { reloads.push(reason) })
    const guard = new KioskGuard({ sample, reload, context: () => ({ now: Date.now(), sessionStartedAt: 0, lastReloadAt: 0 }) }, BASE_LIMITS)
    return { guard, sample, reload, reloads }
  }

  it('does not sample before the interval, then samples every interval', async () => {
    const h = harness({ heapUsedMb: 10, nodes: 10 })
    h.guard.start()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(h.sample).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(h.sample).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.sample).toHaveBeenCalledTimes(2)
    h.guard.stop()
  })

  it('reloads through the callback when a threshold is exceeded', async () => {
    const h = harness({ heapUsedMb: 600, nodes: 10 })
    h.guard.start()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.reloads).toEqual(['heap'])
    h.guard.stop()
  })

  it('skips a null sample and never reloads on it', async () => {
    const h = harness(null)
    h.guard.start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.sample).toHaveBeenCalledTimes(2)
    expect(h.reload).not.toHaveBeenCalled()
    h.guard.stop()
  })

  it('swallows sampler failures and keeps ticking', async () => {
    const sample = vi.fn(async () => { throw new Error('renderer is navigating') })
    const guard = new KioskGuard({ sample, reload: vi.fn(), context: () => ({ now: 0, sessionStartedAt: 0, lastReloadAt: 0 }) }, BASE_LIMITS)
    guard.start()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(sample).toHaveBeenCalledTimes(2)
    guard.stop()
  })

  it('never overlaps a slow sample with the next tick', async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const sample = vi.fn(() => blocked.then(() => ({ heapUsedMb: 10, nodes: 10 })))
    const reload = vi.fn()
    const guard = new KioskGuard({ sample, reload, context: () => ({ now: 0, sessionStartedAt: 0, lastReloadAt: 0 }) }, BASE_LIMITS)
    guard.start()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sample).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(sample).toHaveBeenCalledTimes(1) // still in flight — ticks skipped
    release()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sample).toHaveBeenCalledTimes(2)
    guard.stop()
  })

  it('fires onTick after each completed tick', async () => {
    const onTick = vi.fn()
    const guard = new KioskGuard(
      { sample: async () => ({ heapUsedMb: 1, nodes: 1 }), reload: vi.fn(), context: () => ({ now: 0, sessionStartedAt: 0, lastReloadAt: 0 }) },
      BASE_LIMITS,
      { onTick },
    )
    guard.start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(onTick).toHaveBeenCalledTimes(2)
    guard.stop()
  })

  it('updateLimits restarts the timer when the interval changed', async () => {
    const h = harness({ heapUsedMb: 10, nodes: 10 })
    h.guard.start()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.sample).toHaveBeenCalledTimes(1)
    h.guard.updateLimits({ ...BASE_LIMITS, checkIntervalSeconds: 60 })
    // The old 5s schedule is gone: 55s later nothing fired yet.
    await vi.advanceTimersByTimeAsync(55_000)
    expect(h.sample).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.sample).toHaveBeenCalledTimes(2)
    h.guard.stop()
  })

  it('updateLimits keeps the timer running when only thresholds changed', async () => {
    const h = harness({ heapUsedMb: 10, nodes: 10 })
    h.guard.start()
    h.guard.updateLimits({ ...BASE_LIMITS, heapLimitMb: 9 })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.reloads).toEqual(['heap'])
    h.guard.stop()
  })

  it('stop is idempotent and halts sampling', async () => {
    const h = harness({ heapUsedMb: 10, nodes: 10 })
    h.guard.start()
    h.guard.stop()
    h.guard.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.sample).not.toHaveBeenCalled()
  })
})
