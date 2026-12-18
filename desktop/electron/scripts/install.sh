#!/usr/bin/env bash
# =============================================================================
# iFlow UOS portable — user-mode installer (no root required)
# iFlow UOS 便携版 — 用户级安装器（无需 root）
#
# Installs the iFlow-UOS-<version>-linux-x64-portable.zip tree into the user's
# home directory (default: "$HOME/iFlow"), wires per-user desktop integration
# (menu entry + icon), and upgrades in place on re-run. It NEVER writes under
# /usr or /opt and never touches ~/.fengyu (user data is shared across install
# forms and needs no migration).
#
# 将便携包解压安装到用户主目录（默认 "$HOME/iFlow"），并为当前用户注册菜单
# 图标与启动项；重复执行即为原地升级。绝不写 /usr 或 /opt，也不触碰 ~/.fengyu
# （用户数据在各安装形态之间共享，无需迁移）。
#
# Usage / 用法:
#   ./install.sh [--dir <path>] [--zip <path>] [--yes] [--dry-run]
#                [--skip-verify] [--allow-root] [--allow-system-dir] [--uninstall] [--help]
#
# Test overrides (never set these in production; they exist so the installer can
# run against FAKE home trees in CI sandboxes) / 测试专用环境变量:
#   IFLOW_HOME               overrides $HOME for every default path
#   IFLOW_XDG_DATA_HOME      overrides $XDG_DATA_HOME (desktop entry + icon base)
#   IFLOW_XDG_DATA_DIRS_CACHE overrides the directory handed to update-desktop-database
#   IFLOW_NO_DPKG=1          skips the dpkg deb-install detection
#   IFLOW_DPKG_QUERY         replacement for the dpkg-query binary (fake in tests)
#   IFLOW_DEB_ROOT           replacement for /opt/iFlow-UOS in the deb marker check
#   IFLOW_FAKE_UID           replacement for "$(id -u)" (simulates root in tests; a real root
#                            process needs no override, so this cannot weaken the guard)
#   IFLOW_INSTALL_ALLOW_ANY_OS=1 skips the Linux/x86-64 guard
# =============================================================================
set -euo pipefail

# ── defaults / 默认值 ────────────────────────────────────────────────────────
SELF_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
HOME_DIR="${IFLOW_HOME:-${HOME:-}}"
TARGET="${HOME_DIR%/}/iFlow"
ZIP_PATH=""
DRY_RUN=0
UNINSTALL=0
ASSUME_YES=0
SKIP_VERIFY=0
ALLOW_ROOT=0
ALLOW_SYSTEM_DIR=0

# ── bilingual message helper / 双语输出 ──────────────────────────────────────
say() { printf '%s\n' "$*"; }
err() { printf '%s\n' "$*" >&2; }
die() { err "$*"; exit 1; }

usage() {
  cat <<'EOF'
iFlow UOS portable installer / iFlow UOS 便携版安装器

Usage / 用法:
  ./install.sh [options]

Options / 选项:
  --dir <path>    Install target directory (default: $HOME/iFlow)
                  安装目标目录（默认 $HOME/iFlow）
  --zip <path>    Portable zip to install (default: the iFlow-UOS-*.zip next to this script)
                  便携包 zip 路径（默认为本脚本同目录下的 iFlow-UOS-*.zip）
  --yes           Non-interactive: assume yes for prompts / 非交互模式，自动确认
  --dry-run       Show the plan, write nothing / 仅打印计划，不写入任何内容
  --skip-verify   Skip the mandatory SHA-256 verification (UNSAFE) / 跳过强制的 SHA-256 校验（不安全）
  --allow-root    Allow running as root (NOT recommended) / 允许以 root 运行（不建议）
  --allow-system-dir
                  Allow a --dir OUTSIDE the home directory (system-dir denylist still applies)
                  允许 --dir 指向主目录之外（系统目录黑名单仍然生效）
  --uninstall     Remove this user's install + menu entry (keeps ~/.fengyu data)
                  卸载当前用户的安装与菜单项（保留 ~/.fengyu 用户数据）
  --help          Show this help / 显示本帮助
EOF
}

# ── argument parsing / 参数解析 ─────────────────────────────────────────────
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) [ "$#" -ge 2 ] || die "ERROR: --dir requires a path / 错误：--dir 需要一个路径"; TARGET="$2"; shift 2 ;;
    --zip) [ "$#" -ge 2 ] || die "ERROR: --zip requires a path / 错误：--zip 需要一个路径"; ZIP_PATH="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --skip-verify) SKIP_VERIFY=1; shift ;;
    --allow-root) ALLOW_ROOT=1; shift ;;
    --allow-system-dir) ALLOW_SYSTEM_DIR=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "Unknown option / 未知参数: $1"; usage; exit 2 ;;
  esac
done

# ── preflight / 环境预检 ─────────────────────────────────────────────────────
# The installer is meant for the logged-in desktop user; a root run installs into
# root's home and pollutes the sudo context. Refuse unless explicitly overridden.
# 安装器面向登录的桌面用户；root 运行会把内容装进 root 的主目录。除非显式允许，否则拒绝。
if [ "${IFLOW_FAKE_UID:-$(id -u)}" -eq 0 ] && [ "$ALLOW_ROOT" -ne 1 ]; then
  die "ERROR: refusing to run as root — this installer is meant for the logged-in user (use --allow-root to override).
错误：拒绝以 root 运行——本安装器面向登录用户安装（如确需请使用 --allow-root）。"
fi

if [ -z "$HOME_DIR" ]; then
  die "ERROR: cannot determine the home directory (set HOME or IFLOW_HOME).
错误：无法确定主目录（请设置 HOME 或 IFLOW_HOME）。"
fi

# Guard the target against catastrophic values / 防止危险的目标路径
case "$TARGET" in
  ""|"/"|"$HOME_DIR"|"$HOME_DIR/") die "ERROR: unsafe install target '$TARGET' / 错误：安装目标不安全：$TARGET" ;;
esac

# By default the target must live INSIDE the home directory (the user-mode premise of this
# installer) — a target inside the user's own home is always acceptable, whatever OS-level
# prefix it carries (sandboxed test homes legitimately live under the OS temp trees).
# A target OUTSIDE home requires an explicit --dir AND --allow-system-dir, and even then is
# subject to the system-directory denylist below: rm -rf on the target during upgrade/
# uninstall must never be able to touch an OS tree.
# 默认只允许安装到主目录内（用户主目录下的目标始终合法，沙箱测试主目录常位于系统临时树）。
# 主目录之外必须同时显式指定 --dir 与 --allow-system-dir，且仍受系统目录黑名单限制
# （升级/卸载会对目标执行 rm -rf，绝不能波及系统目录）。
IN_HOME=0
case "$TARGET" in
  "$HOME_DIR"|"$HOME_DIR"/*) IN_HOME=1 ;;
esac
# The OS temp root, trailing slash stripped — the denylist's sandbox exemption below.
TEMP_ROOT="${TMPDIR:-/tmp}"
TEMP_ROOT="${TEMP_ROOT%/}"
if [ "$IN_HOME" -ne 1 ]; then
  if [ "$ALLOW_SYSTEM_DIR" -ne 1 ]; then
    die "ERROR: target '$TARGET' is outside the home directory ($HOME_DIR) — pass --dir with --allow-system-dir to override.
错误：安装目标 $TARGET 位于主目录（${HOME_DIR}）之外——如确需请在 --dir 基础上加 --allow-system-dir。"
  fi
  case "$TARGET" in
    # The OS temp scratch tree carries no OS files and hosts the CI test sandboxes — with the
    # explicit flag it stays installable; everything below refuses.
    "$TEMP_ROOT"|"$TEMP_ROOT"/*) ;;
    /usr|/usr/*|/opt|/opt/*|/etc|/etc/*|/bin|/bin/*|/sbin|/sbin/*|\
/lib|/lib/*|/lib32|/lib32/*|/lib64|/lib64/*|/var|/var/*|/boot|/boot/*|\
/dev|/dev/*|/proc|/proc/*|/sys|/sys/*|/srv|/srv/*|/run|/run/*|\
/tmp|/tmp/*|/root|/root/*)
      die "ERROR: refusing a system directory target '$TARGET' / 错误：拒绝系统目录作为安装目标：$TARGET" ;;
  esac
fi

# ── uninstall / 卸载 ─────────────────────────────────────────────────────────
do_uninstall() {
  say "Uninstalling iFlow (user install) ... / 正在卸载 iFlow（用户级安装）……"
  if [ -d "$TARGET" ]; then
    rm -rf "$TARGET"
    say "Removed / 已删除: $TARGET"
  else
    say "Nothing to remove at / 目标不存在，跳过: $TARGET"
  fi
  local data_base="${IFLOW_XDG_DATA_HOME:-${HOME_DIR}/.local/share}"
  rm -f "$data_base/applications/iflow-uos.desktop" "$data_base/icons/hicolor/256x256/apps/iflow-uos.png"
  say "Removed the per-user menu entry and icon. / 已删除当前用户的菜单项与图标。"
  # Rollback copies belong to the uninstall too.
  local prev
  for prev in "$TARGET".previous-*; do
    if [ -d "$prev" ]; then rm -rf "$prev"; fi
  done
  say "NOTE: user data in $HOME_DIR/.fengyu was left untouched (remove it manually if desired).
说明：$HOME_DIR/.fengyu 中的用户数据未被删除（如需清理请手动删除）。"
}

# ── sanity + modes / 完整性检查与权限修正 ─────────────────────────────────────
sanity_check() {
  local stage="$1"
  local f
  for f in \
    "$stage/fengyu-desktop" \
    "$stage/resources/app.asar" \
    "$stage/resources/binaries/FengYu.jar" \
    "$stage/resources/jre/bin/java"
  do
    if [ ! -e "$f" ]; then
      err "ERROR: extracted tree is missing $f / 错误：解压后的目录缺少 $f"
      die "ERROR: the extracted tree failed the sanity check; aborting.
错误：解压后的目录未通过完整性检查，安装中止。"
    fi
  done
  ls "$stage"/resources/plugins/*.fyp >/dev/null 2>&1 || die "ERROR: extracted tree has no resources/plugins/*.fyp
错误：解压后的目录没有 resources/plugins/*.fyp"
}

# Root-level files of an Electron unpacked tree are executables (main binary,
# chrome-sandbox, chrome_crashpad_handler); the bundled JRE's launchers and the
# copied installer must be executable too, and chrome-sandbox must NOT be setuid
# (every UOS launch entry runs --no-sandbox; non-root UOS forbids SUID helpers).
fix_modes() {
  local stage="$1"
  local f
  for f in "$stage"/*; do
    if [ -f "$f" ]; then chmod 0755 "$f"; fi
  done
  for f in "$stage"/resources/jre/bin/*; do
    if [ -f "$f" ]; then chmod 0755 "$f"; fi
  done
  if [ -f "$stage/chrome-sandbox" ]; then chmod 0755 "$stage/chrome-sandbox"; fi
  return 0
}

# Keep exactly ONE rollback copy (delete older ones). $((count-1)) with a plain
# positive `head -n N` instead of GNU's `head -n -1` so the step is portable.
# The inner `|| true` is load-bearing: with `set -o pipefail`, a no-match `ls`
# (exit 2) would poison the whole substitution and `set -e` would abort silently.
keep_latest_previous() {
  local count
  count=$((ls -1d "${TARGET}".previous-* 2>/dev/null || true) | wc -l | tr -d ' ')
  if [ "${count:-0}" -gt 1 ]; then
    local old
    ls -1d "${TARGET}".previous-* | sort | head -n $((count - 1)) | while IFS= read -r old; do
      rm -rf "$old"
    done
  fi
  return 0
}

# ── SHA-256 verification / SHA-256 校验 ─────────────────────────────────────
# The sidecar <zip>.sha256 published next to the artifact is MANDATORY. A bad
# digest or a missing sidecar aborts unless --skip-verify is passed loudly.
# 与产物一同发布的 <zip>.sha256 是强制的：摘要不符或缺少校验文件都会中止安装，
# 除非显式传入 --skip-verify（强烈不建议）。shasum is the macOS fallback so the
# installer can run against fake trees in non-Linux test sandboxes.
verify_zip_sha256() {
  local zip_path="$1"
  local sidecar="$zip_path.sha256"
  if [ ! -f "$sidecar" ]; then
    die "ERROR: checksum sidecar not found: ${sidecar} — refusing to install an unverified package (use --skip-verify only if you fully trust the source).
错误：未找到校验文件 ${sidecar}——拒绝安装未经验证的包（仅在完全信任来源时才使用 --skip-verify）。"
  fi
  local expected_hex
  expected_hex="$(awk '{print $1}' "$sidecar" | head -n 1)"
  if [ "${#expected_hex}" -ne 64 ] || ! printf '%s' "$expected_hex" | grep -Eq '^[0-9a-f]{64}$'; then
    die "ERROR: malformed checksum sidecar (not a SHA-256 hex digest): $sidecar
错误：校验文件不是合法的 SHA-256 摘要：$sidecar"
  fi
  say "Verifying SHA-256 ... / 正在校验 SHA-256……"
  local entry="$expected_hex  $(basename "$zip_path")"
  if command -v sha256sum >/dev/null 2>&1; then
    if ! (cd "$(dirname "$zip_path")" && printf '%s\n' "$entry" | sha256sum -c - >/dev/null 2>&1); then
      die "ERROR: SHA-256 MISMATCH for $zip_path — the package is corrupt or tampered; aborting.
错误：$zip_path 的 SHA-256 校验失败——包已损坏或被篡改，安装中止。"
    fi
  elif command -v shasum >/dev/null 2>&1; then
    if ! (cd "$(dirname "$zip_path")" && printf '%s\n' "$entry" | shasum -a 256 -c - >/dev/null 2>&1); then
      die "ERROR: SHA-256 MISMATCH for $zip_path — the package is corrupt or tampered; aborting.
错误：$zip_path 的 SHA-256 校验失败——包已损坏或被篡改，安装中止。"
    fi
  else
    die "ERROR: no SHA-256 tool available (sha256sum/shasum) — refusing to skip verification.
错误：系统缺少 SHA-256 工具（sha256sum/shasum）——拒绝跳过校验。"
  fi
  say "Checksum OK. / 校验通过。"
}

# ── desktop integration / 桌面集成 ───────────────────────────────────────────
install_desktop_entry() {
  local stage="$1"
  local data_base="${IFLOW_XDG_DATA_HOME:-${HOME_DIR}/.local/share}"
  local apps_dir="$data_base/applications"
  local icon_dir="$data_base/icons/hicolor/256x256/apps"
  mkdir -p "$apps_dir" "$icon_dir"

  # Copy the app icon out of the tree (resources/icon.png) into the user's hicolor set.
  if [ -f "$stage/resources/icon.png" ]; then
    cp -f "$stage/resources/icon.png" "$icon_dir/iflow-uos.png"
  fi

  cat > "$apps_dir/iflow-uos.desktop" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=iFlow
Name[zh_CN]=智流平台
Comment=iFlow desktop platform / iFlow 智流平台
Exec="$TARGET/fengyu-desktop" --no-sandbox %U
Icon=$icon_dir/iflow-uos.png
Categories=Utility;
StartupWMClass=fengyu-desktop
Terminal=false
EOF

  # Refresh the per-user menu cache when the tool exists (best-effort; a missing
  # tool simply means the entry appears after the next login).
  local cache_dir="${IFLOW_XDG_DATA_DIRS_CACHE:-$apps_dir}"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$cache_dir" >/dev/null 2>&1 || true
  fi
  say "Menu entry installed / 菜单项已写入: $apps_dir/iflow-uos.desktop"
}

# ── deb coexistence notice / 与 deb 系统安装共存提示 ──────────────────────────
notice_deb_install() {
  if [ "${IFLOW_NO_DPKG:-0}" = "1" ]; then return 0; fi
  local detected=0
  local dpkg_query="${IFLOW_DPKG_QUERY:-dpkg-query}"
  if command -v "$dpkg_query" >/dev/null 2>&1; then
    if "$dpkg_query" -W -f='${Status}' fengyu-desktop 2>/dev/null | grep -q 'install ok installed'; then
      detected=1
    fi
  fi
  local deb_root="${IFLOW_DEB_ROOT:-/opt/iFlow-UOS}"
  if [ "$detected" -eq 0 ] && [ -e "$deb_root/resources/app.asar" ]; then
    detected=1
  fi
  if [ "$detected" -eq 1 ]; then
    say ""
    say "NOTICE: an old system-wide (deb) install of iFlow was detected.
提示：检测到旧的系统级（deb）安装。"
    say "  - It can be removed with: sudo dpkg -r fengyu-desktop  (or: sudo apt remove fengyu-desktop)
      可用以下命令移除：sudo dpkg -r fengyu-desktop（或 sudo apt remove fengyu-desktop）"
    say "  - User data in ~/.fengyu is shared between both installs; nothing needs migrating.
      ~/.fengyu 中的用户数据为两种安装共享，无需迁移。"
    say "  - The two menu entries will coexist until the old system-wide install is removed.
      在移除旧安装之前，菜单中会出现两个 iFlow 启动项。"
    say ""
  fi
  return 0
}

# ── failure restore / 失败还原 ───────────────────────────────────────────────
restore_on_failure() {
  if [ -n "${PREV_DIR:-}" ] && [ -d "$PREV_DIR" ] && [ ! -d "$TARGET" ]; then
    mv "$PREV_DIR" "$TARGET"
    err "Restored the previous install after a failure. / 失败后已还原旧安装。"
  fi
  if [ -n "${STAGE:-}" ] && [ -d "$STAGE" ]; then
    rm -rf "$STAGE"
  fi
  return 0
}

# ── dispatch: uninstall / 卸载分支 ───────────────────────────────────────────
if [ "$UNINSTALL" -eq 1 ]; then
  do_uninstall
  exit 0
fi

# UOS/Linux only, x86-64 or arm64 (the two arches the CI builds); the env override exists
# for CI sandboxes on other hosts. The machine arch also decides WHICH portable zip this
# installer accepts (checked once the zip is located, below).
# 仅支持 UOS/Linux 的 x86-64 或 arm64（CI 仅构建这两种架构）；测试沙箱可用环境变量跳过。
# 机器架构同时决定接受哪种便携包（定位 zip 后在下方比对）。
if [ "${IFLOW_INSTALL_ALLOW_ANY_OS:-0}" != "1" ]; then
  OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
  ARCH_NAME="$(uname -m 2>/dev/null || echo unknown)"
  if [ "$OS_NAME" != "Linux" ]; then
    die "ERROR: this build targets Linux (UOS) x86-64/arm64 only, found ${OS_NAME}/${ARCH_NAME}.
错误：该构建仅支持 Linux（UOS）x86-64/arm64，当前为 ${OS_NAME}/${ARCH_NAME}。"
  fi
  case "$ARCH_NAME" in
    x86_64) WANT_ARCH="x64" ;;
    aarch64|arm64) WANT_ARCH="arm64" ;;
    *) die "ERROR: unsupported machine arch '${ARCH_NAME}' — this installer supports x86-64/arm64 (UOS) only.
错误：不支持的机器架构 ${ARCH_NAME}——本安装器仅支持 x86-64/arm64（UOS）。" ;;
  esac
fi

# ── locate the zip / 定位便携包 ──────────────────────────────────────────────
if [ -z "$ZIP_PATH" ]; then
  local_candidates=""
  local_candidates="$(ls -1 "$(dirname "$SELF_PATH")"/iFlow-UOS-*-linux-*-portable.zip 2>/dev/null || true)"
  candidate_count="$(printf '%s' "$local_candidates" | grep -c . || true)"
  if [ "$candidate_count" -eq 1 ]; then
    ZIP_PATH="$local_candidates"
  else
    die "ERROR: no unique iFlow-UOS-*.zip found beside the installer — pass --zip <path>.
错误：安装器同目录下未找到唯一的 iFlow-UOS-*.zip，请通过 --zip 指定路径。"
  fi
fi
if [ ! -f "$ZIP_PATH" ]; then
  die "ERROR: zip not found: $ZIP_PATH
错误：找不到 zip 文件：$ZIP_PATH"
fi

# The archive must match the machine arch: an x86-64 machine runs the linux-x64 zip, an
# aarch64 machine the linux-arm64 one — a mismatched zip would mix binary/JRE arches.
# (Skipped under IFLOW_INSTALL_ALLOW_ANY_OS=1, the test seam for non-Linux sandboxes.)
# 压缩包架构必须与机器架构一致（x86-64 → linux-x64，aarch64 → linux-arm64），否则二进制与
# JRE 架构将错配。IFLOW_INSTALL_ALLOW_ANY_OS=1（非 Linux 测试沙箱）时跳过。
if [ "${IFLOW_INSTALL_ALLOW_ANY_OS:-0}" != "1" ]; then
  ZIP_ARCH="unknown"
  case "$(basename "$ZIP_PATH")" in
    iFlow-UOS-*-linux-x64-portable.zip) ZIP_ARCH="x64" ;;
    iFlow-UOS-*-linux-arm64-portable.zip) ZIP_ARCH="arm64" ;;
  esac
  if [ "$ZIP_ARCH" != "$WANT_ARCH" ]; then
    die "ERROR: archive arch mismatch — this machine needs linux-${WANT_ARCH}, got '${ZIP_ARCH}': $(basename "$ZIP_PATH")
错误：压缩包架构不匹配——本机需要 linux-${WANT_ARCH} 包，当前为 ${ZIP_ARCH}：$(basename "$ZIP_PATH")"
  fi
fi

# ── plan / 计划 ──────────────────────────────────────────────────────────────
if [ "$SKIP_VERIFY" -eq 1 ]; then
  say "WARNING: SHA-256 verification skipped — the package integrity is UNVERIFIED.
警告：已跳过 SHA-256 校验——包完整性未经验证。"
else
  verify_zip_sha256 "$ZIP_PATH"
fi

say ""
say "Install plan / 安装计划:"
say "  zip     : $ZIP_PATH"
say "  target  : $TARGET"
say "  menu    : ${IFLOW_XDG_DATA_HOME:-${HOME_DIR}/.local/share}/applications/iflow-uos.desktop"
say ""

# ── dry run / 演练模式 ────────────────────────────────────────────────────────
if [ "$DRY_RUN" -eq 1 ]; then
  say "Dry run: nothing has been written. / 演练模式：未写入任何内容。"
  say "Would extract, sanity-check, fix modes, swap into ${TARGET} (keeping one ${TARGET}.previous-<timestamp> rollback copy), and install the menu entry.
将执行：解压 → 完整性检查 → 修正权限 → 原子换入 ${TARGET}（保留一份 ${TARGET}.previous-<时间戳> 回滚副本）→ 写入菜单项。"
  # Read-only peek at the archive root so the plan reflects real contents. `sed -n 1,12p`
  # reads the whole stream (no early close → no SIGPIPE under pipefail).
  say "Archive root contains / 压缩包根目录包含:"
  unzip -Z1 "$ZIP_PATH" | sed -n '1,12p' | sed 's/^/  /'
  exit 0
fi

# ── interactive confirm / 交互确认 ───────────────────────────────────────────
if [ -d "$TARGET" ] && [ "$ASSUME_YES" -ne 1 ]; then
  say "An existing install was found at: $TARGET / 检测到已有安装：$TARGET"
  printf 'Upgrade in place (the old copy is kept as %s.previous-<timestamp>)? [y/N] ' "$TARGET"
  if [ -t 0 ]; then
    read -r ANSWER || ANSWER=""
  else
    err "ERROR: no TTY for confirmation — re-run with --yes for non-interactive upgrade.
错误：无交互终端可确认——非交互升级请加 --yes。"
    exit 1
  fi
  case "$ANSWER" in
    y|Y|yes|YES) ;;
    *) die "Aborted by the user. / 用户已取消。" ;;
  esac
fi

mkdir -p "$(dirname "$TARGET")"

# Extract to a temp dir NEXT TO the target (same filesystem → the final move is
# an atomic-ish rename, not a cross-device copy).
# 解压到目标旁的临时目录（同一文件系统 → 最终换入是一次重命名，而非跨盘复制）。
STAGE="$(mktemp -d "${TARGET}.install-XXXXXX")"
trap restore_on_failure EXIT

say "Extracting ... / 正在解压……"
unzip -q "$ZIP_PATH" -d "$STAGE"

# Tolerate a zip that nests everything under one top-level directory.
if [ ! -f "$STAGE/fengyu-desktop" ]; then
  inner="$(find "$STAGE" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -n "$inner" ] && [ -f "$inner/fengyu-desktop" ]; then
    mv "$inner"/* "$STAGE"/ 2>/dev/null || true
  fi
fi

sanity_check "$STAGE"
fix_modes "$STAGE"

# Atomic-ish swap: move the old tree aside (rollback copy), move the new one in,
# keep exactly one previous copy, restore on failure.
# 原子化换入：旧目录整体挪走作为回滚副本 → 新目录换入 → 只保留一份回滚副本 → 失败即还原。
PREV_DIR=""
if [ -d "$TARGET" ]; then
  PREV_DIR="${TARGET}.previous-$(date +%Y%m%d%H%M%S)"
  say "Backing up the old install to / 旧安装备份至: $PREV_DIR"
  mv "$TARGET" "$PREV_DIR"
fi
if ! mv "$STAGE" "$TARGET"; then
  die "ERROR: could not move the new tree into place. / 错误：无法将新目录换入安装位置。"
fi
STAGE=""  # moved into place; the EXIT trap must not delete it

keep_latest_previous

install_desktop_entry "$TARGET"
notice_deb_install

trap - EXIT
say ""
say "iFlow installed successfully at: $TARGET"
say "安装完成。可从系统菜单启动 iFlow，或执行：\"$TARGET/fengyu-desktop\" --no-sandbox"
say "Re-running this installer over the same target upgrades in place.
对同一目标重复执行本安装器即为原地升级。"
