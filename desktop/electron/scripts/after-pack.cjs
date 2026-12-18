const { rm, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

const PORTABLE_MARKER = 'fengyu-portable-zip'
const LINUX_PORTABLE_MARKER = 'fengyu-linux-portable'

/**
 * Add target-specific runtime markers to portable packages.
 *
 * Windows: electron-builder writes app-update.yml into the shared appOutDir whenever the target
 * set contains NSIS. That makes app-update.yml unusable for distinguishing the extract-and-run
 * ZIP from an installed NSIS build. Release workflows therefore build NSIS and ZIP in separate
 * passes and set FENGYU_WINDOWS_PORTABLE_ZIP=1 only for the ZIP pass.
 *
 * Linux (UOS portable): the `dir` target tree is zipped into the user-mode portable archive.
 * FENGYU_LINUX_PORTABLE_ZIP=1 marks that tree so src/updater/linux-portable-updater.ts can
 * detect it (a deb install carries electron-builder's `package-type` file instead, and an
 * AppImage sets APPIMAGE in the environment — neither may look portable).
 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName === 'win32') {
    const marker = join(context.appOutDir, 'resources', PORTABLE_MARKER)
    if (process.env.FENGYU_WINDOWS_PORTABLE_ZIP === '1') {
      await writeFile(marker, 'portable-zip\n', 'utf8')
    } else {
      await rm(marker, { force: true })
    }
    return
  }
  if (context.electronPlatformName === 'linux') {
    const marker = join(context.appOutDir, 'resources', LINUX_PORTABLE_MARKER)
    if (process.env.FENGYU_LINUX_PORTABLE_ZIP === '1') {
      await writeFile(marker, 'linux-portable\n', 'utf8')
    } else {
      await rm(marker, { force: true })
    }
  }
}
