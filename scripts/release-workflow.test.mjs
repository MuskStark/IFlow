import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validateManifestObject } from '../toolchain/cli/src/manifest.mjs'

const workflow = readFileSync(new URL('../.github/workflows/fengyu-release.yml', import.meta.url), 'utf8')
const uosWorkflow = readFileSync(new URL('../.github/workflows/uos-x64-build.yml', import.meta.url), 'utf8')
const builderConfig = readFileSync(new URL('../desktop/electron/electron-builder.yml', import.meta.url), 'utf8')
const jreBuilderConfig = readFileSync(new URL('../desktop/electron/electron-builder.jre.yml', import.meta.url), 'utf8')
const uosBuilderConfig = readFileSync(new URL('../desktop/electron/electron-builder.uos.yml', import.meta.url), 'utf8')
const uosDebPostInstall = readFileSync(new URL('../desktop/electron/scripts/uos-deb-postinstall.sh', import.meta.url), 'utf8')
const afterPackScript = readFileSync(new URL('../desktop/electron/scripts/after-pack.cjs', import.meta.url), 'utf8')
const packageUosPortable = readFileSync(new URL('../desktop/electron/scripts/package-uos-portable.sh', import.meta.url), 'utf8')
const windowsPortableWorkflow = readFileSync(new URL('../.github/workflows/windows-portable-build.yml', import.meta.url), 'utf8')
const windowsPortableBuildRuntime = windowsPortableWorkflow.slice(
  windowsPortableWorkflow.indexOf('\n  build-runtime:'),
  windowsPortableWorkflow.indexOf('\n  windows-desktop:'),
)
const signOfficialPlugins = readFileSync(new URL('./sign-official-plugins.sh', import.meta.url), 'utf8')
const signReleasePackage = readFileSync(new URL('./sign-release-package.sh', import.meta.url), 'utf8')
const installSh = readFileSync(new URL('../desktop/electron/scripts/install.sh', import.meta.url), 'utf8')
const rootPom = readFileSync(new URL('../pom.xml', import.meta.url), 'utf8')
const mavenConfig = readFileSync(new URL('../.mvn/maven.config', import.meta.url), 'utf8')
const desktopJob = workflow.slice(
  workflow.indexOf('\n  desktop:'),
  workflow.indexOf('\n  release:'),
)
const buildRuntimeJob = workflow.slice(
  workflow.indexOf('\n  build-runtime:'),
  workflow.indexOf('\n  web:'),
)
const webJob = workflow.slice(
  workflow.indexOf('\n  web:'),
  workflow.indexOf('\n  desktop:'),
)
const releaseJob = workflow.slice(workflow.indexOf('\n  release:'))
const packageWebRelease = readFileSync(new URL('./package-web-release.sh', import.meta.url), 'utf8')
const testWebRelease = readFileSync(new URL('./test-web-release.sh', import.meta.url), 'utf8')
const e2eSmoke = readFileSync(new URL('./e2e-smoke.sh', import.meta.url), 'utf8')

test('uses the runner-provided GITHUB_OUTPUT file', () => {
  assert.doesNotMatch(workflow, /^\s+GITHUB_OUTPUT:/m)
})

test('runs release contract tests in the shared runtime job', () => {
  assert.match(
    workflow,
    /node --test scripts\/resolve-release-version\.test\.mjs scripts\/release-workflow\.test\.mjs scripts\/node-version\.test\.mjs/,
  )
})

test('installs toolchain/cli dependencies before building plugins', () => {
  // Yarn 4 (via corepack) installs the toolchain; the pinned release lives in package.json.
  assert.match(workflow, /- name: Enable corepack \(pinned Yarn 4 for toolchain \+ plugins\)\s+run: corepack enable/)
  assert.match(
    workflow,
    /- name: Install toolchain\/cli deps\s+run: yarn install --immutable\s+working-directory: toolchain\/cli/,
  )
})

test('builds @infinia/plugin-ui dist before packaging official plugins', () => {
  // Official plugins depend on @infinia/plugin-ui via a `file:` link to toolchain/ui, whose
  // package entry resolves to ./dist/index.js. dist/ is gitignored and absent from a fresh
  // checkout, so build-runtime must build the library before the plugin builds install +
  // bundle it — otherwise vite/vitest fail to resolve the package (see beta.3 build-runtime).
  const uiBuild = buildRuntimeJob.indexOf('working-directory: toolchain/ui')
  const pluginBuild = buildRuntimeJob.indexOf('Build official plugins')
  assert.notEqual(uiBuild, -1, 'build-runtime must build @infinia/plugin-ui (toolchain/ui)')
  assert.notEqual(pluginBuild, -1, 'build-runtime must build the official plugins')
  assert.ok(uiBuild < pluginBuild, '@infinia/plugin-ui must be built before plugins are packaged')
})

test('installs the Java plugin toolchain (sdk + devkit) before packaging official plugins', () => {
  // Plugin workers depend on fengyu-plugin-sdk + fengyu-plugin-devkit (independently versioned,
  // never published to Maven Central). build-runtime must install them to ~/.m2 before the
  // plugin worker builds resolve them, or Maven fails with "Could not find artifact" (beta.3).
  const install = buildRuntimeJob.indexOf('toolchain/sdk-java,toolchain/devkit-java')
  const pluginBuild = buildRuntimeJob.indexOf('Build official plugins')
  assert.notEqual(install, -1, 'build-runtime must install toolchain/sdk-java + devkit-java')
  assert.notEqual(pluginBuild, -1, 'build-runtime must build the official plugins')
  assert.ok(install < pluginBuild, 'sdk + devkit must be installed before plugins are packaged')
})

test('installs toolchain/dev deps before building plugins (ui-src link: portals)', () => {
  // Plugin ui-src builds portal @infinia/plugin-dev via a Yarn link: into toolchain/dev,
  // whose committed dist runtime-imports @infinia/plugin-sdk and vite — resolved from
  // toolchain/dev's own node_modules through the portal symlink's real path. Before the
  // Yarn migration the ui-src deps were npm file:-copies (self-contained), so no workflow
  // installed toolchain/dev; every plugin vite config then dies with
  // ERR_MODULE_NOT_FOUND (2026-08-17 windows-portable run 31986878462).
  const devInstall = buildRuntimeJob.indexOf("working-directory: toolchain/dev")
  const pluginBuild = buildRuntimeJob.indexOf('Build official plugins')
  assert.notEqual(devInstall, -1, 'build-runtime must install toolchain/dev deps')
  assert.ok(devInstall < pluginBuild, 'toolchain/dev must be installed before plugins are packaged')
})

test('enables corepack before setup-node runs its yarn cache probe', () => {
  // The runner images' global yarn is bare 1.22.22 (since 2026-08-16) and refuses to run in
  // a project whose package.json pins "packageManager". setup-node's `cache: yarn` probe
  // runs bare `yarn` inside each cache-dependency-path directory BEFORE any later
  // `corepack enable` step, so corepack must come first in every job that enables the
  // yarn cache (windows cannot be fixed this way — the desktop job disables the cache
  // there instead).
  for (const job of [buildRuntimeJob, desktopJob]) {
    const corepack = job.indexOf('corepack enable')
    // Plain `cache: yarn` (build-runtime) or the Windows-conditional cache
    // expression (desktop matrix) both trigger the probe inside setup-node.
    // Anchored to the line-start YAML attribute so explanatory comments
    // mentioning "cache: yarn" don't match.
    const cacheProbe = job.search(/^\s+cache: (\$\{\{|yarn)/m)
    assert.notEqual(cacheProbe, -1, 'job must set up the yarn cache')
    assert.notEqual(corepack, -1, 'job enabling the yarn cache must run corepack enable')
    assert.ok(corepack < cacheProbe, 'corepack enable must precede setup-node (cache: yarn)')
  }
})

test('builds Maven artifacts with the full release version', () => {
  assert.match(workflow, /\.\/mvnw -am test package -Drevision="\$VERSION"/)
  assert.doesNotMatch(workflow, /\.\/mvnw -am test package -Drevision="\$APP_VERSION"/)
})

test('Maven wrapper default revision matches the application version', () => {
  const appVersion = rootPom.match(/<revision>([^<]+)<\/revision>/)?.[1]
  assert.ok(appVersion, 'root pom.xml must declare the application revision')
  assert.match(mavenConfig, new RegExp(`^-Drevision=${appVersion}$`, 'm'))
})

test('electron-builder targets NSIS + extract-and-run ZIP on Windows, DMG arm64 on macOS, AppImage + deb on Linux', () => {
  // Windows ships an installer plus a ZIP whose contents run directly after extraction.
  assert.match(builderConfig, /win:\s*\n\s*target:\s*\n\s*-\s+target:\s*nsis/)
  assert.match(builderConfig, /-\s+target:\s*zip/)
  assert.doesNotMatch(builderConfig, /-\s+target:\s*portable/)
  assert.match(jreBuilderConfig, /win:\s*\n\s*target:\s*\n\s*-\s+target:\s*nsis/)
  assert.match(jreBuilderConfig, /-\s+target:\s*zip/)
  assert.doesNotMatch(jreBuilderConfig, /-\s+target:\s*portable/)
  // macOS: arm64 only (no x64). Ships BOTH dmg (first-time install) and zip
  // (REQUIRED by electron-updater for in-place auto-update — dmg can't be used for updates).
  // The dmg/zip target lines may carry explanatory comments above them.
  assert.match(builderConfig, /mac:\s*\n\s*target:\s*\n(?:\s*#[^\n]*\n)*\s*-\s+target:\s*dmg\s*\n\s*arch:\s*\[arm64\]/)
  assert.match(builderConfig, /-\s+target:\s*zip\s*\n\s*arch:\s*\[arm64\]/)
  // Linux: AppImage (single-file) + deb (Debian/Ubuntu package).
  assert.match(builderConfig, /linux:\s*\n\s*target:\s*\n\s*-\s+target:\s*AppImage/)
  assert.match(builderConfig, /-\s+target:\s*deb/)
})

test('Windows release builds mark only the dedicated portable ZIP pass', () => {
  assert.match(builderConfig, /afterPack:\s*scripts\/after-pack\.cjs/)
  assert.match(jreBuilderConfig, /afterPack:\s*scripts\/after-pack\.cjs/)
  assert.match(desktopJob, /electron-builder --win nsis[^\n]*dist-electron-lite/)
  assert.match(desktopJob, /FENGYU_WINDOWS_PORTABLE_ZIP=1 npx electron-builder --win zip[^\n]*dist-electron-lite/)
  assert.match(desktopJob, /electron-builder --win nsis[^\n]*electron-builder\.jre\.yml/)
  assert.match(desktopJob, /FENGYU_WINDOWS_PORTABLE_ZIP=1 npx electron-builder --win zip[^\n]*electron-builder\.jre\.yml/)
})

test('artifact names include version + platform + arch', () => {
  // Top-level uniform scheme: <product>-<version>-<platform>-<arch>.<ext>
  assert.match(builderConfig, /artifactName: \$\{productName\}-\$\{version\}-\$\{platform\}-\$\{arch\}\.\$\{ext\}/)
  // Windows disambiguates installer vs portable ZIP with a form suffix.
  assert.match(builderConfig, /nsis:[\s\S]*?artifactName: \$\{productName\}-\$\{version\}-\$\{platform\}-\$\{arch\}-setup\.\$\{ext\}/)
  assert.match(builderConfig, /win:[\s\S]*?artifactName: \$\{productName\}-\$\{version\}-\$\{platform\}-\$\{arch\}-portable\.\$\{ext\}/)
  assert.match(jreBuilderConfig, /win:[\s\S]*?artifactName: \$\{productName\}-\$\{version\}-\$\{platform\}-\$\{arch\}-portable\.\$\{ext\}/)
})

test('UOS variant bakes fengyu.uos, bundles the JRE, and stays Linux-only', () => {
  // The UOS artifact is the no-sandbox build: its package metadata must carry fengyu.uos so the
  // main process (src/desktop/uos.ts) switches to no-sandbox launch mode, and it must bundle
  // the jlink JRE (UOS targets cannot assume a system Java 21). Linux targets only — it is
  // built with --linux and must never grow win/mac targets.
  assert.match(uosBuilderConfig, /productName: iFlow-UOS/)
  assert.match(uosBuilderConfig, /uos: true/)
  assert.match(uosBuilderConfig, /from: resources\/jre/)
  assert.match(uosBuilderConfig, /from: resources\/binaries\/FengYu\.jar/)
  assert.match(uosBuilderConfig, /linux:\s*\n\s*target:\s*\n\s*-\s+target:\s+AppImage/)
  assert.match(uosBuilderConfig, /-\s+target:\s+deb/)
  assert.doesNotMatch(uosBuilderConfig, /win:|mac:|nsis:/)
})

test('UOS launch entries pass --no-sandbox on the real Electron argv and overwrite the menu shortcut', () => {
  // The JS-side appendSwitch alone proved unreliable on UOS (Chromium reads sandbox decisions
  // from the process argv before the JS-added switch applies), so the packaged launch entries
  // must carry the switch themselves: linux.executableArgs lands it verbatim in the deb's
  // /usr/share/applications/fengyu-desktop.desktop Exec line and pins the AppImage desktop entry.
  assert.match(uosBuilderConfig, /linux:[\s\S]*?executableArgs:\s*\n\s*-\s+--no-sandbox/)
  // A deb upgrade dpkg-overwrites the arg-less shortcut earlier builds installed (same desktop
  // file name); the postinst refreshes the desktop database so menus serve the new entry at
  // once even on minimal UOS installs without the desktop-file-utils dpkg trigger.
  assert.match(uosBuilderConfig, /deb:\s*\n\s*afterInstall: scripts\/uos-deb-postinstall\.sh/)
  assert.match(uosDebPostInstall, /update-desktop-database/)
})

test('desktop job builds the UOS variant on Linux after the jlink JRE exists', () => {
  assert.match(desktopJob, /- name: Build Electron bundle \(UOS\)\s+if: runner\.os == 'Linux'\s+working-directory: desktop\/electron\s+shell: bash\s+run: npx electron-builder --linux --publish never --config electron-builder\.uos\.yml/)
  const jlink = desktopJob.indexOf('- name: Generate jlink JRE')
  const uos = desktopJob.indexOf('- name: Build Electron bundle (UOS)')
  assert.notEqual(jlink, -1, 'desktop job must generate the jlink JRE')
  assert.notEqual(uos, -1, 'desktop job must build the UOS bundle')
  assert.ok(jlink < uos, 'the UOS bundle needs the jlink JRE staged at resources/jre')
  assert.match(desktopJob, /desktop\/dist-electron-uos\/\*\*/)
})

test('UOS portable pass builds a separate dir target marked by FENGYU_LINUX_PORTABLE_ZIP', () => {
  // Both CI entry points (the manual UOS build and the release desktop job) must produce the
  // user-directory portable zip the same way: a `dir` pass into a SEPARATE output dir so the
  // AppImage/deb artifacts are untouched, with FENGYU_LINUX_PORTABLE_ZIP=1 so after-pack.cjs
  // marks ONLY that tree (the marker is the in-app updater's portable detection). The env var
  // and the dir invocation must sit in the SAME step (bounded match) — a marker that leaks
  // into the AppImage/deb pass would put the portable marker into root-owned packages.
  for (const [name, text] of [['uos-x64-build.yml', uosWorkflow], ['fengyu-release.yml desktop job', desktopJob]]) {
    assert.match(
      text,
      /FENGYU_LINUX_PORTABLE_ZIP: '1'[\s\S]{0,300}?electron-builder --linux dir[^\n]*--config electron-builder\.uos\.yml --config\.directories\.output=\.\.\/dist-electron-uos-portable/,
      `${name} must build the portable tree with the dir target into the dedicated output dir, marker set in the same step`,
    )
    assert.match(text, /package-uos-portable\.sh/, `${name} must assemble the zip via package-uos-portable.sh`)
  }
  // The release job must upload the portable output dir or the zip never reaches the release
  // (and the in-app updater's GitHub fallback loses its package asset and every digest source:
  // the .zip.sha256 sidecar and the install.sh documented manual install live in that dir).
  assert.match(desktopJob, /desktop\/dist-electron-uos-portable\/\*\*/)
  // Ordering: the portable pass needs the staged JRE + the UOS bundle inputs.
  const jlink = desktopJob.indexOf('- name: Generate jlink JRE')
  const portable = desktopJob.indexOf('- name: Build Electron bundle (UOS portable)')
  assert.notEqual(portable, -1, 'release desktop job must build the UOS portable pass')
  assert.ok(jlink < portable, 'the UOS portable pass needs the jlink JRE staged at resources/jre')
  const uosDebPass = desktopJob.indexOf('- name: Build Electron bundle (UOS)')
  assert.ok(uosDebPass < portable, 'the portable pass follows the AppImage/deb pass')
})

test('after-pack.cjs writes each portable marker only in its dedicated pass', () => {
  // Windows: FENGYU_WINDOWS_PORTABLE_ZIP=1 → resources/fengyu-portable-zip (ZIP pass only;
  // NSIS passes must strip a stale marker). Linux: FENGYU_LINUX_PORTABLE_ZIP=1 →
  // resources/fengyu-linux-portable (dir/zip pass only; the deb pass must not carry it).
  assert.match(afterPackScript, /PORTABLE_MARKER = 'fengyu-portable-zip'/)
  assert.match(afterPackScript, /LINUX_PORTABLE_MARKER = 'fengyu-linux-portable'/)
  assert.match(afterPackScript, /FENGYU_WINDOWS_PORTABLE_ZIP === '1'/)
  assert.match(afterPackScript, /FENGYU_LINUX_PORTABLE_ZIP === '1'/)
  assert.match(afterPackScript, /electronPlatformName === 'linux'/)
})

test('UOS portable zip assembly preserves executable bits and verifies them inside the archive', () => {
  // The portable tree must stay runnable after unzip: zip -y stores modes/symlinks, and the
  // assembly script asserts 0755 INSIDE the finished zip (unzip -Z zipinfo mode) for the
  // three entries a user launch or the in-app replace script depends on. chrome-sandbox must
  // NOT be setuid (every UOS launch entry runs --no-sandbox; non-root UOS forbids SUID).
  assert.match(packageUosPortable, /zip -y -q -r/)
  assert.match(packageUosPortable, /chmod 0755 "\$TREE\/install\.sh" "\$TREE\/fengyu-desktop"/)
  assert.match(packageUosPortable, /chmod 0755 "\$TREE\/chrome-sandbox"/)
  assert.match(packageUosPortable, /resources\/jre\/bin\/\*/)
  assert.match(packageUosPortable, /unzip -Z "\$OUT_DIR\/\$ZIP_NAME" "\$member"/)
  assert.match(packageUosPortable, /grep -q '\^-rwxr-xr-x'/)
  // The artifact name states the arch it was built for (uname -m, or the test/CI override):
  // x64 and arm64 builds must never collect under one arch-blind name.
  assert.match(packageUosPortable, /ARCH_TAG="\$\{IFLOW_PORTABLE_ARCH:-\}"/)
  assert.match(packageUosPortable, /ZIP_NAME="iFlow-UOS-\$\{VERSION\}-linux-\$\{ARCH_TAG\}-portable\.zip"/)
  assert.match(packageUosPortable, /sha256sum "\$ZIP_NAME" > "\$ZIP_NAME\.sha256"/)
  assert.match(packageUosPortable, /cp "\$SCRIPT_DIR\/install\.sh" "\$TREE\/install\.sh"/)
})

test('the UOS portable installer ships in the CI artifact and verifies before it installs', () => {
  // uos-x64-build.yml uploads the zip, its .sha256 sidecar, and a standalone install.sh;
  // SHA256SUMS.txt is regenerated from everything in out/ (so the sidecar is covered twice).
  // The globs carry the built arch (linux-${ARCH}) — an arm64 run must collect its arm64 zip.
  assert.match(uosWorkflow, /cp desktop\/dist-electron-uos-portable\/iFlow-UOS-\*-linux-\$\{ARCH\}-portable\.zip out\//)
  assert.match(uosWorkflow, /cp desktop\/dist-electron-uos-portable\/iFlow-UOS-\*-linux-\$\{ARCH\}-portable\.zip\.sha256 out\//)
  assert.match(uosWorkflow, /cp desktop\/electron\/scripts\/install\.sh out\/install\.sh/)
  assert.match(uosWorkflow, /sha256sum \* > SHA256SUMS\.txt/)
  // The zip's root carries the same installer (the archive is self-contained).
  assert.match(packageUosPortable, /cp "\$SCRIPT_DIR\/install\.sh" "\$TREE\/install\.sh"/)
})

test('the release publishes what the installer and the portable updater consume', () => {
  // The release job must collect the portable zip's .sha256 sidecar and the standalone
  // install.sh (the body documents "unzip beside the archive, then run bash install.sh", and
  // install.sh refuses to run without the sidecar) — plus publish the digest list under
  // SHA256SUMS.txt, the exact asset name the portable updater's GitHub fallback probes
  // (checksums.txt stays too: it carries the Ed25519 signature surface).
  assert.match(desktopJob, /cp scripts\/install\.sh \.\.\/dist-electron-uos-portable\/install\.sh/)
  assert.match(releaseJob, /-name '\*\.zip\.sha256'/)
  assert.match(releaseJob, /-name 'install\.sh'/)
  assert.match(releaseJob, /cp release-files\/checksums\.txt release-files\/SHA256SUMS\.txt/)
})

test('install.sh is a no-root per-user installer whose launch entry pins --no-sandbox', () => {
  // Per-user desktop integration: the menu entry must carry --no-sandbox on the REAL Exec line
  // (the primary no-sandbox mechanism on UOS), name the app for zh_CN, match the StartupWMClass
  // of the Electron window, and live under the user's XDG data home — never /usr or /opt.
  assert.match(installSh, /Exec="\$TARGET\/fengyu-desktop" --no-sandbox %U/)
  assert.match(installSh, /Name\[zh_CN\]=智流平台/)
  assert.match(installSh, /StartupWMClass=fengyu-desktop/)
  assert.match(installSh, /Categories=Utility;/)
  assert.match(installSh, /applications\/iflow-uos\.desktop/)
  assert.match(installSh, /update-desktop-database/)
  assert.doesNotMatch(installSh, />\s*\/usr\/|>\s*\/opt\/|mkdir -p \/usr|mkdir -p \/opt/)
  // Root refusal + the mandatory checksum gate + the test overrides must all be present.
  assert.match(installSh, /refusing to run as root/)
  assert.match(installSh, /--allow-root/)
  assert.match(installSh, /refusing to install an unverified package/)
  assert.match(installSh, /--skip-verify/)
  assert.match(installSh, /IFLOW_HOME/)
  assert.match(installSh, /IFLOW_XDG_DATA_HOME/)
  assert.match(installSh, /IFLOW_XDG_DATA_DIRS_CACHE/)
  assert.match(installSh, /IFLOW_NO_DPKG/)
  assert.match(installSh, /IFLOW_DPKG_QUERY/)
  assert.match(installSh, /IFLOW_DEB_ROOT/)
  assert.match(installSh, /IFLOW_FAKE_UID/)
  assert.match(installSh, /IFLOW_INSTALL_ALLOW_ANY_OS/)
  // Target guards: a system-dir denylist applies ALWAYS, and a target outside the home dir
  // needs an explicit --allow-system-dir (upgrades/uninstall rm -rf the target).
  assert.match(installSh, /--allow-system-dir/)
  assert.match(installSh, /refusing a system directory target/)
  assert.match(installSh, /outside the home directory/)
  // Arch honesty: the installer accepts only the archive arch matching the machine
  // (x86-64 → linux-x64, aarch64 → linux-arm64) and locates zips arch-agnostically.
  assert.match(installSh, /iFlow-UOS-\*-linux-\*-portable\.zip/)
  assert.match(installSh, /archive arch mismatch/)
  // Rollback contract: keep exactly one previous copy, uninstall keeps ~/.fengyu.
  assert.match(installSh, /\.previous-/)
  assert.match(installSh, /\.fengyu was left untouched|\.fengyu 中的用户数据未被删除/)
})

test('release body documents the UOS no-sandbox artifacts and the portable no-root install', () => {
  assert.match(workflow, /iFlow-UOS-\*-linux-x64\.AppImage/)
  assert.match(workflow, /no-sandbox/)
  assert.match(workflow, /iFlow-UOS-\*-linux-x64-portable\.zip/)
  assert.match(workflow, /install\.sh/)
  assert.match(workflow, /no-root/)
})

test('pre-release copy applies to RCs without mislabeling them as Alpha', () => {
  assert.match(releaseJob, /This is an unsigned pre-release/)
  assert.doesNotMatch(releaseJob, /unsigned[^\n]*Alpha|Alpha[^\n]*builds/)
})

test('release describes ZIP extraction and no longer publishes self-extracting portable executables', () => {
  assert.match(workflow, /\*-win-x64-portable\.zip/)
  assert.match(workflow, /run `iFlow.exe`/)
  assert.doesNotMatch(workflow, /portable\.exe/)
})

test('electron-builder bundles the FengYu jar + plugins as extraResources', () => {
  assert.match(builderConfig, /from: resources\/binaries\/FengYu\.jar/)
  assert.match(builderConfig, /from: resources\/binaries\/plugins/)
})

test('keeps official plugin checksum + signature sidecars through staging and shared artifacts', () => {
  assert.match(buildRuntimeJob, /test -f "\$archive\.sha256"/)
  assert.match(buildRuntimeJob, /test -f "\$archive\.sig\.json"/)
  assert.match(buildRuntimeJob, /cp "\$archive" "\$archive\.sha256" "\$archive\.sig\.json" staging\/plugins\//)
  assert.match(buildRuntimeJob, /staging\/plugins\/\*\.fyp\s+staging\/plugins\/\*\.fyp\.sha256\s+staging\/plugins\/\*\.fyp\.sig\.json/)
  assert.match(windowsPortableBuildRuntime, /cp "\$archive" "\$archive\.sha256" "\$archive\.sig\.json" staging\/plugins\//)
})

test('keeps official plugin checksum + signature sidecars in Web and desktop assembly', () => {
  assert.match(webJob, /cp inputs\/\*\.fyp inputs\/\*\.fyp\.sha256 inputs\/\*\.fyp\.sig\.json out\/plugins\//)
  assert.match(desktopJob, /cp inputs\/\*\.fyp inputs\/\*\.fyp\.sha256 inputs\/\*\.fyp\.sig\.json desktop\/electron\/resources\/binaries\/plugins\//)
  assert.match(packageWebRelease, /OFFICIAL_PLUGINS=\(markdown excel email offlinepython webkiosk\)/)
  assert.match(packageWebRelease, /sha256sum -c/)
  assert.match(packageWebRelease, /shasum -a 256 -c/)
  assert.match(packageWebRelease, /cp "\$\{archives\[0\]\}" "\$\{archives\[0\]\}\.sha256" "\$DEST\/plugins\/"/)
  assert.match(packageWebRelease, /cp "\$\{archives\[0\]\}\.sig\.json" "\$DEST\/plugins\/"/)
  assert.match(testWebRelease, /sha256sum -c/)
  assert.match(testWebRelease, /shasum -a 256 -c/)
})

test('official plugins are publisher-signed after the build in every release pipeline', () => {
  // fleet-protocol.md §5: official .fyp packages ship with the Ed25519 publisher
  // signature; the terminal refuses to install a signed package whose keyId is not
  // anchored. Each release-packing pipeline must decode the PLUGIN_PUBLISHER_KEY_B64
  // secret and run scripts/sign-official-plugins.sh AFTER the plugin builds and BEFORE
  // the sidecars are staged (the sign script refreshes .sha256 after signing).
  const pipelines = [
    ['fengyu-release.yml build-runtime', buildRuntimeJob, 'Stage official .fyp packages'],
    ['windows-portable-build.yml build-runtime', windowsPortableBuildRuntime, 'Stage official .fyp packages'],
    ['uos-x64-build.yml', uosWorkflow, 'Stage runtime resources'],
  ]
  for (const [name, job, stageMarker] of pipelines) {
    const decode = job.indexOf('PLUGIN_PUBLISHER_KEY_B64')
    const sign = job.indexOf('scripts/sign-official-plugins.sh')
    assert.notEqual(decode, -1, `${name} must decode the publisher signing key secret`)
    assert.notEqual(sign, -1, `${name} must run scripts/sign-official-plugins.sh`)
    const build = job.indexOf('Build official plugins')
    assert.ok(build < sign, `${name} must sign AFTER the plugin builds`)
    const stage = job.indexOf(stageMarker)
    assert.ok(sign < stage, `${name} must sign BEFORE the .fyp sidecars are staged`)
    assert.doesNotMatch(job, /PLUGIN_SIGNING[=:]\s*['"]?off/, `${name} must never disable signing`)
  }
})

test('sign-official-plugins.sh signs via fengyu sign and refreshes checksums afterwards', () => {
  // Sidecar ordering contract: the .sha256 sidecar MUST be recomputed AFTER signing —
  // the host seeder verifies it and skips a package whose sidecar does not match the
  // shipped bytes. The signature sidecar <archive>.sig.json is written by
  // `fengyu sign` NEXT TO the archive (the archive bytes themselves are not modified).
  const cli = signOfficialPlugins.indexOf('toolchain/cli/bin/fengyu.mjs')
  const signCall = signOfficialPlugins.indexOf('"$CLI" sign "$archive"')
  const shaRewrite = signOfficialPlugins.indexOf("'%s  %s\\n'")
  assert.notEqual(cli, -1, 'must invoke the repo plugin CLI')
  assert.ok(signCall > cli, 'must call `fengyu sign` on each dist archive')
  assert.ok(shaRewrite > signCall, 'must rewrite the .sha256 sidecar AFTER fengyu sign')
  assert.match(signOfficialPlugins, /PLUGIN_PUBLISHER_KEY:-release\/publisher\/iflow-publisher-2026\.pem/)
  assert.match(signOfficialPlugins, /PLUGIN_PUBLISHER_KEY_ID:-iflow-publisher-2026/)
  assert.match(signOfficialPlugins, /PLUGIN_SIGNING=off/)
  assert.match(signOfficialPlugins, /no official plugin \.fyp archives found/)
})

test('sign-release-package.sh emits the fengyu-sign sidecar format and refreshes the digest', () => {
  // Fleet `app` packages (fleet-protocol.md §5.2) carry the same JSON sidecar shape the
  // plugin signer produces: base64 Ed25519 over the EXACT file bytes + the sha256 hex.
  // `fengyu sign` only accepts .fyp, so this script signs with `openssl pkeyutl -rawin`
  // and must self-verify before writing anything next to the package.
  assert.match(signReleasePackage, /pkeyutl -sign -inkey "\$KEY_PATH" -rawin/)
  assert.match(signReleasePackage, /"algorithm": "Ed25519"/)
  assert.match(signReleasePackage, /"keyId": "%s"/)
  assert.match(signReleasePackage, /"sha256": "%s"/)
  assert.match(signReleasePackage, /"signature": "%s"/)
  assert.match(signReleasePackage, /pkeyutl -verify -pubin -inkey "\$work\/pub\.pem" -rawin/)
  assert.ok(
    signReleasePackage.indexOf('"%s  %s\\n\' "$hash"') !== -1
      || /printf '%s  %s\\n' "\$hash".*\$\{FILE\}\.sha256/.test(signReleasePackage),
    'must rewrite the <file>.sha256 sidecar alongside the signature',
  )
  assert.match(signReleasePackage, /PLUGIN_PUBLISHER_KEY:-release\/publisher\/iflow-publisher-2026\.pem/)
  assert.match(signReleasePackage, /PLUGIN_SIGNING=off/)
})

test('the UOS portable zip is signed as a fleet app package in both CI entry points', () => {
  // Both CI entry points produce iFlow-UOS-<version>-linux-<arch>-portable.zip via
  // package-uos-portable.sh; that zip is the fleet `app` package (§5.2) and must carry
  // the publisher signature next to it when it leaves the builder.
  for (const [name, text] of [['uos-x64-build.yml', uosWorkflow], ['fengyu-release.yml desktop job', desktopJob]]) {
    const decode = text.indexOf('PLUGIN_PUBLISHER_KEY_B64')
    const sign = text.indexOf('scripts/sign-release-package.sh')
    assert.notEqual(decode, -1, `${name} must decode the publisher signing key secret`)
    assert.notEqual(sign, -1, `${name} must sign the portable zip with sign-release-package.sh`)
    const portable = text.indexOf('package-uos-portable.sh')
    assert.ok(portable < sign, `${name} must sign AFTER the portable zip is assembled`)
    assert.match(text, /portable\.zip\.sig\.json|dist-electron-uos-portable\/iFlow-UOS-.*portable\.zip/, `${name} stages the signed zip`)
  }
  assert.match(uosWorkflow, /iFlow-UOS-\*-linux-\$\{ARCH\}-portable\.zip\.sig\.json out\//)
})

test('end-to-end smoke stages official plugin checksum sidecars', () => {
  assert.match(e2eSmoke, /\[ -f "\$fyp\.sha256" \]/)
  assert.match(e2eSmoke, /cp "\$fyp" "\$fyp\.sha256" "\$OFFICIAL_DIR\//)
  assert.match(e2eSmoke, /api\/plugin-db\/provision\/fan\.summer\.email/)
  assert.match(e2eSmoke, /'"provisioned":true'/)
})

test('desktop job builds two variants and runs unit plus launch tests', () => {
  assert.match(desktopJob, /FENGYU_RELEASE_VERSION: \${{ needs\.setup\.outputs\.version }}/)
  assert.match(desktopJob, /- name: Install frontend deps\s+run: corepack yarn install --immutable\s+working-directory: frontend/)
  assert.match(desktopJob, /- name: Install Electron binary\s+run: npx install-electron --no\s+working-directory: desktop\/electron\s+timeout-minutes: 15/)
  assert.match(desktopJob, /- name: Run desktop unit tests\s+run: corepack yarn test\s+working-directory: desktop\/electron/)
  assert.match(desktopJob, /FENGYU_DESKTOP_BUILD: '1'/)
  assert.match(desktopJob, /- name: Verify file-compatible frontend asset paths\s+run: corepack yarn run verify:frontend-dist/)
  // Yarn 4's `yarn run` requires the project's install state (Yarn 1 didn't), so the
  // verify script cannot run before desktop/electron's deps are installed
  // (2026-08-17 windows-portable run 31989356980).
  const desktopInstall = desktopJob.indexOf('- name: Install desktop deps')
  const verify = desktopJob.indexOf('- name: Verify file-compatible frontend asset paths')
  assert.notEqual(desktopInstall, -1, 'desktop job must install desktop deps')
  assert.ok(desktopInstall < verify, 'desktop deps must be installed before verify:frontend-dist')
  assert.match(desktopJob, /xvfb-run -a corepack yarn run test:e2e/)
  // Windows E2E stalls post-launch (see run 30332280958); it is non-blocking so the
  // Windows desktop bundles still ship, while macOS E2E stays gating.
  assert.match(desktopJob, /- name: Run Electron launch E2E\s+if: runner\.os != 'Linux'\s+continue-on-error: \$\{\{ runner\.os == 'Windows' \}\}/)
  assert.match(desktopJob, /FENGYU_JAR: \${{ github\.workspace }}\/desktop\/electron\/resources\/binaries\/FengYu\.jar/)
  assert.match(desktopJob, /Build Electron bundle \(without JRE\)/)
  assert.match(desktopJob, /Build Electron bundle \(with JRE\)/)
  assert.match(desktopJob, /Generate jlink JRE/)
})

test('flattens nested desktop installers before checksums and release upload', () => {
  assert.match(workflow, /find artifacts -type f/)
  assert.match(workflow, /release-files\/\$\(basename "\$file"\)/)
  assert.match(workflow, /files: \|\s+release-files\/\*/)
})

test('schema v1 manifests are rejected — releases ship v2-only, no v1 compat', () => {
  // A release must never accept a legacy schemaVersion:1 manifest. The CLI validator is the
  // gate both `fengyu build` (per-plugin) and the host installer use; pinning it here means a
  // regression that silently re-admits v1 fails the release contract test suite.
  const v1 = {
    schemaVersion: 1, id: 'com.example.legacy', name: 'Legacy', description: 'd',
    version: '1.0.0', author: 'a', icon: 'i', category: 'c', ui: { entry: 'ui/index.html' },
    backend: { command: 'java -jar backend/worker.jar', protocol: 'json-rpc-2.0' },
  }
  const errors = validateManifestObject(v1)
  assert.ok(errors.some((e) => /schemaVersion/i.test(e)),
    `schemaVersion:1 must be rejected, got: ${errors.join('; ')}`)
})

test('schema v2 manifests with v1-only fields (backend.command/protocol) are rejected', () => {
  const v2WithV1Backend = {
    schemaVersion: 2, id: 'com.example.mix', name: 'Mix', description: 'd',
    version: '1.0.0', author: 'a', icon: 'i', category: 'c', ui: { entry: 'ui/index.html' },
    backend: { command: 'java -jar backend/worker.jar', protocol: 'json-rpc-2.0' },
  }
  const errors = validateManifestObject(v2WithV1Backend)
  assert.ok(errors.some((e) => /backend|additional prop/i.test(e)),
    `v2 manifest must reject v1 backend.command/protocol, got: ${errors.join('; ')}`)
})

test('gates runtime packaging on frontend unit tests including Flow regressions', () => {
  const checks = buildRuntimeJob.match(/- name: Run frontend tests \+ typecheck[\s\S]*?working-directory: frontend/)
  assert.ok(checks, 'frontend verification must run in the shared runtime job')
  assert.match(checks[0], /corepack yarn run test:unit/)
  assert.ok(buildRuntimeJob.indexOf(checks[0]) < buildRuntimeJob.indexOf('- name: Build frontend ('),
    'Flow regressions must pass before release assets are built')
})
