import { ipcMain, BrowserWindow, dialog, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import {
  isWindowsPortable,
  checkPortableUpdate,
  downloadAndExtractPortable,
  armPortableUpdate,
  releasePortableUpdate,
  preCopyPortable,
} from '../updater/portable-updater'
import {
  isLinuxPortable,
  checkLinuxPortableUpdate,
  downloadAndExtractLinuxPortable,
  armLinuxPortableUpdate,
  releaseLinuxPortableUpdate,
} from '../updater/linux-portable-updater'
import { configureUpdateFeed, updateApiBase, updateDownloadPageUrl, validateUpdateApiBase, GITHUB_RELEASES_URL, GITHUB_OWNER_REPO, type UpdateFeedOutcome } from '../updater/update-feed'
import { readSignedReleaseFlag } from '../updater/auto-updater'
import { logUpdate } from '../updater/update-log'
import { markUpdateInstallRestart, quitForReplaceScript } from '../desktop/graceful-quit'
import { acquireUpdateJobBusy, releaseUpdateJobBusy } from '../updater/update-job-state'

/**
 * Renderer-driven update flow, distinct from the startup check in `auto-updater.ts`.
 *
 * P0-9 boundary: this module ONLY acts on an explicit renderer request (the user clicked
 * "update now" in the UI). It never auto-downloads on a bare check, and its native install
 * path enforces the SAME signedRelease gate as the startup check in `auto-updater.ts`: an
 * unsigned build never reaches downloadUpdate()/quitAndInstall() here either — the click
 * falls back to the manual download page. The renderer's click is only a request: every
 * download+install path also re-confirms with a NATIVE dialog (confirmNativeInstall) so a
 * compromised renderer cannot drive an install alone.
 *
 * Platform split: on Windows/Linux, a user-consented FY-Proxy update calls downloadUpdate() +
 * quitAndInstall() (the OS may warn about an unsigned binary — expected). The shared public
 * GitHub feed and unsigned macOS builds use manual download because they cannot safely identify
 * and replace the current lite/JRE variant.
 */

export interface UpdateCheckPayload {
  updateAvailable: boolean
  version: string | null
  releaseUrl: string | null
}

export type UpdateInstallResult =
  | { action: 'restarting' }
  | { action: 'manual'; releaseUrl: string }

let progressWired = false

export function registerUpdateIpc(waitForChannel: () => Promise<void> = () => Promise.resolve()): void {
  // Wire progress/state pushes once. autoUpdater is a process-wide singleton, so the listeners
  // are idempotent across multiple registerUpdateIpc() calls (defensive — it's called once).
  if (!progressWired) {
    autoUpdater.on('download-progress', (info) => broadcast('update:progress', info))
    autoUpdater.on('update-downloaded', () => broadcast('update:state', { state: 'downloaded' }))
    autoUpdater.on('error', (err) => broadcast('update:state', { state: 'error', message: String(err) }))
    progressWired = true
  }

  // Push the update-channel proxy URL from the renderer into the main process. The next update
  // check reads `process.env.FENGYU_UPDATE_API_BASE` fresh (see update-feed.ts), so this takes
  // effect immediately without a restart. In-process IPC — works offline. The FULL rule set
  // (not just the scheme) is validated HERE via the shared `validateUpdateApiBase` — the same
  // rules `updateApiBase()` applies at check time — so a compromised renderer cannot smuggle
  // file:/other schemes or credential/query-bearing URLs into the updater. Plain http stays
  // allowed: intranet FY-Proxy feeds over HTTP are an intentionally supported deployment.
  ipcMain.handle('update:set-api-base', async (_event, url: unknown) => {
    await waitForChannel()
    if (url === '') {
      process.env.FENGYU_UPDATE_API_BASE = ''
      console.log('[updater] update api-base cleared (public GitHub feed)')
      return
    }
    if (typeof url !== 'string') {
      throw new Error('update api-base must be a string (or empty string to clear)')
    }
    const parsed = validateUpdateApiBase(url)
    process.env.FENGYU_UPDATE_API_BASE = url
    // Log the origin only — never echo a URL that could carry credentials or a noisy path.
    console.log(`[updater] update api-base set to ${parsed.origin}`)
  })

  // Check only — never downloads. The startup check (auto-updater.ts) keeps its own notify-only
  // behavior; this is the renderer's "is there something new?" probe for the About page.
  ipcMain.handle('update:check', async (): Promise<UpdateCheckPayload> => {
    await waitForChannel()
    // Linux/UOS portable tree: electron-updater has no app-update.yml for a dir-target build
    // and the JRE rule would mark it unsupported — the portable pipeline owns updates instead.
    if (isLinuxPortable()) {
      try {
        const info = await checkLinuxPortableUpdate()
        return {
          updateAvailable: !!info,
          version: info?.version ?? null,
          releaseUrl: info?.releaseUrl ?? releasePageUrl(),
        }
      } catch (err) {
        console.error('[updater] linux portable update:check failed:', err)
        logUpdate(`[check] linux portable update check FAILED: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      }
    }
    // Windows portable zip: electron-updater can't handle it; use the custom portable pipeline.
    if (isWindowsPortable()) {
      try {
        const info = await checkPortableUpdate()
        return {
          updateAvailable: !!info,
          version: info?.version ?? null,
          releaseUrl: info?.releaseUrl ?? releasePageUrl(),
        }
      } catch (err) {
        console.error('[updater] portable update:check failed:', err)
        logUpdate(`[check] portable update check FAILED: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      }
    }
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    try {
      const feed = configureUpdateFeed()
      if (feed.kind === 'github-fallback') {
        // P1-3: the store channel does not serve this platform — check the default GitHub
        // feed instead of erroring, and record why the feed differs from the configured one.
        console.warn(`[updater] ${feed.notice}`)
        logUpdate(`[check] ${feed.notice}`)
      }
      if (feed.kind === 'unsupported') {
        // JRE-bundled build on the store channel: no feed can safely update this package.
        // Surface an actionable error instead of silently reporting nothing (P1-3).
        logUpdate(`[check] update check refused: ${feed.reason}`)
        throw new Error(feed.reason)
      }
      const result = await autoUpdater.checkForUpdates()
      const info = result?.updateInfo
      const currentVersion = typeof autoUpdater.currentVersion === 'string'
        ? autoUpdater.currentVersion
        : autoUpdater.currentVersion.version
      return {
        updateAvailable: !!info && info.version !== currentVersion,
        version: info?.version ?? null,
        releaseUrl: extractReleaseUrl(info),
      }
    } catch (err) {
      console.error('[updater] update:check failed:', err)
      throw err
    }
  })

  // User-consented install. Reaches here only after the renderer's "update now" click.
  // Re-entry guard: a second invoke while one is in flight fails fast — no second check,
  // consent dialog, download, or portable replace bat. The guard is the process-wide busy
  // latch (updater/update-job-state.ts) shared with the fleet bridge ops (browser/shell-ops.ts):
  // two pipelines must never overlap — they would double-arm the replace scripts.
  ipcMain.handle('update:download-install', async (): Promise<UpdateInstallResult> => {
    await waitForChannel()
    if (!acquireUpdateJobBusy('manual')) {
      throw new Error('an update download/install is already in progress (shell busy)')
    }
    try {
      const result = await downloadAndInstall()
      if (result.action !== 'restarting') {
        // Manual-download fallback / declined consent: nothing was armed — release the latch so
        // a retry (or a fleet job) can proceed. A 'restarting' result KEEPS the latch: the app
        // is handing over to the installer/replace script, and a second pipeline would corrupt
        // the armed handover.
        releaseUpdateJobBusy('manual')
      }
      return result
    } catch (err) {
      releaseUpdateJobBusy('manual')
      throw err
    }
  })
}

async function downloadAndInstall(): Promise<UpdateInstallResult> {
  // DELIBERATE EXCEPTION to the P0-9 unsigned-build gate — Linux/UOS portable ONLY. UOS builds
  // are baked `fengyu.signedRelease: false`, and without this exception they could never
  // self-update. The exception is justified by a stricter integrity rule than P0-9's default:
  // linux-portable-updater.ts REFUSES any package without a verifiable SHA-256 digest (store
  // `digest` field or the release's published SHA256SUMS.txt) BEFORE anything is armed or
  // applied, so the bytes are verified end-to-end against the digest CI computed from the
  // exact artifact. Every other unsigned path (electron-updater feeds, Windows portable, macOS)
  // keeps the manual-download-only gate below.
  if (isLinuxPortable()) {
    return installLinuxPortable()
  }

  // P0-9 applies to EVERY native replacement path, including the custom Windows-portable
  // pipeline below. A feed digest or HTTPS transport proves integrity, not publisher identity;
  // an unsigned build must therefore only offer a manual download, before any feed lookup,
  // consent dialog, download, or armed replace script.
  if (!readSignedReleaseFlag()) {
    const releaseUrl = releasePageUrl()
    logUpdate('[install] native install refused: unsigned build (fengyu.signedRelease != true); manual download only')
    await shell.openExternal(releaseUrl)
    return { action: 'manual', releaseUrl }
  }

  // Windows portable zip: download + extract + spawn the replace-and-restart bat.
  if (isWindowsPortable()) {
    try {
      logUpdate('[install] user requested install; resolving latest release')
      const info = await checkPortableUpdate()
      if (!info) {
        logUpdate('[install] no portable update available on the feed; falling back to manual download')
        return { action: 'manual', releaseUrl: releasePageUrl() }
      }
      if (!confirmNativeInstall(info.version, info.releaseName)) {
        logUpdate(`[install] user DECLINED the install dialog for ${info.version}; falling back to manual download`)
        return { action: 'manual', releaseUrl: info.releaseUrl }
      }
      logUpdate(`[install] consent given for ${info.version}; downloading ${info.zipUrl}`)
      broadcast('update:state', { state: 'downloading' })
      const progress = (percent: number) =>
        broadcast('update:progress', { percent, transferred: 0, total: 0, bytesPerSecond: 0 })
      const extractDir = await downloadAndExtractPortable(info, progress)
      // Arm the replace script BEFORE pre-copying: from here on, even a crash or tray-quit
      // mid-copy still completes the update (the script's go-wait self-heals after ~10 min).
      armPortableUpdate(extractDir)
      // Pre-copy while the app is alive — the user sees live progress and the post-quit gap
      // shrinks to the handful of files locked by running processes.
      broadcast('update:state', { state: 'installing' })
      const pre = await preCopyPortable(extractDir, progress)
      logUpdate(
        `[install] pre-copy: ${pre.filesCopied} files (${(pre.bytesCopied / 1048576).toFixed(1)} MiB), ` +
          `${pre.filesSkipped} locked file(s) left to the replace script`,
      )
      releasePortableUpdate()
      // Hand the shell over to the armed bat: markUpdateInstallRestart (the graceful-quit
      // handler force-kills the backend instead of waiting), destroy the windows (a renderer
      // beforeunload would silently veto app.quit() and leave the replace bat waiting on this
      // PID forever), quit, and keep the 10s hard-exit backstop.
      quitForReplaceScript()
      return { action: 'restarting' }
    } catch (err) {
      console.error('[updater] portable download-install failed:', err)
      logUpdate(`[install] portable install FAILED: ${err instanceof Error ? err.message : String(err)}`)
      broadcast('update:state', { state: 'error', message: String(err) })
      return { action: 'manual', releaseUrl: releasePageUrl() }
    }
  }

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false

  // GitHub publishes one shared latest*.yml for lite + JRE and the last build overwrites it.
  // Installing from that ambiguous feed can switch variants. FY-Proxy has separate feeds and
  // is the only electron-updater source that is safe to install automatically at runtime.
  // P1-3: a configured store channel that does not serve this package (macOS / NSIS / JRE
  // build) no longer throws away the whole flow — it behaves exactly like the GitHub default,
  // which is manual-download only, pointing at the GitHub releases page (the store's page
  // only mirrors packages the store actually serves).
  let feed: UpdateFeedOutcome
  try {
    feed = configureUpdateFeed()
  } catch (err) {
    console.error('[updater] invalid intranet update feed:', err)
    await shell.openExternal(GITHUB_RELEASES_URL)
    return { action: 'manual', releaseUrl: GITHUB_RELEASES_URL }
  }
  if (feed.kind !== 'store') {
    if (feed.kind === 'github-fallback') {
      console.warn(`[updater] ${feed.notice}`)
      logUpdate(`[install] ${feed.notice}`)
    }
    if (feed.kind === 'unsupported') {
      console.warn(`[updater] ${feed.reason}`)
      logUpdate(`[install] ${feed.reason}`)
    }
    await shell.openExternal(GITHUB_RELEASES_URL)
    return { action: 'manual', releaseUrl: GITHUB_RELEASES_URL }
  }

  // macOS: an unsigned quitAndInstall leaves the app unable to relaunch (Gatekeeper). Open the
  // releases page for a manual download + drag-in until a signed+notarized build exists.
  // (Unreachable today — the store feed above only serves the Linux deb — but kept as the
  // guard for the day the store adds a macOS feed.)
  if (process.platform === 'darwin') {
    await shell.openExternal(releasePageUrl())
    return { action: 'manual', releaseUrl: releasePageUrl() }
  }

  // Native consent gate — the renderer's click is a request, not authorization. A
  // main-process dialog (mirroring offerAutoInstall in auto-updater.ts) must confirm
  // before anything is downloaded and installed into the app directory.
  const version = await latestFeedVersion()
  if (!confirmNativeInstall(version)) {
    return { action: 'manual', releaseUrl: releasePageUrl() }
  }

  await autoUpdater.downloadUpdate()
  // quitAndInstall fires before-quit AFTER closing windows (per electron-updater docs), so the
  // backend cleanup in main.ts still runs — as a force-kill, not a graceful wait
  // (markUpdateInstallRestart), so the installer is not delayed behind a shutdown.
  markUpdateInstallRestart()
  autoUpdater.quitAndInstall()
  return { action: 'restarting' }
}

/**
 * Linux/UOS portable install: download + extract + arm the detached sh replace script, then
 * quit so it can take over. Mirrors the Windows portable choreography above, except POSIX
 * needs no live pre-copy (no file locks — the swap is a directory rename) and the package
 * digest is mandatory (see the exception note in downloadAndInstall).
 */
async function installLinuxPortable(): Promise<UpdateInstallResult> {
  try {
    logUpdate('[install] user requested install; resolving latest release')
    const info = await checkLinuxPortableUpdate()
    if (!info) {
      logUpdate('[install] no portable update available on the feed; falling back to manual download')
      return { action: 'manual', releaseUrl: releasePageUrl() }
    }
    if (!confirmNativeInstall(info.version, info.releaseName)) {
      logUpdate(`[install] user DECLINED the install dialog for ${info.version}; falling back to manual download`)
      return { action: 'manual', releaseUrl: info.releaseUrl }
    }
    logUpdate(`[install] consent given for ${info.version}; downloading ${info.zipUrl}`)
    broadcast('update:state', { state: 'downloading' })
    const progress = (percent: number) =>
      broadcast('update:progress', { percent, transferred: 0, total: 0, bytesPerSecond: 0 })
    const extractDir = await downloadAndExtractLinuxPortable(info, progress)
    // Arm the replace script BEFORE anything else: from here on, even a crash or tray-quit
    // mid-swap still completes the update (the script's go-wait self-heals after ~10 min).
    armLinuxPortableUpdate(extractDir)
    broadcast('update:state', { state: 'installing' })
    releaseLinuxPortableUpdate()
    // Hand the shell over to the armed sh script: markUpdateInstallRestart (the graceful-quit
    // handler force-kills the backend instead of waiting), destroy the windows (a renderer
    // beforeunload would silently veto app.quit() and leave the replace script waiting on this
    // PID forever), quit, and keep the 10s hard-exit backstop.
    quitForReplaceScript()
    return { action: 'restarting' }
  } catch (err) {
    console.error('[updater] linux portable download-install failed:', err)
    logUpdate(`[install] linux portable install FAILED: ${err instanceof Error ? err.message : String(err)}`)
    broadcast('update:state', { state: 'error', message: String(err) })
    return { action: 'manual', releaseUrl: releasePageUrl() }
  }
}

/**
 * Native confirmation for a download+install (mirrors `offerAutoInstall` in auto-updater.ts,
 * but synchronous — the decision must be made before any destructive step). The message names
 * the feed host the code would come from; `notes` is a short release-name/notes summary shown
 * under the version.
 */
function confirmNativeInstall(version: string | null, notes?: string): boolean {
  const detail = notesSummary(notes)
  const source = installSourceHost()
  const fromSource = source ? ` from ${source}` : ''
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['Install', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Update iFlow',
    message: version
      ? `Download and install iFlow ${version}${fromSource} now?`
      : `Download and install the update${fromSource} now?`,
    ...(detail ? { detail } : {}),
  })
  return choice === 0
}

/**
 * Host of the feed an install would download from: the configured FY-Proxy host, or the GitHub
 * default when no proxy is set. Shown in the consent dialog so the user can see where code
 * would be installed from. Null when the configured override is malformed (that is surfaced
 * separately at check time).
 */
function installSourceHost(): string | null {
  try {
    const base = updateApiBase()
    return base ? new URL(base).host : 'github.com'
  } catch {
    return null
  }
}

/** Resolve the version the current feed would install (null when the feed has no update info). */
async function latestFeedVersion(): Promise<string | null> {
  try {
    const result = await autoUpdater.checkForUpdates()
    const info = result?.updateInfo
    if (!info) return null
    return typeof info.version === 'string' ? info.version : null
  } catch (err) {
    console.error('[updater] pre-consent version check failed:', err)
    return null
  }
}

/** Flatten release notes (string or electron-updater's array form) into a short one-liner. */
function notesSummary(notes: unknown): string {
  let text: string
  if (typeof notes === 'string') {
    text = notes
  } else if (Array.isArray(notes) && typeof (notes[0] as { note?: unknown } | undefined)?.note === 'string') {
    text = (notes[0] as { note: string }).note
  } else {
    return ''
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** Extract a GitHub release tag URL from electron-updater's UpdateInfo when present. */
function extractReleaseUrl(info: { releaseNotes?: unknown } | undefined): string | null {
  if (!info) return null
  const notes = info.releaseNotes
  if (typeof notes === 'string') {
    // Escape regex metacharacters in GITHUB_OWNER_REPO (the historical name FengYu4.0 contained a '.').
    const repoPattern = GITHUB_OWNER_REPO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = notes.match(new RegExp(`https://github\\.com/${repoPattern}/releases/tag/[^\\s")]+`))
    if (match) return match[0]
  }
  return releasePageUrl()
}

function releasePageUrl(): string {
  try {
    return updateDownloadPageUrl()
  } catch (err) {
    console.error('[updater] invalid intranet update download page:', err)
    return GITHUB_RELEASES_URL
  }
}

/** Send a payload to every live renderer window (guards isDestroyed). */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}
