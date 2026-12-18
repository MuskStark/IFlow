import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * Functional tests for the user-mode installer (`scripts/install.sh`).
 *
 * The installer is executed for real against FAKE directory trees in per-test temp sandboxes:
 * every home/XDG/dpkg/deb-root path is redirected through the documented test env overrides, so
 * the suite never touches the runner's real $HOME, XDG dirs, or dpkg state. The sandboxed
 * installer needs `IFLOW_INSTALL_ALLOW_ANY_OS=1` because the suite also runs on macOS dev
 * hosts; the OS guard itself gets its own case (skipped on real Linux runners).
 */

const run = promisify(execFile)
const INSTALLER = join(__dirname, '..', 'scripts', 'install.sh')

const roots: string[] = []

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iflow-install-'))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Build a fake portable tree + zip + valid .sha256 sidecar (exactly the CI artifact shape). */
function makePortableZip(sandboxDir: string, version: string, exeMarker: string): { zipPath: string; sidecar: string } {
  const tree = join(sandboxDir, 'dist', `iFlow-UOS-${version}-linux-x64-portable`)
  mkdirSync(join(tree, 'resources/binaries'), { recursive: true })
  mkdirSync(join(tree, 'resources/jre/bin'), { recursive: true })
  mkdirSync(join(tree, 'resources/plugins'), { recursive: true })
  mkdirSync(join(tree, 'locales'), { recursive: true })
  writeFileSync(join(tree, 'fengyu-desktop'), `#!/bin/sh\necho ${exeMarker}\n`)
  chmodSync(join(tree, 'fengyu-desktop'), 0o755)
  writeFileSync(join(tree, 'resources/app.asar'), 'asar-bytes')
  writeFileSync(join(tree, 'resources/binaries/FengYu.jar'), 'jar-bytes')
  writeFileSync(join(tree, 'resources/jre/bin/java'), 'jre-launcher')
  chmodSync(join(tree, 'resources/jre/bin/java'), 0o755)
  writeFileSync(join(tree, 'resources/plugins/com.example.fan.plugin-markdown-4.0.7.fyp'), 'fyp-bytes')
  writeFileSync(join(tree, 'resources/plugins/com.example.fan.plugin-markdown-4.0.7.fyp.sha256'), 'fyp-sha')
  // A 1x1 PNG so the icon copy step has something to copy.
  writeFileSync(
    join(tree, 'resources/icon.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
  )
  // The deb/dir builds ship chrome-sandbox setuid-root; the installer must clear it.
  writeFileSync(join(tree, 'chrome-sandbox'), 'sandbox')
  chmodSync(join(tree, 'chrome-sandbox'), 0o4755)
  // Ship the installer inside the tree root, like scripts/package-uos-portable.sh does.
  writeFileSync(join(tree, 'install.sh'), readFileSync(INSTALLER))
  chmodSync(join(tree, 'install.sh'), 0o755)

  const zipPath = join(sandboxDir, `iFlow-UOS-${version}-linux-x64-portable.zip`)
  execSyncShell(`zip -y -q -r '${zipPath}' .`, tree)
  const sidecar = `${zipPath}.sha256`
  const digest = createHash('sha256').update(readFileSync(zipPath)).digest('hex')
  writeFileSync(sidecar, `${digest}  ${zipPath.split('/').pop()}\n`)
  return { zipPath, sidecar }
}

function execSyncShell(cmd: string, cwd: string): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { execSync } = require('node:child_process') as typeof import('node:child_process')
  execSync(cmd, { cwd, stdio: 'ignore' })
}

/** Sandbox env: every default path is redirected; the runner's real $HOME is never read. */
function installerEnv(sandboxDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    IFLOW_HOME: join(sandboxDir, 'home'),
    IFLOW_NO_DPKG: '1',
    IFLOW_INSTALL_ALLOW_ANY_OS: '1',
    ...extra,
  }
}

const TARGET = (sandboxDir: string) => join(sandboxDir, 'home', 'iFlow')

/** Entries under the sandboxed home (empty when the installer never created it). */
function homeEntries(sandboxDir: string): string[] {
  const home = join(sandboxDir, 'home')
  return existsSync(home) ? readdirSync(home) : []
}

describe('install.sh — fresh install', () => {
  it('installs into $IFLOW_HOME/iFlow, fixes modes, wires the per-user menu entry', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    const out = await run(INSTALLER, ['--zip', zipPath, '--yes'], { env: installerEnv(sb) })

    expect(out.stdout).toContain('installed successfully')
    expect(out.stdout).toContain('安装完成')

    const target = TARGET(sb)
    expect(existsSync(join(target, 'fengyu-desktop'))).toBe(true)
    expect(existsSync(join(target, 'resources/app.asar'))).toBe(true)
    expect(existsSync(join(target, 'resources/binaries/FengYu.jar'))).toBe(true)
    expect(existsSync(join(target, 'resources/jre/bin/java'))).toBe(true)
    // Executables 0755 — including jre/bin/* and the shipped installer.
    const mode = (p: string) => statSync(p).mode & 0o7777
    expect(mode(join(target, 'fengyu-desktop'))).toBe(0o755)
    expect(mode(join(target, 'resources/jre/bin/java'))).toBe(0o755)
    expect(mode(join(target, 'install.sh'))).toBe(0o755)
    // chrome-sandbox left NON-setuid (the 0o4755 from the fixture must be cleared to 0755).
    expect(mode(join(target, 'chrome-sandbox'))).toBe(0o755)

    // Desktop integration for the CURRENT (sandboxed) user only.
    const appsDir = join(sb, 'home', '.local', 'share', 'applications')
    const desktop = readFileSync(join(appsDir, 'iflow-uos.desktop'), 'utf8')
    expect(desktop).toContain('Name=iFlow')
    expect(desktop).toContain('Name[zh_CN]=智流平台')
    expect(desktop).toContain(`Exec="${target}/fengyu-desktop" --no-sandbox %U`)
    expect(desktop).toContain('Categories=Utility;')
    expect(desktop).toContain('StartupWMClass=fengyu-desktop')
    const iconPath = join(sb, 'home', '.local', 'share', 'icons', 'hicolor', '256x256', 'apps', 'iflow-uos.png')
    expect(desktop).toContain(`Icon=${iconPath}`)
    expect(existsSync(iconPath)).toBe(true)
  })

  it('finds the zip next to the script when --zip is omitted', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    // Layout mirrors a user who downloaded the artifact: installer + zip + sidecar side by side.
    const layout = join(sb, 'download')
    mkdirSync(layout, { recursive: true })
    const installerCopy = join(layout, 'install.sh')
    writeFileSync(installerCopy, readFileSync(INSTALLER))
    chmodSync(installerCopy, 0o755)
    const zipName = zipPath.split('/').pop()!
    writeFileSync(join(layout, zipName), readFileSync(zipPath))
    const digest = createHash('sha256').update(readFileSync(join(layout, zipName))).digest('hex')
    writeFileSync(join(layout, `${zipName}.sha256`), `${digest}  ${zipName}\n`)

    const out = await run(installerCopy, ['--yes'], { env: installerEnv(sb) })
    expect(out.stdout).toContain('installed successfully')
    expect(existsSync(join(TARGET(sb), 'fengyu-desktop'))).toBe(true)
  })
})

describe('install.sh — upgrade in place', () => {
  it('re-run keeps exactly ONE previous copy holding the old tree', async () => {
    const sb = sandbox()
    const first = makePortableZip(sb, '4.0.7', 'v407')
    const second = makePortableZip(sb, '4.1.0', 'v410')
    await run(INSTALLER, ['--zip', first.zipPath, '--yes'], { env: installerEnv(sb) })
    await run(INSTALLER, ['--zip', second.zipPath, '--yes'], { env: installerEnv(sb) })

    const target = TARGET(sb)
    expect(readFileSync(join(target, 'fengyu-desktop'), 'utf8')).toContain('v410')
    const prevs = readdirSync(join(sb, 'home')).filter((n) => n.startsWith('iFlow.previous-'))
    expect(prevs.length).toBe(1)
    expect(readFileSync(join(join(sb, 'home'), prevs[0], 'fengyu-desktop'), 'utf8')).toContain('v407')
    // No staging leftovers next to the target.
    expect(homeEntries(sb).filter((n) => n.includes('.install-')).length).toBe(0)
  })

  it('refuses to upgrade interactively without --yes when stdin is not a TTY', async () => {
    const sb = sandbox()
    const first = makePortableZip(sb, '4.0.7', 'v407')
    const second = makePortableZip(sb, '4.1.0', 'v410')
    await run(INSTALLER, ['--zip', first.zipPath, '--yes'], { env: installerEnv(sb) })

    await expect(
      run(INSTALLER, ['--zip', second.zipPath], { env: installerEnv(sb) }),
    ).rejects.toThrow(/--yes/)
  })
})

describe('install.sh — integrity gates', () => {
  it('refuses when the sidecar digest does not match the zip (nothing is modified)', async () => {
    const sb = sandbox()
    const { zipPath, sidecar } = makePortableZip(sb, '4.0.7', 'v407')
    writeFileSync(sidecar, `${'f'.repeat(64)}  ${zipPath.split('/').pop()}\n`)

    await expect(run(INSTALLER, ['--zip', zipPath, '--yes'], { env: installerEnv(sb) })).rejects.toThrow(
      /SHA-256 MISMATCH|校验失败/,
    )
    expect(existsSync(TARGET(sb))).toBe(false)
    // Nothing at all was written: no home tree, no half-installed staging dirs.
    expect(homeEntries(sb).filter((n) => n.includes('.install-')).length).toBe(0)
  })

  it('refuses a MISSING sidecar unless --skip-verify is passed loudly', async () => {
    const sb = sandbox()
    const { zipPath, sidecar } = makePortableZip(sb, '4.0.7', 'v407')
    rmSync(sidecar)

    await expect(run(INSTALLER, ['--zip', zipPath, '--yes'], { env: installerEnv(sb) })).rejects.toThrow(
      /unverified package|未经验证/,
    )
    expect(existsSync(TARGET(sb))).toBe(false)

    const out = await run(INSTALLER, ['--zip', zipPath, '--yes', '--skip-verify'], { env: installerEnv(sb) })
    expect(out.stdout).toContain('UNVERIFIED')
    expect(existsSync(join(TARGET(sb), 'fengyu-desktop'))).toBe(true)
  })

  it('--dry-run verifies the checksum and writes NOTHING', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    const out = await run(INSTALLER, ['--zip', zipPath, '--dry-run'], { env: installerEnv(sb) })

    expect(out.stdout).toContain('Dry run')
    expect(existsSync(TARGET(sb))).toBe(false)
    expect(existsSync(join(sb, 'home', '.local', 'share', 'applications', 'iflow-uos.desktop'))).toBe(false)
    expect(homeEntries(sb).filter((n) => n.includes('.install-')).length).toBe(0)
  })
})

describe('install.sh — uninstall', () => {
  it('removes the install + menu entry + rollback copies but NEVER touches ~/.fengyu', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    await run(INSTALLER, ['--zip', zipPath, '--yes'], { env: installerEnv(sb) })
    // A first install created a rollback copy too; plus a sentinel in the runtime data.
    const fengyu = join(sb, 'home', '.fengyu')
    mkdirSync(fengyu, { recursive: true })
    writeFileSync(join(fengyu, 'database.mv.db'), 'user-data')

    const out = await run(INSTALLER, ['--zip', zipPath, '--uninstall'], { env: installerEnv(sb) })
    expect(out.stdout).toContain('left untouched')
    expect(existsSync(TARGET(sb))).toBe(false)
    expect(existsSync(join(sb, 'home', '.local', 'share', 'applications', 'iflow-uos.desktop'))).toBe(false)
    expect(existsSync(join(sb, 'home', '.local', 'share', 'icons', 'hicolor', '256x256', 'apps', 'iflow-uos.png'))).toBe(false)
    expect(readdirSync(join(sb, 'home')).filter((n) => n.startsWith('iFlow.previous-')).length).toBe(0)
    expect(existsSync(join(fengyu, 'database.mv.db'))).toBe(true)
  })
})

describe('install.sh — guards', () => {
  it('refuses to run as root unless --allow-root (faked uid via IFLOW_FAKE_UID)', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    await expect(
      run(INSTALLER, ['--zip', zipPath, '--yes'], { env: installerEnv(sb, { IFLOW_FAKE_UID: '0' }) }),
    ).rejects.toThrow(/refusing to run as root/)
    expect(existsSync(TARGET(sb))).toBe(false)
  })

  it('prints the deb-coexistence notice when the (faked) dpkg reports an installed deb', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    const fakeDpkg = join(sb, 'fake-dpkg-query')
    writeFileSync(fakeDpkg, '#!/bin/sh\necho "install ok installed"\n')
    chmodSync(fakeDpkg, 0o755)

    const out = await run(INSTALLER, ['--zip', zipPath, '--yes'], {
      env: installerEnv(sb, {
        IFLOW_NO_DPKG: '0',
        IFLOW_DPKG_QUERY: fakeDpkg,
        IFLOW_DEB_ROOT: join(sb, 'empty-opt'),
      }),
    })

    expect(out.stdout).toContain('system-wide (deb) install')
    expect(out.stdout).toContain('sudo dpkg -r fengyu-desktop')
    expect(out.stdout).toContain('sudo apt remove fengyu-desktop')
    expect(out.stdout).toContain('nothing needs migrating')
    expect(out.stdout).toContain('无需迁移')
  })

  it('refuses non-Linux x86-64 hosts unless IFLOW_INSTALL_ALLOW_ANY_OS=1', async () => {
    if (process.platform === 'linux') return // the guard passes on real Linux runners
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    const env = installerEnv(sb)
    delete env.IFLOW_INSTALL_ALLOW_ANY_OS
    await expect(run(INSTALLER, ['--zip', zipPath, '--yes'], { env })).rejects.toThrow(/Linux \(UOS\) x86-64\/arm64/)
    expect(existsSync(TARGET(sb))).toBe(false)
  })

  it('refuses a target OUTSIDE the home directory unless --allow-system-dir is passed', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    const outside = join(sb, 'elsewhere', 'iFlow')

    await expect(
      run(INSTALLER, ['--zip', zipPath, '--yes', '--dir', outside], { env: installerEnv(sb) }),
    ).rejects.toThrow(/outside the home directory/)
    expect(existsSync(outside)).toBe(false)

    // Explicit --dir + --allow-system-dir is the documented override.
    const out = await run(INSTALLER, ['--zip', zipPath, '--yes', '--dir', outside, '--allow-system-dir'], {
      env: installerEnv(sb),
    })
    expect(out.stdout).toContain('installed successfully')
    expect(existsSync(join(outside, 'fengyu-desktop'))).toBe(true)
  })

  it('NEVER accepts a system-directory target, not even with --allow-system-dir', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    await expect(
      run(INSTALLER, ['--zip', zipPath, '--yes', '--dir', '/opt/iFlow', '--allow-system-dir'], { env: installerEnv(sb) }),
    ).rejects.toThrow(/system directory/)
    await expect(
      run(INSTALLER, ['--zip', zipPath, '--yes', '--dir', '/usr/local/iFlow', '--allow-system-dir'], { env: installerEnv(sb) }),
    ).rejects.toThrow(/system directory/)
    await expect(
      run(INSTALLER, ['--zip', zipPath, '--yes', '--dir', '/var/iFlow'], { env: installerEnv(sb) }),
    ).rejects.toThrow(/outside the home directory/)
    expect(existsSync('/opt/iFlow')).toBe(false)
  })

  it('finds an arm64-named portable zip beside the installer (arch-blind glob)', async () => {
    const sb = sandbox()
    const { zipPath } = makePortableZip(sb, '4.0.7', 'v407')
    const layout = join(sb, 'download')
    mkdirSync(layout, { recursive: true })
    const installerCopy = join(layout, 'install.sh')
    writeFileSync(installerCopy, readFileSync(INSTALLER))
    chmodSync(installerCopy, 0o755)
    // Rename the fixture zip to the arm64 artifact name; the glob must still find it.
    const armName = 'iFlow-UOS-4.0.7-linux-arm64-portable.zip'
    writeFileSync(join(layout, armName), readFileSync(zipPath))
    const digest = createHash('sha256').update(readFileSync(join(layout, armName))).digest('hex')
    writeFileSync(join(layout, `${armName}.sha256`), `${digest}  ${armName}\n`)

    const out = await run(installerCopy, ['--yes'], { env: installerEnv(sb) })
    expect(out.stdout).toContain('installed successfully')
    expect(existsSync(join(TARGET(sb), 'fengyu-desktop'))).toBe(true)
  })
})
