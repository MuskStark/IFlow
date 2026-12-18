import { describe, it, expect, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * Functional test for the CI zip-assembly script (`scripts/package-uos-portable.sh`).
 *
 * Runs the script for real against a fake `linux-unpacked` tree in a temp dir and pins the
 * contract the workflows depend on: the artifact name, the installer shipped at the archive
 * root, the .sha256 sidecar, and — the reason this script exists — executable bits preserved
 * INSIDE the zip (fengyu-desktop / resources/jre/bin/java / install.sh 0755, chrome-sandbox
 * non-setuid). Requires `zip`/`unzip` on PATH (present on macOS dev hosts and ubuntu runners).
 */

const run = promisify(execFile)
const SCRIPT = join(__dirname, '..', 'scripts', 'package-uos-portable.sh')

const roots: string[] = []
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeUnpackedTree(root: string): string {
  const tree = join(root, 'linux-unpacked')
  mkdirSync(join(tree, 'resources/binaries'), { recursive: true })
  mkdirSync(join(tree, 'resources/jre/bin'), { recursive: true })
  mkdirSync(join(tree, 'resources/plugins'), { recursive: true })
  writeFileSync(join(tree, 'fengyu-desktop'), 'elf-bytes')
  chmodSync(join(tree, 'fengyu-desktop'), 0o644) // the script must FIX this to 0755
  writeFileSync(join(tree, 'resources/app.asar'), 'asar')
  writeFileSync(join(tree, 'resources/binaries/FengYu.jar'), 'jar')
  writeFileSync(join(tree, 'resources/jre/bin/java'), 'launcher')
  chmodSync(join(tree, 'resources/jre/bin/java'), 0o644) // …and this
  writeFileSync(join(tree, 'resources/plugins/com.example.fan.plugin-markdown-4.0.7.fyp'), 'fyp')
  writeFileSync(join(tree, 'chrome-sandbox'), 'sandbox')
  chmodSync(join(tree, 'chrome-sandbox'), 0o4755) // setuid fixture — must come out 0755
  writeFileSync(join(tree, 'resources/icon.png'), 'png')
  return tree
}

/** unzip -Z (zipinfo mode) line for one member: first field is the stored mode. */
async function zipInfoLine(zipPath: string, member: string): Promise<string> {
  const out = await run('unzip', ['-Z', zipPath, member])
  return out.stdout.split('\n').find((l) => l.includes(member)) ?? ''
}

describe('package-uos-portable.sh', () => {
  it('assembles the zip + sidecar, fixes modes, and preserves them inside the archive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'iflow-pkg-'))
    roots.push(root)
    const tree = makeUnpackedTree(root)
    const outDir = join(root, 'out')

    // Pin the artifact arch: the script names the zip after the BUILD machine (`uname -m`)
    // unless IFLOW_PORTABLE_ARCH overrides it — this suite must assert the x64 name on any host.
    const out = await run(SCRIPT, [tree, outDir, '4.0.7'], { env: { ...process.env, IFLOW_PORTABLE_ARCH: 'x64' } })
    const zipPath = join(outDir, 'iFlow-UOS-4.0.7-linux-x64-portable.zip')

    expect(out.stdout).toContain('portable zip assembled')
    expect(existsSync(zipPath)).toBe(true)
    const sidecar = readFileSync(`${zipPath}.sha256`, 'utf8')
    expect(sidecar).toMatch(/^[0-9a-f]{64}  iFlow-UOS-4\.0\.7-linux-x64-portable\.zip\n$/)

    // Mode assertions the CI gate performs — executed here against the real zip.
    for (const member of ['fengyu-desktop', 'resources/jre/bin/java', 'install.sh']) {
      expect(await zipInfoLine(zipPath, member)).toMatch(/^-rwxr-xr-x/)
    }
    // chrome-sandbox present but NOT setuid.
    expect(await zipInfoLine(zipPath, 'chrome-sandbox')).toMatch(/^-rwxr-xr-x/)
    // The installer was copied to the archive root from the script's own directory.
    expect(existsSync(join(tree, 'install.sh'))).toBe(true)
    expect(readFileSync(join(tree, 'install.sh'), 'utf8')).toBe(readFileSync(
      join(__dirname, '..', 'scripts', 'install.sh'), 'utf8',
    ))
  })

  it('names the artifact after IFLOW_PORTABLE_ARCH (an arm64 build gets the arm64 name)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'iflow-pkg-'))
    roots.push(root)
    const tree = makeUnpackedTree(root)
    const outDir = join(root, 'out')

    const out = await run(SCRIPT, [tree, outDir, '4.1.0'], { env: { ...process.env, IFLOW_PORTABLE_ARCH: 'arm64' } })
    const zipPath = join(outDir, 'iFlow-UOS-4.1.0-linux-arm64-portable.zip')
    expect(out.stdout).toContain('portable zip assembled')
    expect(existsSync(zipPath)).toBe(true)
    expect(readFileSync(`${zipPath}.sha256`, 'utf8')).toMatch(
      /^[0-9a-f]{64}  iFlow-UOS-4\.1\.0-linux-arm64-portable\.zip\n$/,
    )
  })

  it('refuses an unknown IFLOW_PORTABLE_ARCH instead of naming the artifact dishonestly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'iflow-pkg-'))
    roots.push(root)
    const tree = makeUnpackedTree(root)
    await expect(
      run(SCRIPT, [tree, join(root, 'out'), '4.0.7'], { env: { ...process.env, IFLOW_PORTABLE_ARCH: 'riscv' } }),
    ).rejects.toThrow(/IFLOW_PORTABLE_ARCH must be x64 or arm64/)
  })

  it('fails loudly when the staged tree is incomplete', async () => {
    const root = mkdtempSync(join(tmpdir(), 'iflow-pkg-'))
    roots.push(root)
    const tree = join(root, 'linux-unpacked')
    mkdirSync(tree, { recursive: true })
    writeFileSync(join(tree, 'fengyu-desktop'), 'elf-bytes')

    await expect(run(SCRIPT, [tree, join(root, 'out'), '4.0.7'])).rejects.toThrow(/missing|\.fyp/)
  })
})
