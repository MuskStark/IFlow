import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'

/**
 * Unit tests for the fleet shell ops (`src/browser/shell-ops.ts`): the `app_restart` and
 * `app_update_apply` bridge methods (fleet-protocol.md §5.5).
 *
 * Everything is faked (electron, fs, the portable pipelines): no real window, process, archive,
 * or filesystem touch. The load-bearing behaviours pinned here are the §5.5 gates (install-type,
 * path containment, version monotonicity, archive-name coherence, sha256 re-verification), the
 * busy-latch mutual exclusion with the manual installer, and the arm-and-return contract: the
 * ack resolves BEFORE the quit handover continues, so the bridge queue is never blocked by it.
 */

const DL = '/home/u/.fengyu/fleet/downloads'
const ARCHIVE = `${DL}/iFlow-4.0.9-win32-x64-portable.zip`

// Feature flags the mocked platform modules read.
const winPortable = { value: false }
const linuxPortable = { value: false }
const uosBuild = { value: false }
const appVersion = { value: '4.0.8' }
// Chunks the fake createReadStream emits (the "archive bytes" — never a real file).
const streamChunks = { value: [Buffer.alloc(16, 0xab)] }
// Per-test overrides for the fs double.
const realpathImpl = { fn: (p: string) => p }
const statImpl = { fn: (_p: string) => ({ isFile: () => true }) }

// Mock handles (forwarded through the vi.mock factories so tests keep stable references).
const extractLocalPortableZip = vi.fn(() => '/home/u/.fengyu/update-staging-fleet/extracted')
const armPortableUpdate = vi.fn()
const preCopyPortable = vi.fn(async () => ({ filesCopied: 0, filesSkipped: 0, bytesCopied: 0 }))
const releasePortableUpdate = vi.fn()
const extractLocalLinuxPortableZip = vi.fn(() => '/home/u/.fengyu/update-staging-fleet/extracted')
const armLinuxPortableUpdate = vi.fn()
const releaseLinuxPortableUpdate = vi.fn()
const quitForReplaceScript = vi.fn()
const destroyWindowsAndQuitForRestart = vi.fn()

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: vi.fn(() => appVersion.value),
    relaunch: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
  },
}))
// portable-shared (imported for compareVersions/stripLeadingV) needs these fs names to exist.
vi.mock('node:fs', () => ({
  createWriteStream: vi.fn(),
  rmSync: vi.fn(),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  createReadStream: vi.fn(() => {
    const emitter = new EventEmitter()
    queueMicrotask(() => {
      for (const chunk of streamChunks.value) emitter.emit('data', chunk)
      emitter.emit('end')
    })
    return emitter
  }),
  realpathSync: vi.fn((p: string) => realpathImpl.fn(p)),
  statSync: vi.fn((p: string) => statImpl.fn(p)),
}))
vi.mock('../src/desktop/runtime-paths', () => ({ runtimeRoot: () => '/home/u/.fengyu' }))
vi.mock('../src/updater/update-log', () => ({
  logUpdate: vi.fn(),
  updateLogPath: vi.fn(() => '/home/u/.fengyu/logs/update.log'),
}))
vi.mock('../src/desktop/uos', () => ({ isUosBuild: () => uosBuild.value }))
vi.mock('../src/desktop/graceful-quit', () => ({
  markUpdateInstallRestart: vi.fn(),
  quitForReplaceScript: (...a: unknown[]) => quitForReplaceScript(...a),
  destroyWindowsAndQuitForRestart: (...a: unknown[]) => destroyWindowsAndQuitForRestart(...a),
}))
vi.mock('../src/updater/portable-updater', () => ({
  isWindowsPortable: () => winPortable.value,
  extractLocalPortableZip: (...a: unknown[]) => extractLocalPortableZip(...a),
  armPortableUpdate: (...a: unknown[]) => armPortableUpdate(...a),
  preCopyPortable: (...a: unknown[]) => preCopyPortable(...a),
  releasePortableUpdate: (...a: unknown[]) => releasePortableUpdate(...a),
}))
vi.mock('../src/updater/linux-portable-updater', () => ({
  isLinuxPortable: () => linuxPortable.value,
  linuxPortableAssetName: (version: string) => `iFlow-UOS-${version}-linux-x64-portable.zip`,
  extractLocalLinuxPortableZip: (...a: unknown[]) => extractLocalLinuxPortableZip(...a),
  armLinuxPortableUpdate: (...a: unknown[]) => armLinuxPortableUpdate(...a),
  releaseLinuxPortableUpdate: (...a: unknown[]) => releaseLinuxPortableUpdate(...a),
}))

const { handleShellOp } = await import('../src/browser/shell-ops')
const { acquireUpdateJobBusy, releaseUpdateJobBusy, isUpdateJobBusy } = await import(
  '../src/updater/update-job-state'
)

/** Archive params whose gates all pass (digest matches the fake stream bytes). */
function validParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    filePath: ARCHIVE,
    sha256: createHash('sha256').update(streamChunks.value[0]).digest('hex'),
    version: '4.0.9',
    kind: 'portable-zip',
    ...overrides,
  }
}

beforeEach(async () => {
  // Drain the setTimeout(0) apply/restart continuations scheduled by the PREVIOUS test's
  // accepted ops BEFORE resetting the mocks, so their handover calls never leak into this
  // test's call counts.
  await new Promise((resolve) => setTimeout(resolve, 10))
  vi.clearAllMocks()
  winPortable.value = false
  linuxPortable.value = false
  uosBuild.value = false
  appVersion.value = '4.0.8'
  streamChunks.value = [Buffer.alloc(16, 0xab)]
  realpathImpl.fn = (p: string) => p
  statImpl.fn = () => ({ isFile: () => true })
  process.argv = ['/usr/local/bin/iflow', '--flag']
  // The busy latch is a module singleton shared with the manual installer — make every test
  // start idle regardless of what the previous test armed.
  releaseUpdateJobBusy('manual')
  releaseUpdateJobBusy('fleet-apply')
  releaseUpdateJobBusy('restart')
})

describe('app_restart', () => {
  it('arms app.relaunch with the current args and defers window destroy + quit until after the ack', async () => {
    const response = await handleShellOp('app_restart', { reason: 'fleet' })

    expect(response.success).toBe(true)
    expect(String(response.summary)).toMatch(/restart armed/)
    // Electron relaunches the SAME executable with the SAME args; the env is inherited.
    const { app } = await import('electron')
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['--flag'] })
    // Arm-and-return: the handover runs one macrotask AFTER the ack was produced.
    expect(destroyWindowsAndQuitForRestart).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(destroyWindowsAndQuitForRestart).toHaveBeenCalledOnce())
  })

  it('appends --no-sandbox when the UOS launch policy is active and argv lacks it', async () => {
    uosBuild.value = true
    await handleShellOp('app_restart', { reason: 'fleet' })
    const { app } = await import('electron')
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['--flag', '--no-sandbox'] })
  })

  it('does not duplicate --no-sandbox when argv already carries it', async () => {
    uosBuild.value = true
    process.argv = ['/usr/local/bin/iflow', '--no-sandbox']
    await handleShellOp('app_restart', { reason: 'fleet' })
    const { app } = await import('electron')
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['--no-sandbox'] })
  })

  it('refuses a missing or non-string reason', async () => {
    const { app } = await import('electron')
    for (const bad of [{}, { reason: 42 }, { reason: '   ' }]) {
      const response = await handleShellOp('app_restart', bad)
      expect(response.success).toBe(false)
      expect(String(response.summary)).toMatch(/reason/)
      expect(app.relaunch).not.toHaveBeenCalled()
    }
  })

  it('refuses with a busy summary while an update job holds the latch', async () => {
    expect(acquireUpdateJobBusy('manual')).toBe(true)
    const response = await handleShellOp('app_restart', { reason: 'fleet' })
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/busy/)
    const { app } = await import('electron')
    expect(app.relaunch).not.toHaveBeenCalled()
    expect(destroyWindowsAndQuitForRestart).not.toHaveBeenCalled()
  })

  it('latches the busy state after acceptance so a concurrent apply/restart is frozen until exit', async () => {
    await handleShellOp('app_restart', { reason: 'fleet' })
    expect(isUpdateJobBusy()).toBe(true)
    winPortable.value = true // pass the install-type gate to prove the busy gate is behind it
    const apply = await handleShellOp('app_update_apply', validParams())
    expect(apply.success).toBe(false)
    expect(String(apply.summary)).toMatch(/busy/)
  })
})

describe('app_update_apply — install-type gate', () => {
  it('answers exactly "unsupported install type" when neither portable install is active', async () => {
    const response = await handleShellOp('app_update_apply', validParams())
    expect(response).toEqual({ success: false, summary: 'unsupported install type' })
    expect(extractLocalPortableZip).not.toHaveBeenCalled()
    expect(extractLocalLinuxPortableZip).not.toHaveBeenCalled()
  })

  it('the gate fires before param/path validation (a deb machine gets the normative summary)', async () => {
    const response = await handleShellOp('app_update_apply', { filePath: 42 })
    expect(String(response.summary)).toBe('unsupported install type')
  })
})

describe('app_update_apply — param validation', () => {
  beforeEach(() => { winPortable.value = true })

  it('requires a string filePath, a 64-hex sha256, a semver version, and kind=portable-zip', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [validParams({ filePath: undefined }), /filePath/],
      [validParams({ filePath: 42 }), /filePath/],
      [validParams({ sha256: 'zz' }), /sha256/],
      [validParams({ sha256: 'a'.repeat(63) }), /sha256/],
      [validParams({ sha256: 'g'.repeat(64) }), /sha256/],
      [validParams({ version: '4.0' }), /version/],
      [validParams({ version: 'four-point-nine' }), /version/],
      [validParams({ version: '4.0.9-final' }), /version/],
      [validParams({ kind: 'deb' }), /portable-zip/],
      [validParams({ kind: undefined }), /portable-zip/],
    ]
    for (const [params, pattern] of cases) {
      const response = await handleShellOp('app_update_apply', params)
      expect(response.success, JSON.stringify(params)).toBe(false)
      expect(String(response.summary), JSON.stringify(params)).toMatch(pattern)
      expect(extractLocalPortableZip).not.toHaveBeenCalled()
    }
  })

  it('never holds the busy latch after a validation refusal', async () => {
    await handleShellOp('app_update_apply', validParams({ kind: 'deb' }))
    expect(isUpdateJobBusy()).toBe(false)
  })
})

describe('app_update_apply — path containment (fleet/downloads)', () => {
  beforeEach(() => { winPortable.value = true })

  it('rejects ".." segments', async () => {
    const response = await handleShellOp('app_update_apply', validParams({
      filePath: `${DL}/../downloads/iFlow-4.0.9-win32-x64-portable.zip`,
    }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/"\.\."/)
  })

  it('rejects relative paths', async () => {
    const response = await handleShellOp('app_update_apply', validParams({ filePath: 'fleet/downloads/pkg.zip' }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/absolute path/)
  })

  it('rejects sibling directories whose name merely starts with "downloads"', async () => {
    const response = await handleShellOp('app_update_apply', validParams({
      filePath: '/home/u/.fengyu/fleet/downloads-evil/iFlow-4.0.9-win32-x64-portable.zip',
    }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/fleet\/downloads/)
  })

  it('rejects paths elsewhere on disk', async () => {
    const response = await handleShellOp('app_update_apply', validParams({ filePath: '/tmp/iFlow-4.0.9-win32-x64-portable.zip' }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/fleet\/downloads/)
  })

  it('rejects a symlink whose target escapes the downloads directory', async () => {
    realpathImpl.fn = (p: string) => (p === ARCHIVE ? '/etc/evil/iFlow.zip' : p)
    const response = await handleShellOp('app_update_apply', validParams())
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/outside the fleet downloads/)
  })

  it('rejects a missing file and a non-file target', async () => {
    statImpl.fn = (p: string) => {
      if (p === ARCHIVE) throw new Error('ENOENT')
      return { isFile: () => true }
    }
    const missing = await handleShellOp('app_update_apply', validParams())
    expect(missing.success).toBe(false)
    expect(String(missing.summary)).toMatch(/does not exist/)

    statImpl.fn = () => ({ isFile: () => false })
    const notAFile = await handleShellOp('app_update_apply', validParams())
    expect(notAFile.success).toBe(false)
    expect(String(notAFile.summary)).toMatch(/not a regular file/)
  })
})

describe('app_update_apply — archive-name and version-monotonicity gates', () => {
  beforeEach(() => { winPortable.value = true })

  it('rejects an archive whose name does not embed the declared version', async () => {
    const response = await handleShellOp('app_update_apply', validParams({
      filePath: `${DL}/iFlow-4.0.8-win32-x64-portable.zip`,
    }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/does not match the expected portable package name/)
  })

  it('accepts either Windows portable asset spelling (win32-x64 CI name and §5.2 win-x64)', async () => {
    for (const name of ['iFlow-4.0.9-win32-x64-portable.zip', 'iFlow-4.0.9-win-x64-portable.zip']) {
      const response = await handleShellOp('app_update_apply', validParams({ filePath: `${DL}/${name}` }))
      expect(response.success, name).toBe(true)
      // Each acceptance arms a real handover (and latches busy) — release so the next spelling
      // exercises the name gate instead of the busy gate.
      releaseUpdateJobBusy('fleet-apply')
      vi.clearAllMocks()
    }
  })

  it('rejects downgrades and same-version pushes (never a downgrade)', async () => {
    for (const version of ['4.0.8', '4.0.7']) {
      const response = await handleShellOp('app_update_apply', validParams({
        version,
        filePath: `${DL}/iFlow-${version}-win32-x64-portable.zip`,
      }))
      expect(response.success, version).toBe(false)
      expect(String(response.summary), version).toMatch(/not newer/)
    }
    expect(extractLocalPortableZip).not.toHaveBeenCalled()
  })
})

describe('app_update_apply — sha256 re-verification', () => {
  beforeEach(() => { winPortable.value = true })

  it('refuses when the streamed digest does not match the declared one (trust no one)', async () => {
    const wrongDigest = createHash('sha256').update(Buffer.alloc(16, 0x01)).digest('hex')
    const response = await handleShellOp('app_update_apply', validParams({ sha256: wrongDigest }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/sha256 mismatch/)
    expect(extractLocalPortableZip).not.toHaveBeenCalled()
    expect(isUpdateJobBusy()).toBe(false) // refusal released the latch
  })
})

describe('app_update_apply — acceptance (Windows portable)', () => {
  beforeEach(() => { winPortable.value = true })

  it('arms the replace script, acks, and only then pre-copies/releases/quits', async () => {
    // Gate the pre-copy so the test can prove the ack does NOT wait for the handover.
    let releasePreCopy!: () => void
    preCopyPortable.mockImplementationOnce(
      () => new Promise((resolve) => { releasePreCopy = resolve }),
    )

    const response = await handleShellOp('app_update_apply', validParams())

    expect(response.success).toBe(true)
    expect(response.version).toBe('4.0.9')
    expect(String(response.summary)).toMatch(/armed/)
    // The verified local archive is staged through the shared pipeline, then armed.
    expect(extractLocalPortableZip).toHaveBeenCalledWith(ARCHIVE)
    expect(armPortableUpdate).toHaveBeenCalledWith('/home/u/.fengyu/update-staging-fleet/extracted')
    // The continuation starts on a macrotask after the ack — wait for the pre-copy to begin,
    // then prove the release/quit are still gated behind it.
    await vi.waitFor(() => expect(preCopyPortable).toHaveBeenCalledOnce())
    expect(releasePortableUpdate).not.toHaveBeenCalled()
    expect(quitForReplaceScript).not.toHaveBeenCalled()

    releasePreCopy()
    await vi.waitFor(() => expect(quitForReplaceScript).toHaveBeenCalledOnce())
    expect(releasePortableUpdate).toHaveBeenCalledOnce()
    const copyOrder = (preCopyPortable as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const releaseOrder = (releasePortableUpdate as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const quitOrder = (quitForReplaceScript as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    expect(copyOrder).toBeLessThan(releaseOrder)
    expect(releaseOrder).toBeLessThan(quitOrder)
  })

  it('keeps the busy latch after acceptance (the app is handing over)', async () => {
    await handleShellOp('app_update_apply', validParams())
    expect(isUpdateJobBusy()).toBe(true)
    const second = await handleShellOp('app_update_apply', validParams())
    expect(second.success).toBe(false)
    expect(String(second.summary)).toMatch(/busy/)
    expect(extractLocalPortableZip).toHaveBeenCalledTimes(1)
  })

  it('keeps the busy latch when the apply continuation fails before the go-file (no second pipeline)', async () => {
    preCopyPortable.mockRejectedValueOnce(new Error('staging vanished'))
    await handleShellOp('app_update_apply', validParams())
    // The replace script is already armed at that point and self-heals after ~10 min — the
    // latch must stay so nothing else can arm a second pipeline over it.
    await vi.waitFor(() => expect(quitForReplaceScript).not.toHaveBeenCalled())
    expect(isUpdateJobBusy()).toBe(true)
  })
})

describe('app_update_apply — acceptance (Linux/UOS portable)', () => {
  beforeEach(() => {
    linuxPortable.value = true
  })

  it('arms the sh replace script for the UOS archive and releases/quits after the ack', async () => {
    const linuxArchive = `${DL}/iFlow-UOS-4.0.9-linux-x64-portable.zip`
    const response = await handleShellOp('app_update_apply', validParams({ filePath: linuxArchive }))

    expect(response.success).toBe(true)
    expect(extractLocalLinuxPortableZip).toHaveBeenCalledWith(linuxArchive)
    expect(armLinuxPortableUpdate).toHaveBeenCalledWith('/home/u/.fengyu/update-staging-fleet/extracted')
    expect(extractLocalPortableZip).not.toHaveBeenCalled()
    expect(preCopyPortable).not.toHaveBeenCalled() // POSIX needs no live pre-copy
    expect(releaseLinuxPortableUpdate).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(releaseLinuxPortableUpdate).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(quitForReplaceScript).toHaveBeenCalledOnce())
    const releaseOrder = (releaseLinuxPortableUpdate as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const quitOrder = (quitForReplaceScript as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    expect(releaseOrder).toBeLessThan(quitOrder)
  })

  it('rejects an archive whose arch segment does not match the running process', async () => {
    const response = await handleShellOp('app_update_apply', validParams({
      filePath: `${DL}/iFlow-UOS-4.0.9-linux-arm64-portable.zip`,
    }))
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/does not match the expected portable package name/)
  })
})

describe('unknown shell op', () => {
  it('answers with a failure envelope instead of throwing', async () => {
    const response = await handleShellOp('app_reinstall', {})
    expect(response.success).toBe(false)
    expect(String(response.summary)).toMatch(/unknown shell op/)
  })
})
