import { app } from 'electron'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import { runtimeRoot } from '../desktop/runtime-paths'
import { destroyWindowsAndQuitForRestart, quitForReplaceScript } from '../desktop/graceful-quit'
import { isUosBuild } from '../desktop/uos'
import { logUpdate } from '../updater/update-log'
import { acquireUpdateJobBusy, releaseUpdateJobBusy } from '../updater/update-job-state'
import { compareVersions, stripLeadingV } from '../updater/portable-shared'
import {
  extractLocalPortableZip,
  armPortableUpdate,
  preCopyPortable,
  releasePortableUpdate,
  isWindowsPortable,
} from '../updater/portable-updater'
import {
  extractLocalLinuxPortableZip,
  armLinuxPortableUpdate,
  releaseLinuxPortableUpdate,
  isLinuxPortable,
  linuxPortableAssetName,
} from '../updater/linux-portable-updater'

/**
 * Shell-level ops on the browser bridge, callable only by the backend (same token as every
 * bridge op): the fleet channel's remote restart and remote app update (fleet-protocol.md §5.5).
 *
 * Both methods arm-and-return: the destructive handover (window destroy, app.quit(), and for
 * Windows the multi-minute pre-copy) runs AFTER the HTTP response has been written so the ack
 * never races the quit and the bridge's serialized queue is never blocked by it. Per §5.5 the
 * app_update_apply ack is sent as soon as the replace job is ARMED — re-verification and
 * extraction happen inside the handler first, so a large archive legitimately holds the queue
 * for the verify+extract window.
 *
 * A shared busy latch (updater/update-job-state.ts) makes the manual renderer-driven install and
 * these fleet ops mutually exclusive: two armed replace scripts would overwrite each other's
 * bat/sh + go files mid-execution, and a restart racing an apply could copy a tree over a
 * quitting shell.
 */

/** Owners used in the shared busy latch (see updater/update-job-state.ts). */
const FLEET_APPLY_OWNER = 'fleet-apply'
const RESTART_OWNER = 'restart'

/** `MAJOR.MINOR.PATCH` + optional `-alpha|-beta|-rc.N` — the app semver shape (§5.3). */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/

/** Sha256 envelope the fleet channel sends; compared case-insensitively. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/i

export type ShellOpEnvelope = Record<string, unknown>

/**
 * Dispatch the shell-op family. Every expected failure is returned as a `{ success: false,
 * summary }` envelope; an unexpected throw lands here too, so the bridge never sees a rejected
 * shell op without an envelope.
 */
export async function handleShellOp(method: string, params: Record<string, unknown>): Promise<ShellOpEnvelope> {
  try {
    if (method === 'app_restart') return handleAppRestart(params)
    if (method === 'app_update_apply') return await handleAppUpdateApply(params)
    return { success: false, summary: `unknown shell op: ${method}` }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logUpdate(`[shell] ${method} FAILED: ${message}`)
    return { success: false, summary: message }
  }
}

/**
 * `app_restart { reason }` → graceful quit + relaunch of the SAME executable with the same
 * args (plus `--no-sandbox` when the UOS launch policy would add it) and the user's
 * environment, via Electron's app.relaunch (fires when this instance exits — the graceful-quit
 * handler shuts the backend down first). Refused while any update job holds the busy latch.
 */
function handleAppRestart(params: Record<string, unknown>): ShellOpEnvelope {
  const reason = typeof params.reason === 'string' && params.reason.trim().length > 0
    ? params.reason.trim()
    : null
  if (!reason) {
    return { success: false, summary: 'invalid params: reason (string) is required' }
  }
  if (!acquireUpdateJobBusy(RESTART_OWNER)) {
    logUpdate('[shell] app_restart refused: an update job is armed or in progress')
    return { success: false, summary: 'shell busy: an update job is armed or in progress; restart refused' }
  }
  logUpdate(`[shell] app_restart accepted (reason: ${reason}); arming relaunch + quit`)
  const args = [...process.argv.slice(1)]
  let sandboxNote = ''
  if (isUosBuild() && !args.includes('--no-sandbox')) {
    args.push('--no-sandbox')
    sandboxNote = ' (+ --no-sandbox per the UOS launch policy)'
  }
  try {
    app.relaunch({ args })
  } catch (err) {
    // Relaunch failed before anything was armed — release the latch so update jobs can run.
    releaseUpdateJobBusy(RESTART_OWNER)
    throw err
  }
  logUpdate(`[shell] relaunch armed: same executable, ${args.length} arg(s)${sandboxNote}, inherited environment`)
  // Defer the handover one macrotask: every response write on the bridge is a microtask, so
  // this guarantees the ack is on the wire before windows are destroyed and app.quit() begins.
  setTimeout(() => {
    logUpdate('[shell] quitting; before-quit shuts the backend down, then the same executable relaunches')
    destroyWindowsAndQuitForRestart()
  }, 0)
  return { success: true, summary: `restart armed (reason: ${reason}); the shell quits and relaunches the same executable` }
}

/**
 * `app_update_apply { filePath, sha256, version, kind: "portable-zip" }` → re-verify the
 * backend-delivered archive and hand it to the EXISTING portable replace pipeline for the
 * running platform. Ack (`success: true`) is sent as soon as the replace job is armed; the
 * pre-copy (Windows), go-file release, quit, and relaunch continue after the response.
 */
async function handleAppUpdateApply(params: Record<string, unknown>): Promise<ShellOpEnvelope> {
  // Install-type gate first (§5.5 normative summary): only the self-updatable portable
  // installs may apply. deb / NSIS / AppImage / macOS answer unsupported-install-type even
  // before deeper validation.
  const windowsPortable = isWindowsPortable()
  const linuxPortable = isLinuxPortable()
  if (!windowsPortable && !linuxPortable) {
    logUpdate('[shell] app_update_apply refused: unsupported install type (only Windows/Linux portable self-update is supported)')
    return { success: false, summary: 'unsupported install type' }
  }

  const filePath = params.filePath
  const sha256 = params.sha256
  const version = params.version
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return { success: false, summary: 'invalid params: filePath (string) is required' }
  }
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
    return { success: false, summary: 'invalid params: sha256 must be a 64-character hex digest' }
  }
  if (typeof version !== 'string' || !VERSION_PATTERN.test(stripLeadingV(version))) {
    return { success: false, summary: 'invalid params: version must be MAJOR.MINOR.PATCH(-alpha|-beta|-rc.N)' }
  }
  if (params.kind !== 'portable-zip') {
    return { success: false, summary: 'invalid params: kind must be "portable-zip"' }
  }

  // Take the busy latch BEFORE any expensive work: a second apply arriving mid-verification
  // must be refused, not queued behind an arm that is about to quit.
  if (!acquireUpdateJobBusy(FLEET_APPLY_OWNER)) {
    logUpdate('[shell] app_update_apply refused: an update job is armed or in progress')
    return { success: false, summary: 'shell busy: an update job is armed or in progress; apply refused' }
  }
  try {
    const target = resolveContainedDownload(filePath)
    const cleanVersion = stripLeadingV(version)
    const archiveName = basename(target)
    if (!expectedArchiveNames(cleanVersion, windowsPortable).includes(archiveName)) {
      throw new Error(
        `refused: archive file name "${archiveName}" does not match the expected portable package name for version ${cleanVersion}`,
      )
    }
    const running = app.getVersion()
    if (compareVersions(cleanVersion, running) <= 0) {
      throw new Error(`refused: version ${cleanVersion} is not newer than the running ${running}; downgrades are never applied`)
    }
    logUpdate(`[shell] app_update_apply: re-verifying sha256 of ${archiveName} (backend declared ${sha256.toLowerCase()})`)
    const actual = await sha256File(target)
    if (actual !== sha256.toLowerCase()) {
      // The digest and the archive path are safe to log; file contents never are.
      throw new Error(`sha256 mismatch: archive digest ${actual} does not match the declared ${sha256.toLowerCase()}`)
    }

    // Stage the verified local archive through the SAME pipeline the manual flow uses.
    const extractDir = windowsPortable
      ? extractLocalPortableZip(target)
      : extractLocalLinuxPortableZip(target)
    if (windowsPortable) {
      armPortableUpdate(extractDir)
    } else {
      armLinuxPortableUpdate(extractDir)
    }
    logUpdate(
      `[shell] portable update ${running} -> ${cleanVersion} armed (${windowsPortable ? 'windows' : 'linux'} portable); ` +
        'ack returned, the quit handover continues after the response',
    )
    // Pre-copy (Windows), go-file release, quit, relaunch — strictly AFTER the ack (macrotask;
    // see the note in handleAppRestart). If the continuation dies before the go-file is
    // released, the armed replace script self-heals after ~10 min and finishes on its own.
    setTimeout(() => {
      void finishFleetApply(windowsPortable, extractDir).catch((err) => {
        logUpdate(`[shell] apply continuation FAILED (the armed replace script self-heals after ~10 min): ${err instanceof Error ? err.message : String(err)}`)
      })
    }, 0)
    return {
      success: true,
      summary: `portable update to ${cleanVersion} armed; the shell quits and the replace script relaunches the new version`,
      version: cleanVersion,
    }
  } catch (err) {
    // Nothing was armed on any path that reaches here — release the latch for the next job.
    releaseUpdateJobBusy(FLEET_APPLY_OWNER)
    const message = err instanceof Error ? err.message : String(err)
    logUpdate(`[shell] app_update_apply refused: ${message}`)
    return { success: false, summary: message }
  }
}

/** Post-ack half of the fleet apply: the exact choreography the manual install path runs. */
async function finishFleetApply(windowsPortable: boolean, extractDir: string): Promise<void> {
  if (windowsPortable) {
    await preCopyPortable(extractDir)
    releasePortableUpdate()
  } else {
    releaseLinuxPortableUpdate()
  }
  quitForReplaceScript()
}

/**
 * Windows portable asset name(s) for `version`. The self-updater consumes the CI artifact
 * `iFlow-<version>-win32-x64-portable.zip`; fleet-protocol.md §5.2 names `win-x64` — accept
 * both spellings so a publisher-side naming fix cannot orphan already-deployed shells. Linux
 * uses the single canonical `linuxPortableAssetName` shape (arch follows the running process).
 */
function expectedArchiveNames(version: string, windowsPortable: boolean): string[] {
  if (windowsPortable) {
    return [`iFlow-${version}-win32-x64-portable.zip`, `iFlow-${version}-win-x64-portable.zip`]
  }
  return [linuxPortableAssetName(version)]
}

/**
 * Containment gate for `filePath`: it must be an absolute, normalized path INSIDE
 * `<runtimeRoot>/fleet/downloads/` — the backend's download directory. Throws with an
 * actionable summary on any violation: `..` segments, relative paths, sibling-directory
 * prefixes (`downloads-evil/`), missing files, non-files, and symlinks whose target escapes
 * the directory (checked via realpath of BOTH the file and the directory).
 */
function resolveContainedDownload(filePath: string): string {
  if (filePath.split(/[\\/]/).includes('..')) {
    throw new Error('invalid params: filePath must not contain ".." segments')
  }
  if (!isAbsolute(filePath)) {
    throw new Error('invalid params: filePath must be an absolute path inside <runtimeRoot>/fleet/downloads/')
  }
  const downloadsDir = resolve(runtimeRoot(), 'fleet', 'downloads')
  const resolved = resolve(filePath)
  if (!resolved.startsWith(downloadsDir + sep)) {
    throw new Error('invalid params: filePath must be inside <runtimeRoot>/fleet/downloads/')
  }
  let realDownloadsDir: string
  try {
    realDownloadsDir = realpathSync(downloadsDir)
  } catch {
    throw new Error('refused: the fleet downloads directory does not exist')
  }
  let realFile: string
  try {
    realFile = realpathSync(resolved)
  } catch {
    throw new Error('refused: filePath does not exist')
  }
  if (!realFile.startsWith(realDownloadsDir + sep)) {
    throw new Error('refused: filePath resolves (symlink) outside the fleet downloads directory')
  }
  let stat
  try {
    stat = statSync(resolved)
  } catch {
    throw new Error('refused: filePath does not exist')
  }
  if (!stat.isFile()) {
    throw new Error('refused: filePath is not a regular file')
  }
  return resolved
}

/** Stream sha256 of a local file (never reads the file into memory in one piece). */
function sha256File(filePath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk: string | Buffer) => hash.update(chunk))
    stream.on('end', () => resolvePromise(hash.digest('hex')))
    stream.on('error', reject)
  })
}
