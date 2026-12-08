/**
 * Periodic memory/session guard for one kiosk window.
 *
 * Every `checkIntervalSeconds` the guard samples the page (heap + DOM node count) and asks
 * {@link decideReloadReason} whether the page must be renewed. Reasons, in priority order:
 * 'heap' (JS heap reached `heapLimitMb`), 'nodes' (DOM reached `nodeLimit`), 'session' (the
 * page session has run for `maxSessionMinutes`; 0 disables it). A reload is never issued more
 * often than `minReloadIntervalSeconds` after the previous one — the cooldown is checked
 * FIRST, so a threshold that stays exceeded (metrics lag the reload) cannot cause a burst.
 *
 * The decision logic is a pure function so thresholds and cooldown can be unit-tested without
 * Electron; the class only owns the interval, overlap protection and error swallowing.
 */

export interface KioskGuardLimits {
  /** Reload once the page's used heap reaches this size, in MB. */
  heapLimitMb: number
  /** Reload once the page holds this many DOM nodes. */
  nodeLimit: number
  /** Reload at least this often, in minutes (0 = off). */
  maxSessionMinutes: number
  /** Seconds between memory samples. */
  checkIntervalSeconds: number
  /** Minimum seconds between two guard reloads (cooldown). */
  minReloadIntervalSeconds: number
}

export interface KioskGuardSample {
  /** Used JS heap (or renderer process working set as fallback), in MB. */
  heapUsedMb: number
  /** DOM node count of the page. */
  nodes: number
}

export type KioskGuardReason = 'heap' | 'nodes' | 'session'

export interface KioskGuardCallbacks {
  /** Sample the live page; return null (skip this tick) when the page is not reachable. */
  sample(): Promise<KioskGuardSample | null>
  /** Issue the reload for the given reason. Failures are tolerated (never thrown). */
  reload(reason: KioskGuardReason): void | Promise<void>
  /**
   * Reload bookkeeping owned by the kiosk entry: `lastReloadAt` also covers manual reloads,
   * so they participate in the same cooldown.
   */
  context(): { now: number; sessionStartedAt: number; lastReloadAt: number }
}

export interface KioskGuardOptions {
  /** Called after every completed tick (used to reset the relaunch backoff on stable launches). */
  onTick?: () => void
}

const MS_PER_SECOND = 1_000
const MS_PER_MINUTE = 60_000

/**
 * Why the page should be reloaded now, or null. The cooldown runs first; a sample taken
 * before the previous reload settled can never trigger another one.
 */
export function decideReloadReason(
  sample: KioskGuardSample,
  limits: KioskGuardLimits,
  ctx: { now: number; sessionStartedAt: number; lastReloadAt: number },
): KioskGuardReason | null {
  if (
    ctx.lastReloadAt > 0
    && ctx.now - ctx.lastReloadAt < limits.minReloadIntervalSeconds * MS_PER_SECOND
  ) {
    return null
  }
  if (Number.isFinite(sample.heapUsedMb) && sample.heapUsedMb >= limits.heapLimitMb) {
    return 'heap'
  }
  if (Number.isFinite(sample.nodes) && sample.nodes >= limits.nodeLimit) {
    return 'nodes'
  }
  if (
    limits.maxSessionMinutes > 0
    && ctx.now - Math.max(ctx.lastReloadAt, ctx.sessionStartedAt)
      >= limits.maxSessionMinutes * MS_PER_MINUTE
  ) {
    return 'session'
  }
  return null
}

/** Owns the sampling interval for one running kiosk. {@link stop} is idempotent. */
export class KioskGuard {
  private timer: ReturnType<typeof setInterval> | null = null
  private sampling = false

  constructor(
    private readonly callbacks: KioskGuardCallbacks,
    private limits: KioskGuardLimits,
    private readonly options: KioskGuardOptions = {},
  ) {}

  start(): void {
    this.stop()
    this.timer = setInterval(
      () => { void this.tick() },
      this.limits.checkIntervalSeconds * MS_PER_SECOND,
    )
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Apply new thresholds; restarts the timer when the sampling interval changed. */
  updateLimits(limits: KioskGuardLimits): void {
    const intervalChanged = limits.checkIntervalSeconds !== this.limits.checkIntervalSeconds
    this.limits = limits
    if (this.timer !== null && intervalChanged) this.start()
  }

  private async tick(): Promise<void> {
    // Never overlap samples: a slow executeJavaScript must not stack up concurrent reloads.
    if (this.sampling) return
    this.sampling = true
    try {
      const value = await this.callbacks.sample()
      if (value) {
        const reason = decideReloadReason(value, this.limits, this.callbacks.context())
        if (reason) await this.callbacks.reload(reason)
      }
    } catch {
      // A failed sample/reload is skipped; the next interval tries again. Renderer death is
      // covered by the kiosk entry's crash/relaunch handling — the guard never throws.
    } finally {
      this.sampling = false
      this.options.onTick?.()
    }
  }
}
