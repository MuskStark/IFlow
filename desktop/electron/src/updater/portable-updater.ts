import { app } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import {
  copyFile as copyFileCb,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, win32 as windowsPath } from 'node:path'
import { runtimeRoot } from '../desktop/runtime-paths'
import { logUpdate, updateLogPath } from './update-log'
import { GITHUB_OWNER_REPO } from './update-feed'
import {
  compareVersions,
  downloadFileTo,
  findStagingRoot as findStagingRootShared,
  parseSha256Digest,
  pickLatestRelease,
  releaseFeedUrl,
  stripLeadingV,
  type PortableUpdateInfo,
} from './portable-shared'

export { compareVersions, type PortableUpdateInfo }

const copyFile = (src: string, dest: string): Promise<void> =>
  new Promise((resolve, reject) => copyFileCb(src, dest, (err) => (err ? reject(err) : resolve())))

const PORTABLE_MARKER = 'fengyu-portable-zip'

/**
 * Windows portable-zip self-update.
 *
 * electron-updater cannot update a portable/zip build — its NsisUpdater is hardcoded to run a
 * `-setup.exe` installer with `elevate.exe` + `app-update.yml`, none of which exist in a
 * portable zip. This module implements the full pipeline ourselves: check the latest GitHub
 * release (or FY-Proxy mirror), download the new portable zip, extract it (via the system
 * `tar`, available on Windows 10 1803+), then spawn a detached `.bat` that waits for this app
 * to exit, robocopies the new tree over the old one, and relaunches `iFlow.exe`.
 *
 * Download/verification/feed-probe/version-compare helpers live in portable-shared.ts (they
 * are reused verbatim by the Linux/UOS portable updater).
 *
 * Every step appends to `<cwd>/.fengyu/logs/update.log` (see updater/update-log.ts); the
 * replace script and the download staging dir live under the app's own runtime tree, never
 * %TEMP% — intranet machines commonly block executing scripts from temp directories.
 */

/**
 * True when running inside a Windows portable zip (not an NSIS install).
 *
 * New packages carry an explicit marker written by scripts/after-pack.cjs. The uninstaller check
 * keeps already-published ZIPs working: electron-builder writes app-update.yml into the shared
 * appOutDir whenever NSIS and ZIP are built together, so absence of app-update.yml was never a
 * reliable discriminator. A real installed NSIS app has `Uninstall <exe-name>.exe` beside the app;
 * an extracted ZIP does not.
 */
export function isWindowsPortable(): boolean {
  if (process.platform !== 'win32') return false
  if (!app.isPackaged) return false
  if (existsSync(join(process.resourcesPath, PORTABLE_MARKER))) return true

  const exePath = app.getPath('exe')
  const exeName = windowsPath.basename(exePath, windowsPath.extname(exePath))
  const uninstaller = windowsPath.join(windowsPath.dirname(exePath), `Uninstall ${exeName}.exe`)
  return !existsSync(uninstaller)
}

/** The directory containing `iFlow.exe` (the portable app root). */
export function resolveAppRoot(): string {
  // windowsPath (not the platform default) so the bat pipeline is testable off-Windows.
  return windowsPath.dirname(app.getPath('exe'))
}

/** The current app version, e.g. `4.0.0-beta.1`. */
export function currentVersion(): string {
  return app.getVersion()
}

/** Query the latest release and return the portable zip asset if it is newer than current. */
export async function checkPortableUpdate(
  repo = GITHUB_OWNER_REPO,
  fetchImpl: typeof fetch = fetch,
): Promise<PortableUpdateInfo | null> {
  const feedUrl = releaseFeedUrl('windows-portable', repo)
  logUpdate(`[check] probing latest release: current ${currentVersion()}, feed ${feedUrl}`)
  const resp = await fetchImpl(feedUrl, {
    headers: { 'User-Agent': 'FengYu-Updater', Accept: 'application/vnd.github+json' },
  })
  if (!resp.ok) throw new Error(`Release check returned HTTP ${resp.status}`)
  const release = pickLatestRelease(await resp.json())
  if (!release) {
    logUpdate('[check] feed returned no release — no update')
    return null
  }
  const latest = stripLeadingV(release.tag_name)
  const expectedName = `iFlow-${latest}-win32-x64-portable.zip`
  const asset = (release.assets ?? []).find((a) => a.name === expectedName)
  if (!asset) {
    logUpdate(`[check] release ${release.tag_name} has no ${expectedName} asset — no update`)
    return null
  }
  if (compareVersions(latest, currentVersion()) <= 0) {
    logUpdate(`[check] latest ${latest} is not newer than current ${currentVersion()} — up to date`)
    return null
  }
  const sha256 = parseSha256Digest(asset.digest)
  if (process.env.FENGYU_UPDATE_API_BASE && !sha256) {
    throw new Error('Store portable update metadata is missing a valid SHA-256 digest')
  }
  // Integrity gate for any remaining plain-HTTP source: bytes fetched over http:// are
  // tamperable in transit, so download+install is refused unless the feed publishes a digest
  // to verify against (downloadFile checks it). HTTPS keeps the digest-optional status quo —
  // the GitHub API path does not publish asset digests at all.
  if (!sha256 && !/^https:\/\//i.test(asset.browser_download_url)) {
    throw new Error(
      `Refusing portable update served over plain HTTP without a SHA-256 digest: ${asset.browser_download_url}`,
    )
  }
  logUpdate(`[check] update available: ${currentVersion()} -> ${latest} (${expectedName})`)
  return {
    version: latest,
    zipUrl: asset.browser_download_url,
    sha256,
    releaseUrl: release.html_url,
    releaseName: release.name ?? latest,
  }
}

/**
 * Download the portable zip and extract it into a staging dir. `onProgress(percent)` fires
 * during download (0–100). Returns the extracted directory (which contains `iFlow.exe`).
 *
 * The staging dir lives under the app's runtime tree (`.fengyu/update-staging-*`), NOT %TEMP%:
 * the replace script robocopies from it after the shell exits, and temp-cleaning policies or
 * script-execution blocks on intranet machines would break the copy mid-flight.
 */
export async function downloadAndExtractPortable(
  info: PortableUpdateInfo,
  onProgress: (percent: number) => void = () => {},
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const staging = mkdtempSync(windowsPath.join(runtimeRoot(), 'update-staging-'))
  const zipPath = join(staging, 'portable.zip')
  const extractDir = join(staging, 'extracted')
  logUpdate(`[extract] staging dir ${staging}`)

  try {
    await downloadFileTo(info.zipUrl, zipPath, info.sha256, onProgress, fetchImpl)
    return extractZipTree(zipPath, extractDir)
  } finally {
    // The zip file itself is no longer needed; keep the extracted dir for applyPortableUpdate.
    try { rmSync(zipPath, { force: true }) } catch { /* ignore */ }
  }
}

/**
 * Shared extraction + sanity-check tail of BOTH staging entry points
 * (downloadAndExtractPortable for the manual flow, extractLocalPortableZip for the fleet
 * flow): extract `zipPath` into `extractDir` via the system tar and return the directory that
 * actually holds `iFlow.exe` (the archive may be flat or one folder nested).
 */
function extractZipTree(zipPath: string, extractDir: string): string {
  mkdirSync(extractDir, { recursive: true })
  logUpdate(`[extract] extracting zip via tar into ${extractDir}`)
  // Windows 10 1803+ ships bsdtar as tar.exe; it handles .zip archives natively.
  const result = spawnSync('tar', ['-xf', zipPath, '-C', extractDir], { windowsHide: true })
  if (result.status !== 0) {
    logUpdate(`[extract] FAILED: tar exit ${result.status}: ${String(result.stderr || result.stdout).slice(0, 500)}`)
    throw new Error(
      `tar extraction failed (status ${result.status}): ${String(result.stderr || result.stdout)}`,
    )
  }
  // The zip may extract into a top-level folder (iFlow-<version>-win-x64-portable/) or flat.
  const exeFlat = join(extractDir, 'iFlow.exe')
  if (existsSync(exeFlat)) {
    logUpdate(`[extract] staged new tree (flat layout) at ${extractDir}`)
    return extractDir
  }
  const nested = findNestedExe(extractDir)
  if (nested) {
    logUpdate(`[extract] staged new tree (nested layout) at ${dirname(nested)}`)
    return dirname(nested)
  }
  logUpdate(`[extract] FAILED: no iFlow.exe in the extracted archive`)
  throw new Error('Extracted archive does not contain iFlow.exe')
}

/**
 * Stage a portable update from a LOCAL, already-downloaded and already-verified zip (the fleet
 * channel hands one over after its own sha256/signature checks — see fleet-protocol.md §5.5 and
 * browser/shell-ops.ts). Extracts it into `<staging>/extracted` and returns the tree directory
 * that holds `iFlow.exe`, feeding the SAME replace pipeline the manual flow uses
 * (armPortableUpdate → preCopyPortable → releasePortableUpdate → quitForReplaceScript).
 *
 * When the zip already lives inside an `update-staging-*` directory that dir is reused as the
 * staging root (the manual flow's layout); otherwise a fresh one is created. The zip itself is
 * deliberately NOT deleted here: the fleet archive belongs to the backend's
 * `fleet/downloads/` directory and its cleanup policy, not to the replace script — only the
 * staging tree is swept after the swap.
 */
export function extractLocalPortableZip(zipPath: string): string {
  const stagingRoot = findStagingRootShared(zipPath, windowsPath)
    ?? mkdtempSync(windowsPath.join(runtimeRoot(), 'update-staging-'))
  logUpdate(`[extract] staging dir ${stagingRoot} (local archive ${zipPath})`)
  return extractZipTree(zipPath, join(stagingRoot, 'extracted'))
}

export interface PreCopyResult {
  filesCopied: number
  filesSkipped: number
  bytesCopied: number
}

/**
 * Pre-copy the staged new tree into the app root WHILE THE APP IS STILL RUNNING, reporting
 * byte-accurate progress. Files locked by live processes (the exe, app.asar, the backend JAR)
 * fail and are counted as skipped — the replace script copies them after the shell exits, so
 * the post-quit window shrinks from a full multi-GiB copy to a few seconds. Skipped bytes
 * still count toward progress so the percent reaches 100.
 */
export async function preCopyPortable(
  extractDir: string,
  onProgress: (percent: number) => void = () => {},
): Promise<PreCopyResult> {
  const appRoot = resolveAppRoot()
  const files: { src: string; dest: string; size: number }[] = []
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}\\${entry.name}` : entry.name
      const src = join(dir, entry.name)
      if (entry.isDirectory()) walk(src, childRel)
      else files.push({ src, dest: windowsPath.join(appRoot, childRel), size: statSync(src).size })
    }
  }
  walk(extractDir, '')
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0) || 1
  const startedAt = Date.now()
  let bytesCopied = 0
  let bytesHandled = 0
  let filesCopied = 0
  let filesSkipped = 0
  let lastPercent = -1
  logUpdate(`[precopy] copying staged tree into ${appRoot} (${files.length} files, ${(totalBytes / 1048576).toFixed(1)} MiB)`)
  for (const file of files) {
    try {
      mkdirSync(windowsPath.dirname(file.dest), { recursive: true })
      await copyFile(file.src, file.dest)
      bytesCopied += file.size
      filesCopied++
    } catch {
      // Locked by a live process (expected for the exe/asar/JAR) — the replace script
      // finishes it after the shell exits.
      filesSkipped++
    }
    bytesHandled += file.size
    const percent = Math.min(100, Math.round((bytesHandled / totalBytes) * 100))
    if (percent !== lastPercent) {
      lastPercent = percent
      onProgress(percent)
    }
  }
  logUpdate(
    `[precopy] done in ${Date.now() - startedAt} ms: ${filesCopied} files (${(bytesCopied / 1048576).toFixed(1)} MiB) copied, ` +
      `${filesSkipped} locked file(s) left for the replace script`,
  )
  return { filesCopied, filesSkipped, bytesCopied }
}

/**
 * Write the replace script into the APP ROOT and spawn it detached, ARMED but waiting: it
 * first blocks on a go-file (releasePortableUpdate), only then waits for this app's PID to
 * exit, sweeps any process still running from the app root (leaked plugin workers lock the
 * bundled JRE image files), robocopies whatever is still different over the old directory —
 * retrying once when destination files were still locked. When the retry ALSO fails (robocopy
 * exit >= 8: persistent lock, disk full, permissions) the script enters an explicit FAILED
 * state: staging, logs, and the script itself are kept for manual recovery, and NOTHING is
 * relaunched — booting a mixed old/new tree as if the update had won must never happen. On a
 * successful copy it relaunches `iFlow.exe` and cleans up.
 * Arming BEFORE the pre-copy guarantees the update still completes if the shell
 * dies mid-pre-copy (crash, tray quit): the script's go-wait times out after ~10 minutes and
 * finishes the copy on its own.
 *
 * The script lives at `<appRoot>/fengyu-portable-update.bat` (NOT %TEMP%): intranet/EDR
 * policies commonly block executing scripts from temp directories — the silent killer where
 * the replace never even starts. A fixed name lets the next attempt overwrite a stale script.
 * Every step of the script appends to `.fengyu/logs/update.log` — the SAME file the
 * main-process stages wrote to, so one file reconstructs the entire update.
 *
 * The script is launched THROUGH `wscript.exe` + a generated .vbs that runs it with a HIDDEN
 * window — never `cmd` directly, even with windowsHide. Field evidence (2026-08-18): Electron
 * spawns that ignore windowsHide leave a VISIBLE console; the moment anyone clicks it,
 * QuickEdit selection suspends its conhost, and every console-subsystem child of the script
 * (tasklist, find) then blocks forever in console init — the script froze on poll 1 with a
 * zombie old shell still holding the app dir. wscript is GUI-subsystem (no console to click),
 * and the .vbs `Run ..., 0` keeps cmd's own window invisible. Falls back to a direct cmd
 * spawn only if wscript cannot be spawned at all.
 *
 * The wait loop is hardened against the two field failures of a bare `tasklist | find <pid>`
 * loop (seen as an install stuck on a "find <pid>" console):
 *   - PID reuse — after the old process exits, Windows can hand its PID to an unrelated
 *     process; the loop would then pin on a stranger that never exits. Matching the image
 *     name too (`/FI "IMAGENAME eq ..."`) makes the loop end when OUR process is gone.
 *   - A stuck old process (field-confirmed zombie main at ~5 MB surviving the quit) — after
 *     ~15 polls the script force-kills the old PID tree (`taskkill /F /T`) so file locks
 *     release and the update proceeds.
 * tasklist/find/taskkill are invoked by absolute path: a PATH-shadowing `find.exe` (Git for
 * Windows, GnuWin) sits ahead of System32 and breaks the match. Delays use `ping`, not
 * `timeout`, which errors immediately without a console input handle and would busy-spin the
 * loop.
 */
export function armPortableUpdate(extractDir: string): void {
  const appRoot = resolveAppRoot()
  const exeName = windowsPath.basename(app.getPath('exe'))
  const pid = process.pid
  const scriptPath = windowsPath.join(appRoot, 'fengyu-portable-update.bat')
  const logPath = updateLogPath()
  const stagingRoot = findStagingRootShared(extractDir, windowsPath)

  const bat = [
    '@echo off',
    `REM Auto-generated iFlow portable self-update. Old PID ${pid}, generated ${new Date().toISOString()}.`,
    'chcp 65001 >nul',
    `set "LOG=${logPath}"`,
    'set /a gtries=0',
    `echo [%DATE% %TIME%] [replace] armed; waiting for the go signal (pre-copy running in the app) >> "%LOG%"`,
    ':waitgo',
    'if exist "%~dp0fengyu-portable-update.go" goto goready',
    'set /a gtries+=1',
    'if %gtries% geq 600 (',
    `  echo [%DATE% %TIME%] [replace] go signal never arrived (~10 min; app died mid-pre-copy?), proceeding anyway >> "%LOG%"`,
    '  goto goready',
    ')',
    'ping -n 2 127.0.0.1 >nul',
    'goto waitgo',
    ':goready',
    'del "%~dp0fengyu-portable-update.go" 2>nul',
    `echo [%DATE% %TIME%] [replace] go signal received; waiting for old PID ${pid} (${exeName}) to exit >> "%LOG%"`,
    'set /a tries=0',
    ':waitold',
    `%SystemRoot%\\System32\\tasklist.exe /FI "PID eq ${pid}" /FI "IMAGENAME eq ${exeName}" 2>nul | %SystemRoot%\\System32\\find.exe "${pid}" >nul`,
    'if errorlevel 1 goto waitdone',
    'set /a tries+=1',
    'if %tries% equ 1 echo [%DATE% %TIME%] [replace] old process still present (poll 1) >> "%LOG%"',
    'if %tries% geq 15 (',
    `  echo [%DATE% %TIME%] [replace] PID ${pid} still alive after ~15 polls, force-killing process tree >> "%LOG%"`,
    `  %SystemRoot%\\System32\\taskkill.exe /F /T /PID ${pid} >> "%LOG%" 2>&1`,
    '  goto waitdone',
    ')',
    'ping -n 2 127.0.0.1 >nul',
    'goto waitold',
    ':waitdone',
    'echo [%DATE% %TIME%] [replace] old process gone after %tries% polls, holding 2s for file handles >> "%LOG%"',
    'ping -n 3 127.0.0.1 >nul',
    // Field failure (intranet portable update with a plugin previously opened): plugin worker
    // java.exe processes that outlived the backend JVM (killed mid-spawn, unsandboxed mode, or
    // worker-spawned children without a parent-death watchdog) keep the bundled resources\jre
    // image files locked, and robocopy then burns its retries and gives up — the update never
    // completes its file replacement. Sweep EVERY process whose executable image lives under the
    // app root (never a system-wide taskkill /IM java.exe, which would hit unrelated JVMs) and
    // give the OS a moment to release the terminated handles before copying.
    `echo [%DATE% %TIME%] [replace] sweeping leftover processes still running from "${appRoot}" >> "%LOG%"`,
    `%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Get-Process | Where-Object { $_.Path -like '${windowsPath.join(appRoot, '*')}' } | Stop-Process -Force" >> "%LOG%" 2>&1`,
    'ping -n 3 127.0.0.1 >nul',
    `echo [%DATE% %TIME%] [replace] robocopy "${extractDir}" into "${appRoot}" (final pass: mostly pre-copied files) >> "%LOG%"`,
    // /R:5 /W:2 bounds robocopy's DEFAULT of a million retries x 30s — a still-locked file
    // must fail within seconds (and be logged) instead of hanging the script for days.
    `robocopy "${extractDir}" "${appRoot}" /E /R:5 /W:2 /NFL /NDL /NJH /NJS /NP >> "%LOG%" 2>&1`,
    'set "RC=%ERRORLEVEL%"',
    // One bounded retry: a handle that was still tearing down when the first pass hit it is the
    // usual cause of a single locked file; 5s later the copy almost always succeeds. Without the
    // retry the script relaunches a HALF-UPDATED app (mixed old/new files) as if it had won.
    'if %RC% LSS 8 goto copydone',
    'echo [%DATE% %TIME%] [replace] robocopy exit %RC% -- destination files still locked, retrying once after 5s >> "%LOG%"',
    'ping -n 6 127.0.0.1 >nul',
    `robocopy "${extractDir}" "${appRoot}" /E /R:5 /W:2 /NFL /NDL /NJH /NJS /NP >> "%LOG%" 2>&1`,
    'set "RC=%ERRORLEVEL%"',
    // P1: the retry can fail too (persistent lock, disk full, permissions). Relaunching or
    // cleaning up then would destroy the staged new version AND boot a mixed old/new tree as
    // if the update had won. Enter an explicit failed state instead: keep staging, logs, and
    // the script itself for manual recovery; do NOT delete anything, do NOT start iFlow.exe.
    'if %RC% LSS 8 goto copydone',
    'echo [%DATE% %TIME%] [replace] FAILED: robocopy still exit %RC% after the retry - the update did NOT complete. Keeping staging, logs and the app tree for manual recovery; not relaunching. >> "%LOG%"',
    'exit /b 1',
    ':copydone',
    'echo [%DATE% %TIME%] [replace] robocopy finished, exit code %RC% (0-7 are success levels) >> "%LOG%"',
    ...(stagingRoot ? [`echo [%DATE% %TIME%] [replace] removing staging ${stagingRoot} >> "%LOG%"`, `rd /s /q "${stagingRoot}" >> "%LOG%" 2>&1`] : []),
    `echo [%DATE% %TIME%] [replace] relaunching ${exeName} >> "%LOG%"`,
    `start "" "${windowsPath.join(appRoot, 'iFlow.exe')}"`,
    'echo [%DATE% %TIME%] [replace] update complete, removing script and launcher >> "%LOG%"',
    'del "%~dp0fengyu-portable-update.vbs" 2>nul',
    'del "%~f0"',
  ].join('\r\n')
  writeFileSync(scriptPath, bat, 'utf8')

  // UTF-16 LE + BOM: wscript reads ANSI unless the file carries a BOM — a non-ASCII app path
  // (Chinese directory names are common on field machines) would mojibake in ANSI.
  const vbsPath = windowsPath.join(appRoot, 'fengyu-portable-update.vbs')
  const vbs =
    `' Auto-generated iFlow portable self-update launcher: runs the replace bat with a HIDDEN\r\n` +
    `' window so its console can never be clicked/suspended (QuickEdit freeze).\r\n` +
    `CreateObject("WScript.Shell").Run "cmd.exe /c ""${scriptPath}""", 0, False\r\n`
  writeFileSync(vbsPath, `\ufeff${vbs}`, 'utf16le')

  logUpdate(
    `[apply] replace script written to ${scriptPath} (launched via ${vbsPath}, hidden); armed and waiting for the go ` +
      `signal. On go it waits on PID ${pid} (${exeName}), robocopies from ${extractDir} into ${appRoot}, then relaunches.`,
  )

  const wscript = windowsPath.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe')
  const spawnOpts = { detached: true, windowsHide: true, shell: false, stdio: 'ignore' } as const
  const spawnDirect = () => {
    const fallback = spawn('cmd', ['/c', scriptPath], spawnOpts)
    fallback.unref()
    logUpdate(`[apply] wscript launcher failed — replace script spawned directly (cmd /c); console may be visible`)
  }
  let child
  try {
    child = spawn(wscript, ['//B', '//Nologo', vbsPath], spawnOpts)
  } catch {
    spawnDirect()
    return
  }
  child.once('error', () => {
    // Async spawn failure (wscript missing): fall back to a direct cmd spawn.
    spawnDirect()
  })
  child.unref()
  logUpdate(`[apply] replace script launched via wscript (hidden, detached), waiting for the go signal`)
}

/**
 * Release the armed replace script (writes the go-file). Call right before quitting — after
 * this, the script will kill the old PID tree if the shell has not exited within ~15 polls.
 */
export function releasePortableUpdate(): void {
  const goPath = windowsPath.join(resolveAppRoot(), 'fengyu-portable-update.go')
  writeFileSync(goPath, `${new Date().toISOString()}\n`, 'utf8')
  logUpdate('[apply] go signal written — replace script may now take over once this process exits')
}

/** Find an `iFlow.exe` one level deep inside the extract dir (nested-zip case). */
function findNestedExe(dir: string): string | null {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  for (const entry of entries) {
    const candidate = join(dir, entry, 'iFlow.exe')
    if (existsSync(candidate)) return candidate
  }
  return null
}
