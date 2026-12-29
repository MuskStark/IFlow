import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * Unit tests for the Linux/UOS portable self-updater (`src/updater/linux-portable-updater.ts`).
 *
 * Same strategy as portable-updater.test.ts: fetch/fs/child_process are mocked and the
 * load-bearing logic is pinned — portable detection (marker vs deb `package-type` vs AppImage),
 * the mandatory-digest policy (store digest field or published SHA256SUMS.txt), the 512 MB cap,
 * downgrade refusal, and the POSIX replace script's content invariants (go-file gate, bounded
 * PID wait, sweep scoped to the app dir, rollback on failure, --no-sandbox relaunch).
 */

const LINUX_MARKER_EXISTS = { value: false }
const DEB_MARKER_EXISTS = { value: false }
const EXE_FLAT_EXISTS = { value: false }
const NESTED_DIR_ENTRY = { value: '' as string }
const APP_PACKAGED = { value: true }

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return APP_PACKAGED.value
    },
    getVersion: vi.fn(() => '4.0.7'),
    getPath: vi.fn((name: string) => (name === 'exe' ? '/home/u/iFlow/fengyu-desktop' : '/tmp')),
  },
}))
// update-feed imports electron-updater's autoUpdater singleton; neutralize it.
vi.mock('electron-updater', () => ({ autoUpdater: {} }))
// update-log: pin the log path so the generated replace script's LOG line is deterministic.
vi.mock('../src/updater/update-log', () => ({
  logUpdate: vi.fn(),
  updateLogPath: vi.fn(() => '/home/u/.fengyu/logs/update.log'),
}))
// runtimeRoot pinned so the staging dir assertions never touch a real .fengyu tree.
vi.mock('../src/desktop/runtime-paths', () => ({
  runtimeRoot: () => '/home/u/.fengyu',
}))
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn(), once: vi.fn() })),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
}))
vi.mock('node:fs', () => ({
  existsSync: vi.fn((p: string) => {
    if (typeof p === 'string' && p.endsWith('fengyu-linux-portable')) return LINUX_MARKER_EXISTS.value
    if (typeof p === 'string' && p.endsWith('package-type')) return DEB_MARKER_EXISTS.value
    if (typeof p === 'string' && p.endsWith('/fengyu-desktop')) {
      // Flat layout: the extracted root itself; nested: one directory level down.
      if (p === '/home/u/.fengyu/update-staging-x/extracted/fengyu-desktop') return EXE_FLAT_EXISTS.value
      if (p === `/home/u/.fengyu/update-staging-x/extracted/${NESTED_DIR_ENTRY.value}/fengyu-desktop`) return true
      return false
    }
    return false
  }),
  readdirSync: vi.fn(() => (NESTED_DIR_ENTRY.value ? [NESTED_DIR_ENTRY.value] : [])),
  mkdirSync: vi.fn(),
  mkdtempSync: vi.fn(() => '/home/u/.fengyu/update-staging-x'),
  readFileSync: vi.fn((p: string) => (p.endsWith('package-type') ? 'deb' : '')),
  writeFileSync: vi.fn(),
  appendFileSync: vi.fn(),
  createWriteStream: vi.fn(() => {
    const stream = {
      write: vi.fn((_chunk: Buffer, cb?: (err?: Error | null) => void) => {
        if (cb) queueMicrotask(() => cb())
      }),
      end: vi.fn((cb?: () => void) => {
        if (cb) queueMicrotask(cb)
      }),
      destroy: vi.fn(),
      once: vi.fn(),
    }
    return stream
  }),
  rmSync: vi.fn(),
}))

const ORIGINAL_PLATFORM = process.platform
const ORIGINAL_ARCH = process.arch

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  // The portable asset name follows process.arch — pin it so the suite asserts the SAME
  // artifact names on x64 CI runners and arm64 dev hosts alike.
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
  ;(process as { resourcesPath?: string }).resourcesPath = '/home/u/iFlow/resources'
  LINUX_MARKER_EXISTS.value = false
  DEB_MARKER_EXISTS.value = false
  EXE_FLAT_EXISTS.value = false
  NESTED_DIR_ENTRY.value = ''
  APP_PACKAGED.value = true
  delete process.env.FENGYU_UPDATE_API_BASE
  delete process.env.FENGYU_ALLOW_VERSION_DOWNGRADE
  delete process.env.APPIMAGE
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: ORIGINAL_PLATFORM, configurable: true })
  Object.defineProperty(process, 'arch', { value: ORIGINAL_ARCH, configurable: true })
  delete process.env.FENGYU_UPDATE_API_BASE
  delete process.env.FENGYU_ALLOW_VERSION_DOWNGRADE
  delete process.env.APPIMAGE
})

describe('isLinuxPortable', () => {
  it('is true for a packaged Linux tree carrying the after-pack marker', async () => {
    LINUX_MARKER_EXISTS.value = true
    const { isLinuxPortable } = await import('../src/updater/linux-portable-updater')
    expect(isLinuxPortable()).toBe(true)
  })

  it('is false inside an AppImage runtime (APPIMAGE env set), even with the marker', async () => {
    LINUX_MARKER_EXISTS.value = true
    process.env.APPIMAGE = '/tmp/mnt/AppRun'
    const { isLinuxPortable } = await import('../src/updater/linux-portable-updater')
    expect(isLinuxPortable()).toBe(false)
  })

  it('is false for a deb install (electron-builder package-type marker)', async () => {
    LINUX_MARKER_EXISTS.value = true
    DEB_MARKER_EXISTS.value = true
    const { isLinuxPortable } = await import('../src/updater/linux-portable-updater')
    expect(isLinuxPortable()).toBe(false)
  })

  it('is false without the marker', async () => {
    const { isLinuxPortable } = await import('../src/updater/linux-portable-updater')
    expect(isLinuxPortable()).toBe(false)
  })

  it('is false on non-Linux platforms and in dev (unpackaged) runs', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    LINUX_MARKER_EXISTS.value = true
    const { isLinuxPortable } = await import('../src/updater/linux-portable-updater')
    expect(isLinuxPortable()).toBe(false)

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    APP_PACKAGED.value = false
    expect(isLinuxPortable()).toBe(false)
  })
})

describe('linuxPortableAssetName', () => {
  it('matches the CI artifact name for the running arch (x64)', async () => {
    const { linuxPortableAssetName } = await import('../src/updater/linux-portable-updater')
    expect(linuxPortableAssetName('4.0.7')).toBe('iFlow-UOS-4.0.7-linux-x64-portable.zip')
  })

  it('follows process.arch so an arm64 build looks for the arm64 artifact', async () => {
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
    const { linuxPortableAssetName } = await import('../src/updater/linux-portable-updater')
    expect(linuxPortableAssetName('4.0.7')).toBe('iFlow-UOS-4.0.7-linux-arm64-portable.zip')
  })
})

/** A release whose only portable asset carries (or not) the digest + digest-manifest assets. */
function fakeReleaseWith(overrides: {
  tag?: string
  digest?: string
  sumsAsset?: boolean
  sumsBody?: string
  assetName?: string
  checksumsTxt?: string
  sidecarBody?: string
}) {
  const latest = overrides.tag ?? 'v4.1.0'
  const assetName = overrides.assetName ?? `iFlow-UOS-${latest.replace(/^v/, '')}-linux-x64-portable.zip`
  const assets: { name: string; browser_download_url: string; digest?: string }[] = [
    { name: assetName, browser_download_url: 'https://example.org/portable.zip', ...(overrides.digest ? { digest: overrides.digest } : {}) },
  ]
  if (overrides.sumsAsset) {
    assets.push({ name: 'SHA256SUMS.txt', browser_download_url: 'https://example.org/SHA256SUMS.txt' })
  }
  if (overrides.checksumsTxt != null) {
    assets.push({ name: 'checksums.txt', browser_download_url: 'https://example.org/checksums.txt' })
  }
  if (overrides.sidecarBody != null) {
    assets.push({ name: `${assetName}.sha256`, browser_download_url: 'https://example.org/portable.zip.sha256' })
  }
  return { tag_name: latest, name: `iFlow ${latest.replace(/^v/, '')}`, html_url: 'https://example.org/rel', assets }
}

/** fetch double that answers release probes and digest-manifest fetches by URL shape. */
function fakeFetchDispatch(release: unknown, sumsBody = '', bodies: Record<string, string> = {}) {
  return vi.fn(async (url: unknown) => {
    const urlText = String(url)
    for (const [suffix, body] of Object.entries(bodies)) {
      if (urlText.endsWith(suffix)) return { ok: true, text: async () => body }
    }
    if (urlText.includes('SHA256SUMS.txt')) {
      return { ok: true, text: async () => sumsBody }
    }
    return { ok: true, json: async () => release }
  }) as unknown as typeof fetch
}

describe('checkLinuxPortableUpdate', () => {
  it('finds the portable zip asset and its inline store digest', async () => {
    process.env.FENGYU_UPDATE_API_BASE = 'http://store.local:8088'
    const release = fakeReleaseWith({ tag: 'v4.1.0', digest: `sha256:${'c'.repeat(64)}` })
    const fakeFetch = fakeFetchDispatch(release)
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    const info = await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetch)
    expect(info).not.toBeNull()
    expect(info!.version).toBe('4.1.0')
    expect(info!.sha256).toBe('c'.repeat(64))
    expect(info!.zipUrl).toBe('https://example.org/portable.zip')
  })

  it('probes the store compat feed with the uos-portable channel', async () => {
    process.env.FENGYU_UPDATE_API_BASE = 'http://store.local:8088/'
    const fakeFetch = fakeFetchDispatch(null)
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetch)
    expect((fakeFetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      'http://store.local:8088/api/v1/compat/fengyu/fengyu-releases/api/releases/latest?channel=uos-portable',
    )
  })

  it('resolves the digest from the published SHA256SUMS.txt on the GitHub fallback', async () => {
    // GitHub publishes no per-asset digests; the release's SHA256SUMS.txt is the digest source.
    const sumsBody = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  other.zip\n${'d'.repeat(64)}  iFlow-UOS-4.1.0-linux-x64-portable.zip\n`
    const release = fakeReleaseWith({ tag: 'v4.1.0', sumsAsset: true, sumsBody })
    const fakeFetch = fakeFetchDispatch(release, sumsBody)
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    const info = await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetch)
    expect(info).not.toBeNull()
    expect(info!.sha256).toBe('d'.repeat(64))
  })

  it('also accepts the release checksums.txt manifest (same digest list, Ed25519-signed shape)', async () => {
    // The release workflow publishes the digest list under BOTH names; the updater must not
    // depend on which one a given release carries.
    const checksumsBody = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  other.zip\n${'a'.repeat(64)}  iFlow-UOS-4.1.0-linux-x64-portable.zip\n`
    const release = fakeReleaseWith({ tag: 'v4.1.0', checksumsTxt: checksumsBody })
    const fakeFetch = fakeFetchDispatch(release, '', { 'checksums.txt': checksumsBody })
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    const info = await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetch)
    expect(info).not.toBeNull()
    expect(info!.sha256).toBe('a'.repeat(64))
  })

  it('falls back to the per-asset <zip>.sha256 sidecar when no manifest asset exists', async () => {
    const sidecarBody = `${'b'.repeat(64)}  iFlow-UOS-4.1.0-linux-x64-portable.zip\n`
    const release = fakeReleaseWith({ tag: 'v4.1.0', sidecarBody })
    const fakeFetch = fakeFetchDispatch(release, '', { 'portable.zip.sha256': sidecarBody })
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    const info = await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetch)
    expect(info).not.toBeNull()
    expect(info!.sha256).toBe('b'.repeat(64))
  })

  it('REFUSES the update when neither the feed digest nor SHA256SUMS.txt yields a digest', async () => {
    const noSums = fakeReleaseWith({ tag: 'v4.1.0' })
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    await expect(checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetchDispatch(noSums))).rejects.toThrow(
      /without a verifiable SHA-256 digest/,
    )
    const withEmptySums = fakeReleaseWith({ tag: 'v4.1.0', sumsAsset: true, sumsBody: 'deadbeef  other.zip\n' })
    await expect(checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetchDispatch(withEmptySums))).rejects.toThrow(
      /without a verifiable SHA-256 digest/,
    )
  })

  it('returns null when the release has no portable zip asset', async () => {
    const release = fakeReleaseWith({ tag: 'v4.1.0', assetName: 'iFlow-UOS-4.1.0-linux-x64.AppImage' })
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    expect(await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetchDispatch(release))).toBeNull()
  })

  it('returns null when the latest version equals or is lower than the running one (no downgrade)', async () => {
    for (const tag of ['v4.0.7', 'v4.0.6']) {
      const release = fakeReleaseWith({ tag, digest: `sha256:${'c'.repeat(64)}` })
      const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
      expect(await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetchDispatch(release))).toBeNull()
    }
  })

  it('applies a downgrade only with FENGYU_ALLOW_VERSION_DOWNGRADE=1', async () => {
    const release = fakeReleaseWith({ tag: 'v4.0.6', digest: `sha256:${'c'.repeat(64)}` })
    process.env.FENGYU_ALLOW_VERSION_DOWNGRADE = '1'
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    const info = await checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetchDispatch(release))
    expect(info).not.toBeNull()
    expect(info!.version).toBe('4.0.6')
  })

  it('propagates a failed release probe', async () => {
    const fakeFetch = vi.fn(async () => ({ ok: false, status: 503 })) as unknown as typeof fetch
    const { checkLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    await expect(checkLinuxPortableUpdate('MuskStark/IFlow', fakeFetch)).rejects.toThrow(/HTTP 503/)
  })
})

describe('armLinuxPortableUpdate / releaseLinuxPortableUpdate — replace-script contract', () => {
  const STAGING = '/home/u/.fengyu/update-staging-x/extracted'

  it('writes the POSIX script beside the executable and spawns it detached via sh', async () => {
    const { armLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    armLinuxPortableUpdate(STAGING)

    const fs = await import('node:fs')
    const writes = (fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string, { mode?: number }?][]
    const scriptCall = writes.find(([p]) => String(p).endsWith('fengyu-portable-update.sh'))
    expect(scriptCall).toBeDefined()
    // Beside the executable in the app root — never /tmp (temp-cleaning policies would break
    // the swap), and executable so a future direct run also works.
    expect(scriptCall![0]).toBe('/home/u/iFlow/fengyu-portable-update.sh')
    expect(scriptCall![2]?.mode).toBe(0o755)

    const cp = await import('node:child_process')
    expect(cp.spawn).toHaveBeenCalledWith(
      'sh',
      ['/home/u/iFlow/fengyu-portable-update.sh'],
      expect.objectContaining({ detached: true, stdio: 'ignore', env: process.env }),
    )
  })

  it('the script gates on the go file, waits the old PID bounded, and logs to update.log', async () => {
    const { armLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    armLinuxPortableUpdate(STAGING)
    const fs = await import('node:fs')
    const script = ((fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string][]).find(
      ([p]) => String(p).endsWith('fengyu-portable-update.sh'),
    )![1]

    expect(script.startsWith('#!/bin/sh')).toBe(true)
    // Armed gating: nothing happens until the go file exists; self-heals after ~10 min.
    expect(script).toContain('while [ ! -f "$APPDIR/fengyu-portable-update.go" ]')
    expect(script).toContain('gtries=$((gtries+1))')
    expect(script).toContain('-ge 600')
    expect(script).toContain('rm -f "$APPDIR/fengyu-portable-update.go"')
    // (a) bounded wait for the OLD PID, then SIGTERM → SIGKILL.
    expect(script).toContain('while kill -0 "$OLDPID" 2>/dev/null')
    expect(script).toContain('-ge 60')
    expect(script).toContain('kill -TERM "$OLDPID" 2>/dev/null')
    expect(script).toContain('kill -KILL "$OLDPID" 2>/dev/null')
    // Every step appends to the SAME update.log the main-process stages used — the script
    // defines one log() helper appending to "$LOG" and calls it at each step.
    expect(script).toContain("LOG='/home/u/.fengyu/logs/update.log'")
    expect(script).toContain('log() { printf')
    expect((script.match(/log "\[/g) || []).length).toBeGreaterThanOrEqual(12)
    // The old PID baked into the script is this process.
    expect(script).toContain(`OLDPID=${process.pid}`)
  })

  it('the process sweep is strictly scoped to the app dir (SIGTERM then SIGKILL, no blanket java kill)', async () => {
    const { armLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    armLinuxPortableUpdate(STAGING)
    const fs = await import('node:fs')
    const script = ((fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string][]).find(
      ([p]) => String(p).endsWith('fengyu-portable-update.sh'),
    )![1]

    // /proc/<pid>/exe readlink match scoped to $APPDIR — this is what reaches the backend JVM
    // and plugin worker JVMs running from resources/jre.
    expect(script).toContain('for proc in /proc/[0-9]*')
    expect(script).toContain('exe_link="$(readlink "$proc/exe" 2>/dev/null)"')
    expect(script).toContain('"$APPDIR"/*)')
    // SIGTERM pass then SIGKILL pass.
    expect(script).toContain('sweep TERM')
    expect(script).toContain('sweep KILL')
    expect((script.match(/sweep TERM/g) || []).length).toBe(1)
    expect((script.match(/sweep KILL/g) || []).length).toBe(1)
    // Never a system-wide kill of every java process.
    expect(script).not.toMatch(/killall|pkill/)
  })

  it('the swap mirrors install.sh: one rollback copy, restore on failure, relaunch --no-sandbox', async () => {
    const { armLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    armLinuxPortableUpdate(STAGING)
    const fs = await import('node:fs')
    const script = ((fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string][]).find(
      ([p]) => String(p).endsWith('fengyu-portable-update.sh'),
    )![1]

    // (c) old tree aside to ONE rollback copy; failed swap restores the previous tree.
    expect(script).toContain('PREV="${APPDIR}.previous-$(date +%Y%m%d%H%M%S)"')
    expect(script).toContain('mv "$APPDIR" "$PREV"')
    expect(script).toContain('previous tree restored')
    // (d) relaunch detached with --no-sandbox on the real argv (setsid, nohup fallback).
    expect(script).toContain('setsid "$1" --no-sandbox >/dev/null 2>&1 &')
    expect(script).toContain('nohup "$1" --no-sandbox >/dev/null 2>&1 &')
    expect(script).toContain("EXE='/home/u/iFlow/fengyu-desktop'")
    // (e) relaunch failure restores the previous tree AND relaunches it.
    expect(script).toContain('restoring the previous tree')
    expect(script).toContain('previous tree restored and relaunched')
    // Staging cleanup + self-removal.
    expect(script).toContain("STAGING='/home/u/.fengyu/update-staging-x'")
    expect(script).toContain('rm -rf "$STAGING"')
    expect(script).toContain('rm -f "$0"')
    // Portable sh: no bashisms, no GNU-only negative head counts.
    expect(script).not.toMatch(/\blocal\b|head -n -1|\[\[|== "$\{/)
  })

  it('release writes the go file into the app root', async () => {
    const { releaseLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    releaseLinuxPortableUpdate()
    const fs = await import('node:fs')
    const goCall = ((fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string][]).find(
      ([p]) => String(p).endsWith('fengyu-portable-update.go'),
    )
    expect(goCall).toBeDefined()
    expect(goCall![0]).toBe('/home/u/iFlow/fengyu-portable-update.go')
  })

  it('launch verification polls ~20s before the destructive rollback (slow-exec false negative)', async () => {
    // A single fixed sleep then one /proc scan would roll back (rm -rf the new tree +
    // restore the previous one) whenever a cold/thrashing disk delays execve past the
    // window — destroying a GOOD update. The script must poll instead.
    const { armLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    armLinuxPortableUpdate(STAGING)
    const fs = await import('node:fs')
    const script = ((fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string][]).find(
      ([p]) => String(p).endsWith('fengyu-portable-update.sh'),
    )![1]

    expect(script).toContain('launched=0')
    expect(script).toContain('probe=0')
    expect(script).toContain('while [ "$probe" -lt 20 ]; do')
    expect(script).toContain('  if [ "$launched" -eq 1 ]; then break; fi')
    expect(script).toContain('  probe=$((probe+1))')
    expect(script).toContain('  sleep 1')
    // The rollback branch still runs only after the poll found nothing.
    expect(script.indexOf('while [ "$probe" -lt 20 ]; do')).toBeLessThan(
      script.indexOf('restoring the previous tree'),
    )
    // Portable sh only: no bashism in the new loop.
    expect(script).not.toMatch(/\blocal\b|head -n -1|\[\[|== "$\{/)
  })

  it('single-quote-escapes every interpolated path in the generated script', async () => {
    // A path with a raw ' would terminate the single-quoted sh assignment and inject the
    // remainder as shell code — every path must go through the POSIX escape helper.
    const nastyExtract = "/home/u/o'brien's app$/update-staging-x/extracted"
    const { armLinuxPortableUpdate } = await import('../src/updater/linux-portable-updater')
    armLinuxPortableUpdate(nastyExtract)
    const fs = await import('node:fs')
    const script = ((fs.writeFileSync as ReturnType<typeof vi.fn>).mock.calls as [string, string][]).find(
      ([p]) => String(p).endsWith('fengyu-portable-update.sh'),
    )![1]

    // The POSIX single-quote escape: ' → '\'' (close, escaped quote, reopen).
    expect(script).toContain(`NEW='/home/u/o'\\''brien'\\''s app$/update-staging-x/extracted'`)
    expect(script).toContain(`APPDIR='/home/u/iFlow'`)
    expect(script).toContain(`LOG='/home/u/.fengyu/logs/update.log'`)
    expect(script).toContain(`EXE='/home/u/iFlow/fengyu-desktop'`)
    // STAGING walks up to the update-staging root — nasty characters survive there too.
    expect(script).toContain(`STAGING='/home/u/o'\\''brien'\\''s app$/update-staging-x'`)
  })

  it('shSingleQuoted round-trips quotes, spaces and dollars', async () => {
    const { shSingleQuoted } = await import('../src/updater/linux-portable-updater')
    expect(shSingleQuoted('/plain/path')).toBe("'/plain/path'")
    expect(shSingleQuoted("/home/u/o'brien")).toBe("'/home/u/o'\\''brien'")
    expect(shSingleQuoted('/a dir with spaces/$VAR')).toBe("'/a dir with spaces/$VAR'")
    expect(shSingleQuoted("a'b'c")).toBe("'a'\\''b'\\''c'")
    expect(shSingleQuoted('')).toBe("''")
  })
})

describe('extractLocalLinuxPortableZip — local-archive staging for the fleet apply', () => {
  const STAGING = '/home/u/.fengyu/update-staging-x'
  const EXTRACTED = `${STAGING}/extracted`

  it('reuses an update-staging-* root the zip already lives under and leaves the archive in place', async () => {
    EXE_FLAT_EXISTS.value = true
    const { extractLocalLinuxPortableZip } = await import('../src/updater/linux-portable-updater')
    const dir = extractLocalLinuxPortableZip(`${STAGING}/portable.zip`)
    expect(dir).toBe(EXTRACTED)
    const cp = await import('node:child_process')
    expect(cp.spawnSync).toHaveBeenCalledWith(
      'unzip',
      ['-q', '-o', `${STAGING}/portable.zip`, '-d', EXTRACTED],
    )
    const fs = await import('node:fs')
    expect(fs.mkdtempSync).not.toHaveBeenCalled()
    // The archive is NOT deleted: a fleet zip belongs to the backend's fleet/downloads cleanup,
    // and the manual flow deletes its own zip in downloadAndExtractLinuxPortable's finally.
    expect(fs.rmSync).not.toHaveBeenCalled()
  })

  it('creates a fresh update-staging-* dir when the zip lives outside one (fleet archive)', async () => {
    EXE_FLAT_EXISTS.value = true
    const { extractLocalLinuxPortableZip } = await import('../src/updater/linux-portable-updater')
    const dir = extractLocalLinuxPortableZip('/tmp/iFlow-UOS-4.1.0-linux-x64-portable.zip')
    // The mkdtemp mock answers '/home/u/.fengyu/update-staging-x'.
    expect(dir).toBe(EXTRACTED)
    const fs = await import('node:fs')
    expect(fs.mkdtempSync).toHaveBeenCalledWith('/home/u/.fengyu/update-staging-')
  })

  it('tolerates one nesting level (fengyu-desktop one folder down)', async () => {
    EXE_FLAT_EXISTS.value = false
    NESTED_DIR_ENTRY.value = 'iFlow-UOS-4.1.0-linux-x64-portable'
    const { extractLocalLinuxPortableZip } = await import('../src/updater/linux-portable-updater')
    const dir = extractLocalLinuxPortableZip(`${STAGING}/portable.zip`)
    expect(dir).toBe(`${EXTRACTED}/iFlow-UOS-4.1.0-linux-x64-portable`)
  })

  it('throws when unzip fails and when the archive carries no fengyu-desktop', async () => {
    const cp = await import('node:child_process')
    ;(cp.spawnSync as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
      status: 1,
      stdout: '',
      stderr: 'unzip: cannot find zipfile',
    }))
    const { extractLocalLinuxPortableZip } = await import('../src/updater/linux-portable-updater')
    expect(() => extractLocalLinuxPortableZip(`${STAGING}/portable.zip`)).toThrow(/unzip extraction failed/)

    EXE_FLAT_EXISTS.value = false
    NESTED_DIR_ENTRY.value = ''
    expect(() => extractLocalLinuxPortableZip(`${STAGING}/portable.zip`)).toThrow(
      /does not contain fengyu-desktop/,
    )
  })
})

describe('downloadAndExtractLinuxPortable — staging + extraction', () => {
  // Digest of the 4 zero bytes the fake fetch serves (sha256 of Uint8Array(4)) — the mandatory
  // digest gate must PASS for the staging/extraction logic to be reached.
  const SERVED_SHA256 = 'df3f619804a92fdb4057192dc43dd748ea778adc52bc498ce80524c014b81119'
  const INFO = {
    version: '4.1.0',
    zipUrl: 'https://example.org/iFlow-UOS-4.1.0-linux-x64-portable.zip',
    sha256: SERVED_SHA256,
    releaseUrl: 'https://example.org/rel',
    releaseName: 'iFlow 4.1.0',
  }

  function fakeDownloadFetch(opts: { contentLength?: string | null; chunks?: Uint8Array[] }) {
    const reads: { done: boolean; value?: Uint8Array }[] = (opts.chunks ?? []).map((value) => ({ done: false, value }))
    reads.push({ done: true })
    const reader = {
      read: vi.fn(async () => reads.shift() ?? { done: true }),
      cancel: vi.fn(async () => {}),
    }
    const fetchFn = vi.fn(async () => ({
      ok: true,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? opts.contentLength ?? null : null) },
      body: { getReader: () => reader, cancel: vi.fn(async () => {}) },
    })) as unknown as typeof fetch
    return { fetchFn, reader }
  }

  it('refuses an over-cap Content-Length before streaming anything (512 MB cap)', async () => {
    const { fetchFn, reader } = fakeDownloadFetch({ contentLength: String(600 * 1024 * 1024), chunks: [new Uint8Array(8)] })
    const { downloadAndExtractLinuxPortable } = await import('../src/updater/linux-portable-updater')
    await expect(downloadAndExtractLinuxPortable(INFO, () => {}, fetchFn)).rejects.toThrow(/exceeds the 512 MB cap/)
    expect(reader.read).not.toHaveBeenCalled()
  })

  it('stages a flat archive and extracts with unzip', async () => {
    EXE_FLAT_EXISTS.value = true
    const { fetchFn } = fakeDownloadFetch({ contentLength: '10', chunks: [new Uint8Array(4)] })
    const { downloadAndExtractLinuxPortable } = await import('../src/updater/linux-portable-updater')
    const dir = await downloadAndExtractLinuxPortable(INFO, () => {}, fetchFn)
    expect(dir).toBe('/home/u/.fengyu/update-staging-x/extracted')
    const cp = await import('node:child_process')
    expect(cp.spawnSync).toHaveBeenCalledWith('unzip', [
      '-q',
      '-o',
      '/home/u/.fengyu/update-staging-x/portable.zip',
      '-d',
      '/home/u/.fengyu/update-staging-x/extracted',
    ])
    // The download came from the feed asset URL (the digest gate lives in downloadFileTo).
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(INFO.zipUrl)
  })

  it('tolerates a one-level nested archive', async () => {
    EXE_FLAT_EXISTS.value = false
    NESTED_DIR_ENTRY.value = 'iFlow-UOS-4.1.0-linux-x64-portable'
    const { downloadAndExtractLinuxPortable } = await import('../src/updater/linux-portable-updater')
    const dir = await downloadAndExtractLinuxPortable(
      INFO,
      () => {},
      fakeDownloadFetch({ chunks: [new Uint8Array(4)] }).fetchFn,
    )
    expect(dir).toBe(`/home/u/.fengyu/update-staging-x/extracted/${NESTED_DIR_ENTRY.value}`)
  })

  it('fails loudly when the archive has no fengyu-desktop at all', async () => {
    const { downloadAndExtractLinuxPortable } = await import('../src/updater/linux-portable-updater')
    await expect(
      downloadAndExtractLinuxPortable(INFO, () => {}, fakeDownloadFetch({ chunks: [new Uint8Array(4)] }).fetchFn),
    ).rejects.toThrow(/does not contain fengyu-desktop/)
  })

  it('propagates an unzip failure', async () => {
    const cp = await import('node:child_process')
    ;(cp.spawnSync as ReturnType<typeof vi.fn>).mockReturnValueOnce({ status: 9, stdout: '', stderr: 'bad zip' })
    const { downloadAndExtractLinuxPortable } = await import('../src/updater/linux-portable-updater')
    await expect(
      downloadAndExtractLinuxPortable(INFO, () => {}, fakeDownloadFetch({ chunks: [new Uint8Array(4)] }).fetchFn),
    ).rejects.toThrow(/unzip extraction failed/)
  })
})
