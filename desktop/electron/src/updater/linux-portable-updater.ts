import { app } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { isDebPackage, GITHUB_OWNER_REPO } from './update-feed'
import { runtimeRoot } from '../desktop/runtime-paths'
import { logUpdate, updateLogPath } from './update-log'
import {
  compareVersions,
  downloadFileTo,
  fetchText,
  findStagingRoot,
  parseSha256Digest,
  parseSha256Sums,
  pickLatestRelease,
  releaseFeedUrl,
  stripLeadingV,
  type GitHubRelease,
  type PortableUpdateInfo,
} from './portable-shared'

/**
 * Linux/UOS portable-zip self-update — the POSIX sibling of portable-updater.ts.
 *
 * The UOS portable build is a plain unpacked Electron tree (the deb's installed shape minus
 * system integration) that the user installs into their HOME via scripts/install.sh — no
 * /opt, no root, no electron-updater machinery (a `dir` target produces no app-update.yml,
 * so NsisUpdater-style feeds have nothing to drive). Updates therefore use the same pipeline
 * the Windows portable zip uses: probe the release feed, download the new portable zip,
 * extract into a staging dir under the runtime root, then hand over to a detached POSIX `sh`
 * replace script that waits for this process to exit, sweeps processes still running from the
 * app dir (the backend JVM + plugin worker JVMs from resources/jre), swaps the directories
 * with one rollback copy, and relaunches detached with the inherited session environment.
 *
 * Policy difference to the Windows path (deliberate): the package SHA-256 is MANDATORY. The
 * store compat feed publishes `digest: sha256:<hex>`; the GitHub fallback derives the digest
 * from the release's published SHA256SUMS.txt. If neither yields a digest the update is
 * refused — this is the sole justification for letting the unsigned UOS build self-update at
 * all (see ipc/update.ts), so there is no HTTPS digest-optional relaxation here.
 *
 * Version downgrade protection: a feed version <= the running one is never applied unless
 * FENGYU_ALLOW_VERSION_DOWNGRADE=1 is explicitly set (rollback on request, nothing else).
 */

const LINUX_PORTABLE_MARKER = 'fengyu-linux-portable'
const GO_FILE = 'fengyu-portable-update.go'
const SCRIPT_FILE = 'fengyu-portable-update.sh'

/**
 * Escape a path for embedding inside a POSIX sh single-quoted string: every `'` becomes
 * `'\''` (close the quote, an escaped quote, reopen). A raw `'` in an app/extract/log path
 * would otherwise terminate the string and inject the rest of the path as shell code.
 */
export function shSingleQuoted(value: string): string {
  return `'${value.split("'").join(`'\\''`)}'`
}

/**
 * `iFlow-UOS-<version>-linux-<arch>-portable.zip` — the CI artifact this updater consumes.
 * The arch segment follows the RUNNING process (`process.arch`: x64/arm64), matching the
 * per-arch artifacts package-uos-portable.sh assembles on the native runner.
 */
export function linuxPortableAssetName(version: string): string {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  return `iFlow-UOS-${version}-linux-${arch}-portable.zip`
}

/**
 * True only for the user-directory portable tree: Linux + packaged + the after-pack marker
 * present, NOT an AppImage (APPIMAGE env is set by the runtime) and NOT a deb install
 * (electron-builder's `package-type` marker selects DebUpdater there).
 */
export function isLinuxPortable(resourcesPath = process.resourcesPath): boolean {
  if (process.platform !== 'linux') return false
  if (!app.isPackaged) return false
  if (process.env.APPIMAGE) return false
  if (isDebPackage(resourcesPath)) return false
  return existsSync(join(resourcesPath, LINUX_PORTABLE_MARKER))
}

/** The directory containing `fengyu-desktop` (the portable app root, e.g. $HOME/iFlow). */
export function resolveLinuxAppRoot(): string {
  // posix path module (not the platform default) so the sh pipeline is testable off-Linux.
  return posix.dirname(app.getPath('exe'))
}

/** The current app version, e.g. `4.0.7`. */
export function currentVersion(): string {
  return app.getVersion()
}

/**
 * Manifest assets the GitHub fallback may derive the package digest from, in probe order:
 * `SHA256SUMS.txt` (uos-x64-build.yml) and `checksums.txt` (the fengyu-release.yml digest
 * list, republished as SHA256SUMS.txt too — both names carry the same `<hex>  <name>` lines).
 */
const DIGEST_MANIFEST_NAMES = ['SHA256SUMS.txt', 'checksums.txt']

/**
 * Resolve the package digest for the asset. Store assets carry `digest: sha256:<hex>`;
 * GitHub publishes no per-asset digests, so the release's digest manifest asset
 * (SHA256SUMS.txt or checksums.txt) or the per-asset `<name>.sha256` sidecar published next
 * to the zip is the digest source there. Returns null when no source can provide a
 * verifiable digest (the caller refuses the update — the digest is mandatory).
 */
async function resolveAssetDigest(
  release: GitHubRelease,
  assetName: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const assets = release.assets ?? []
  const asset = assets.find((a) => a.name === assetName)
  const inline = asset ? parseSha256Digest(asset.digest) : null
  if (inline) return inline
  for (const manifestName of DIGEST_MANIFEST_NAMES) {
    const sums = assets.find((a) => a.name === manifestName)
    if (!sums) continue
    const manifest = await fetchText(sums.browser_download_url, fetchImpl)
    const digest = parseSha256Sums(manifest, assetName)
    if (digest) return digest
  }
  const sidecar = assets.find((a) => a.name === `${assetName}.sha256`)
  if (!sidecar) return null
  const manifest = await fetchText(sidecar.browser_download_url, fetchImpl)
  return parseSha256Sums(manifest, assetName)
}

/** Query the latest release and return the portable zip asset if it is newer than current. */
export async function checkLinuxPortableUpdate(
  repo = GITHUB_OWNER_REPO,
  fetchImpl: typeof fetch = fetch,
): Promise<PortableUpdateInfo | null> {
  const feedUrl = releaseFeedUrl('uos-portable', repo)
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
  const expectedName = linuxPortableAssetName(latest)
  const asset = (release.assets ?? []).find((a) => a.name === expectedName)
  if (!asset) {
    logUpdate(`[check] release ${release.tag_name} has no ${expectedName} asset — no update`)
    return null
  }
  const comparison = compareVersions(latest, currentVersion())
  if (comparison <= 0 && process.env.FENGYU_ALLOW_VERSION_DOWNGRADE !== '1') {
    logUpdate(`[check] latest ${latest} is not newer than current ${currentVersion()} — up to date`)
    return null
  }
  if (comparison <= 0) {
    logUpdate(
      `[check] FENGYU_ALLOW_VERSION_DOWNGRADE=1: applying ${latest} over current ${currentVersion()} on explicit request`,
    )
  }
  const sha256 = await resolveAssetDigest(release, expectedName, fetchImpl)
  if (!sha256) {
    // Mandatory-digest policy: without a verifiable digest there is no integrity anchor, so
    // the update is refused regardless of transport (this gate is what makes the unsigned
    // build's self-update path acceptable at all).
    logUpdate(`[check] FAILED: no verifiable SHA-256 digest for ${expectedName} — refusing the update`)
    throw new Error(
      `Refusing portable update without a verifiable SHA-256 digest (feed digest or published SHA256SUMS.txt): ${expectedName}`,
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
 * during download (0–100). Returns the extracted directory (which contains `fengyu-desktop`).
 *
 * The staging dir lives under the app's runtime tree (`~/.fengyu/update-staging-*`): the
 * replace script swaps from it after the shell exits, and /tmp-cleaning policies would break
 * the swap mid-flight.
 */
export async function downloadAndExtractLinuxPortable(
  info: PortableUpdateInfo,
  onProgress: (percent: number) => void = () => {},
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const staging = mkdtempSync(posix.join(runtimeRoot(), 'update-staging-'))
  const zipPath = posix.join(staging, 'portable.zip')
  const extractDir = posix.join(staging, 'extracted')
  logUpdate(`[extract] staging dir ${staging}`)

  try {
    // info.sha256 is non-null by policy (mandatory digest); downloadFileTo verifies it.
    await downloadFileTo(info.zipUrl, zipPath, info.sha256, onProgress, fetchImpl)
    return extractZipTree(zipPath, extractDir)
  } finally {
    // The zip file itself is no longer needed; keep the extracted dir for the replace script.
    try { rmSync(zipPath, { force: true }) } catch { /* ignore */ }
  }
}

/**
 * Shared extraction + sanity-check tail of BOTH staging entry points
 * (downloadAndExtractLinuxPortable for the manual flow, extractLocalLinuxPortableZip for the
 * fleet flow): extract `zipPath` into `extractDir` via Info-ZIP unzip and return the directory
 * that actually holds `fengyu-desktop` (our CI zip is flat; one nesting level is tolerated).
 */
function extractZipTree(zipPath: string, extractDir: string): string {
  mkdirSync(extractDir, { recursive: true })
  logUpdate(`[extract] extracting zip via unzip into ${extractDir}`)
  // Info-ZIP unzip is present on every Debian-based UOS image; -o overwrites a leftover
  // staging tree, -q keeps the log readable.
  const result = spawnSync('unzip', ['-q', '-o', zipPath, '-d', extractDir])
  if (result.status !== 0) {
    logUpdate(`[extract] FAILED: unzip exit ${result.status}: ${String(result.stderr || result.stdout).slice(0, 500)}`)
    throw new Error(
      `unzip extraction failed (status ${result.status}): ${String(result.stderr || result.stdout)}`,
    )
  }
  const exeFlat = posix.join(extractDir, 'fengyu-desktop')
  if (existsSync(exeFlat)) {
    logUpdate(`[extract] staged new tree (flat layout) at ${extractDir}`)
    return extractDir
  }
  const nested = findNestedExe(extractDir)
  if (nested) {
    logUpdate(`[extract] staged new tree (nested layout) at ${dirname(nested)}`)
    return dirname(nested)
  }
  logUpdate(`[extract] FAILED: no fengyu-desktop in the extracted archive`)
  throw new Error('Extracted archive does not contain fengyu-desktop')
}

/**
 * Stage a portable update from a LOCAL, already-downloaded and already-verified zip (the fleet
 * channel hands one over after its own sha256/signature checks — see fleet-protocol.md §5.5 and
 * browser/shell-ops.ts). Extracts it into `<staging>/extracted` and returns the tree directory
 * that holds `fengyu-desktop`, feeding the SAME replace pipeline the manual flow uses
 * (armLinuxPortableUpdate → releaseLinuxPortableUpdate → quitForReplaceScript).
 *
 * When the zip already lives inside an `update-staging-*` directory that dir is reused as the
 * staging root; otherwise a fresh one is created. The zip itself is deliberately NOT deleted
 * here: the fleet archive belongs to the backend's `fleet/downloads/` directory and its cleanup
 * policy, not to the replace script — only the staging tree is swept after the swap.
 */
export function extractLocalLinuxPortableZip(zipPath: string): string {
  const stagingRoot = findStagingRoot(zipPath, posix)
    ?? mkdtempSync(posix.join(runtimeRoot(), 'update-staging-'))
  logUpdate(`[extract] staging dir ${stagingRoot} (local archive ${zipPath})`)
  return extractZipTree(zipPath, posix.join(stagingRoot, 'extracted'))
}

/**
 * Write the POSIX replace script beside the executable and spawn it detached, ARMED but
 * waiting on the go-file (releaseLinuxPortableUpdate). On go it:
 *   (a) waits for this shell PID to exit (bounded ~60s, then SIGTERM → SIGKILL),
 *   (b) sweeps every process whose /proc/<pid>/exe lives under the app dir — SIGTERM then
 *       SIGKILL, strictly scoped to the app tree (the backend JVM + plugin worker JVMs run
 *       from resources/jre; never a system-wide `killall java`),
 *   (c) swaps directories exactly like install.sh: old tree aside to ONE
 *       `<app>.previous-<timestamp>` rollback copy, new tree in place, restore on failure,
 *   (d) relaunches `<appRoot>/fengyu-desktop --no-sandbox` detached — the session environment
 *       (DISPLAY/WAYLAND_DISPLAY/DBUS_SESSION_BUS_ADDRESS/XDG_RUNTIME_DIR) is inherited from
 *       the app because the main process spawns this script with its own env — then polls
 *       /proc for the new executable for up to ~20 s before declaring the launch failed,
 *   (e) on any failure restores the previous tree and relaunches it,
 * logging every step to `<runtimeRoot>/logs/update.log` — the same file the main-process
 * stages wrote, so one file reconstructs the whole update.
 *
 * The script lives at `<appRoot>/fengyu-portable-update.sh` (a fixed name lets the next
 * attempt overwrite a stale one). POSIX sh only (dash-compatible): no bashisms, no GNU-only
 * flags — `head -n N` with an explicit positive count instead of `head -n -1`.
 */
export function armLinuxPortableUpdate(extractDir: string): void {
  const appRoot = resolveLinuxAppRoot()
  const pid = process.pid
  const scriptPath = posix.join(appRoot, SCRIPT_FILE)
  const goPath = posix.join(appRoot, GO_FILE)
  const logPath = updateLogPath()
  const stagingRoot = findStagingRoot(extractDir, posix)

  const sh = [
    '#!/bin/sh',
    `# Auto-generated iFlow portable self-update replace script. Old PID ${pid}, generated ${new Date().toISOString()}.`,
    '# Overwritten by the next update; every step appends to the update log. Do not edit.',
    // Every interpolated path goes through shSingleQuoted — a `'` in any of them must not
    // break out of the single-quoted assignment (a path like /home/u/o'brien would otherwise
    // terminate the string and inject the remainder as shell code).
    `LOG=${shSingleQuoted(logPath)}`,
    `APPDIR=${shSingleQuoted(appRoot)}`,
    `NEW=${shSingleQuoted(extractDir)}`,
    `STAGING=${shSingleQuoted(stagingRoot ?? '')}`,
    `OLDPID=${pid}`,
    `EXE=${shSingleQuoted(posix.join(appRoot, 'fengyu-desktop'))}`,
    '',
    `log() { printf '%s %s\\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >> "$LOG"; }`,
    '',
    `log "[replace] armed; waiting for the go signal (swap prep running in the app)"`,
    'gtries=0',
    'while [ ! -f "$APPDIR/fengyu-portable-update.go" ]; do',
    '  gtries=$((gtries+1))',
    '  if [ "$gtries" -ge 600 ]; then',
    '    log "[replace] go signal never arrived (~10 min; app died mid-prep?), proceeding anyway"',
    '    break',
    '  fi',
    '  sleep 1',
    'done',
    'rm -f "$APPDIR/fengyu-portable-update.go"',
    `log "[replace] go signal received; waiting for old PID $OLDPID to exit"`,
    'tries=0',
    'while kill -0 "$OLDPID" 2>/dev/null; do',
    '  tries=$((tries+1))',
    '  if [ "$tries" -ge 60 ]; then',
    '    log "[replace] PID $OLDPID still alive after ~60s, sending SIGTERM then SIGKILL"',
    '    kill -TERM "$OLDPID" 2>/dev/null',
    '    sleep 3',
    '    kill -KILL "$OLDPID" 2>/dev/null',
    '    break',
    '  fi',
    '  sleep 1',
    'done',
    'log "[replace] old process gone after $tries poll(s), holding 2s for file handles"',
    'sleep 2',
    '',
    '# Sweep leftover processes whose executable image lives under the app dir — the backend',
    '# JVM and plugin worker JVMs run from resources/jre and hold the old tree\'s files.',
    '# Strictly scoped to $APPDIR via /proc/*/exe readlink; never a blanket java kill.',
    'sweep() {',
    '  signal="$1"',
    '  for proc in /proc/[0-9]*; do',
    '    exe_link="$(readlink "$proc/exe" 2>/dev/null)" || continue',
    '    case "$exe_link" in',
    '      "$APPDIR"/*)',
    '        victim="${proc#/proc/}"',
    '        if [ "$victim" != "$$" ]; then',
    '          log "[replace] $signal $victim ($exe_link)"',
    '          kill -"$signal" "$victim" 2>/dev/null',
    '        fi',
    '        ;;',
    '    esac',
    '  done',
    '}',
    'log "[replace] sweeping leftover processes still running from $APPDIR (SIGTERM)"',
    'sweep TERM',
    'sleep 2',
    'log "[replace] sweeping leftover processes still running from $APPDIR (SIGKILL)"',
    'sweep KILL',
    'sleep 1',
    '',
    '# Swap directories the same way install.sh does: old tree aside as ONE rollback copy,',
    '# new tree in place, previous tree restored on failure.',
    'PREV=""',
    'if [ -d "$APPDIR" ]; then',
    '  PREV="${APPDIR}.previous-$(date +%Y%m%d%H%M%S)"',
    '  log "[replace] moving the old tree to $PREV"',
    '  if ! mv "$APPDIR" "$PREV"; then',
    '    log "[replace] FAILED: cannot move the old tree aside; aborting (nothing changed)"',
    '    exit 1',
    '  fi',
    'fi',
    'if mv "$NEW" "$APPDIR" 2>/dev/null || { cp -R "$NEW" "$APPDIR" && rm -rf "$NEW"; }; then',
    '  log "[replace] new tree staged into $APPDIR"',
    'else',
    '  log "[replace] FAILED: cannot move/copy the new tree into place"',
    '  if [ -n "$PREV" ] && [ -d "$PREV" ]; then',
    '    mv "$PREV" "$APPDIR"',
    '    log "[replace] previous tree restored"',
    '  fi',
    '  exit 1',
    'fi',
    '',
    '# Relaunch detached with the inherited session environment (DISPLAY, WAYLAND_DISPLAY,',
    '# DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR ride in from the app\'s spawn env).',
    'relaunch() {',
    '  (',
    "    trap '' HUP",
    '    if command -v setsid >/dev/null 2>&1; then',
    '      setsid "$1" --no-sandbox >/dev/null 2>&1 &',
    '    else',
    '      nohup "$1" --no-sandbox >/dev/null 2>&1 &',
    '    fi',
    '  ) 2>/dev/null',
    '}',
    'log "[replace] relaunching $EXE"',
    'relaunch "$EXE"',
    // Give the new binary time to exec before declaring the update failed: the exe
    // link appears in /proc at execve, but on a thrashing cold disk that can take far
    // longer than a single fixed sleep — and the failure path is DESTRUCTIVE (rm -rf
    // of the new tree + rollback), so a racing false negative would roll back a good
    // update. Poll up to ~20 s (POSIX sh; no bashisms).
    '# The exe link appears at execve; a slow cold start must not trip the rollback.',
    'launched=0',
    'probe=0',
    'while [ "$probe" -lt 20 ]; do',
    '  for proc in /proc/[0-9]*; do',
    '    exe_link="$(readlink "$proc/exe" 2>/dev/null)" || continue',
    '    if [ "$exe_link" = "$EXE" ]; then launched=1; break; fi',
    '  done',
    '  if [ "$launched" -eq 1 ]; then break; fi',
    '  probe=$((probe+1))',
    '  sleep 1',
    'done',
    'if [ "$launched" -eq 1 ]; then',
    '  log "[replace] new version is running"',
    'else',
    '  log "[replace] FAILED: the new version did not start; restoring the previous tree"',
    '  rm -rf "$APPDIR"',
    '  if [ -n "$PREV" ] && [ -d "$PREV" ]; then',
    '    mv "$PREV" "$APPDIR"',
    '    relaunch "$APPDIR/fengyu-desktop"',
    '    log "[replace] previous tree restored and relaunched"',
    '  fi',
    'fi',
    '',
    '# Keep exactly one rollback copy (delete older ones).',
    'count="$(ls -1d "${APPDIR}".previous-* 2>/dev/null | wc -l | tr -d \' \')"',
    'if [ "$count" -gt 1 ]; then',
    '  for old in $(ls -1d "${APPDIR}".previous-* | sort | head -n $((count - 1))); do',
    '    log "[replace] pruning older rollback copy $old"',
    '    rm -rf "$old"',
    '  done',
    'fi',
    '',
    '# Staging cleanup + self-removal.',
    'if [ -n "$STAGING" ]; then',
    '  log "[replace] removing staging $STAGING"',
    '  rm -rf "$STAGING"',
    'fi',
    'log "[replace] update complete, removing the replace script"',
    'rm -f "$0"',
  ].join('\n')
  writeFileSync(scriptPath, sh, { encoding: 'utf8', mode: 0o755 })

  logUpdate(
    `[apply] replace script written to ${scriptPath}; armed and waiting for the go signal. On go it waits on PID ${pid}, ` +
      `sweeps processes running from ${appRoot}, swaps ${extractDir} into ${appRoot} (one rollback copy), then relaunches --no-sandbox.`,
  )

  // Detached, stdio-less, inherited environment (the session variables above ride along),
  // unref'd so this process can exit while the script keeps waiting for the go file.
  const child = spawn('sh', [scriptPath], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  })
  child.unref()
  logUpdate('[apply] replace script launched via sh (detached), waiting for the go signal')
}

/**
 * Release the armed replace script (writes the go-file). Call right before quitting — after
 * this, the script will SIGTERM/SIGKILL the old PID if it has not exited within ~60s.
 */
export function releaseLinuxPortableUpdate(): void {
  const goPath = posix.join(resolveLinuxAppRoot(), GO_FILE)
  writeFileSync(goPath, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o644 })
  logUpdate('[apply] go signal written — replace script may now take over once this process exits')
}

/** Find a `fengyu-desktop` one level deep inside the extract dir (nested-zip case). */
function findNestedExe(dir: string): string | null {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  for (const entry of entries) {
    const candidate = posix.join(dir, entry, 'fengyu-desktop')
    if (existsSync(candidate)) return candidate
  }
  return null
}
