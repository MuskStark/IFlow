/**
 * Process-wide busy latch for every update/restart handover, shared by the two entry points
 * that can arm destructive pipelines:
 *
 *   - `manual`      — the renderer-driven install (update:download-install in ipc/update.ts)
 *   - `fleet-apply` — the fleet-driven app_update_apply (browser/shell-ops.ts)
 *   - `restart`     — the fleet-driven app_restart (browser/shell-ops.ts)
 *
 * Two pipelines must never overlap: arming a second replace script overwrites the bat/sh and
 * go files while the armed script may already be executing (a self-modifying script corrupts
 * itself), and a restart racing an apply could robocopy a tree over a quitting shell. Owners
 * are released when their job ends WITHOUT arming anything (declined consent, validation
 * failure, manual-download fallback); a job that did arm keeps the latch until the process
 * exits — at that point no new pipeline may start anyway.
 */

let busyOwner: string | null = null

/** Try to take the latch for `owner`. False when another job holds it (the shell is busy). */
export function acquireUpdateJobBusy(owner: string): boolean {
  if (busyOwner !== null) return false
  busyOwner = owner
  return true
}

/** Release the latch, but only if `owner` still holds it (never steal a concurrent job's latch). */
export function releaseUpdateJobBusy(owner: string): void {
  if (busyOwner === owner) busyOwner = null
}

/** True while any update/restart job holds the latch. */
export function isUpdateJobBusy(): boolean {
  return busyOwner !== null
}

/** The current latch owner ('manual' | 'fleet-apply' | 'restart'), or null when idle. */
export function updateJobBusyOwner(): string | null {
  return busyOwner
}
