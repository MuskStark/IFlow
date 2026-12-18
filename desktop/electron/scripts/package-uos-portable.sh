#!/usr/bin/env bash
# Assemble iFlow-UOS-<version>-linux-<arch>-portable.zip from an electron-builder `dir`
# target's linux-unpacked tree (the UOS portable pass — see uos-x64-build.yml /
# fengyu-release.yml). The arch segment (x64 | arm64) follows the BUILD MACHINE (`uname -m`),
# which is also the arch of the staged JRE and the electron-builder pass (both workflows build
# on the native runner) — so the artifact name always states what is really inside.
#
# The archive contains the unpacked tree at its ROOT (fengyu-desktop, resources/…, locales),
# i.e. the same shape as the deb's installed tree minus system integration, plus install.sh
# (the user-mode installer) at the root. Executable bits must survive the round-trip: the
# script asserts them inside the finished zip via `unzip -Z` (CI runners zip as the file owner,
# and `zip -y -r` stores the Unix mode + symlinks as-is — the assertion below is the gate that
# catches a mode-stripping pipeline before an artifact ships).
#
# Usage: package-uos-portable.sh <linux-unpacked-tree> <output-dir> <version>
# Test seam (CI sandboxes on other hosts): IFLOW_PORTABLE_ARCH=x64|arm64 overrides `uname -m`.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <linux-unpacked-tree> <output-dir> <version>" >&2
  exit 2
fi

TREE="$1"
OUT_DIR="$2"
VERSION="$3"

# OUT_DIR is used both from the caller's cwd (sha256 sidecar, unzip -Z gate) and from
# INSIDE $TREE (the zip below) — relative paths double the directory there, so create
# it and resolve it once, up front, to an absolute path.
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

for f in \
  "$TREE/fengyu-desktop" \
  "$TREE/resources/app.asar" \
  "$TREE/resources/binaries/FengYu.jar" \
  "$TREE/resources/jre/bin/java"
do
  if [ ! -e "$f" ]; then
    echo "ERROR: portable tree is missing $f" >&2
    exit 1
  fi
done
if ! ls "$TREE"/resources/plugins/*.fyp >/dev/null 2>&1; then
  echo "ERROR: portable tree has no resources/plugins/*.fyp" >&2
  exit 1
fi

# Ship the user-mode installer inside the archive root; ensure the modes the installer also
# enforces post-extract. chrome-sandbox must NOT be setuid in the portable tree: every UOS
# launch entry runs --no-sandbox and non-root UOS forbids SUID helpers.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cp "$SCRIPT_DIR/install.sh" "$TREE/install.sh"
chmod 0755 "$TREE/install.sh" "$TREE/fengyu-desktop"
for f in "$TREE"/*; do
  [ -f "$f" ] && chmod 0755 "$f"
done
for f in "$TREE"/resources/jre/bin/*; do
  [ -f "$f" ] && chmod 0755 "$f"
done
if [ -f "$TREE/chrome-sandbox" ]; then
  chmod 0755 "$TREE/chrome-sandbox"
fi

# Arch tag for the artifact name: explicit test/CI override, else the build machine's own
# arch. x86_64 → x64, aarch64/arm64 → arm64; anything else refuses loudly rather than
# shipping an artifact whose name does not describe its contents.
ARCH_TAG="${IFLOW_PORTABLE_ARCH:-}"
if [ -z "$ARCH_TAG" ]; then
  case "$(uname -m)" in
    x86_64) ARCH_TAG="x64" ;;
    aarch64|arm64) ARCH_TAG="arm64" ;;
    *) echo "ERROR: unsupported build arch '$(uname -m)' — cannot name the portable zip honestly" >&2; exit 1 ;;
  esac
fi
case "$ARCH_TAG" in
  x64|arm64) ;;
  *) echo "ERROR: IFLOW_PORTABLE_ARCH must be x64 or arm64, got '$ARCH_TAG'" >&2; exit 1 ;;
esac

ZIP_NAME="iFlow-UOS-${VERSION}-linux-${ARCH_TAG}-portable.zip"
rm -f "$OUT_DIR/$ZIP_NAME" "$OUT_DIR/$ZIP_NAME.sha256"
# -y keeps symlinks as symlinks (the jlink image may contain some); zip stores the Unix mode.
(cd "$TREE" && zip -y -q -r "$OUT_DIR/$ZIP_NAME" .)
(cd "$OUT_DIR" && sha256sum "$ZIP_NAME" > "$ZIP_NAME.sha256")
cat "$OUT_DIR/$ZIP_NAME.sha256"

# Executable-bit gate inside the finished archive (zipinfo mode: first field is the mode).
for member in fengyu-desktop resources/jre/bin/java install.sh; do
  if ! unzip -Z "$OUT_DIR/$ZIP_NAME" "$member" | grep -q '^-rwxr-xr-x'; then
    echo "ERROR: $member lost its executable bit inside $ZIP_NAME" >&2
    exit 1
  fi
done
echo "portable zip assembled: $OUT_DIR/$ZIP_NAME"
