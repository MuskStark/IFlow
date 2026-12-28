#!/usr/bin/env bash
# Sign every official plugin .fyp with the production publisher key (Ed25519).
#
# For each OfficialPlugins/plugin-*/dist/*.fyp this runs `fengyu sign` (toolchain/cli),
# which writes the signature sidecar `<archive>.sig.json` NEXT TO the archive without
# modifying its bytes, then RECOMPUTES the `<archive>.sha256` checksum sidecar so it
# always matches the shipped bytes (the host seeder verifies the sidecar — a stale one
# makes the plugin be skipped on install).
#
# Usage: scripts/sign-official-plugins.sh [plugin-root]
#   plugin-root — directory holding plugin-*/dist/*.fyp (default: OfficialPlugins).
#                 Point it at a TEMP COPY to sign without touching dist/ in place.
#
# Environment:
#   PLUGIN_SIGNING         — 'on' (default) or 'off'. 'off' skips signing entirely and
#                            exists ONLY for local development; release pipelines never
#                            set it.
#   PLUGIN_PUBLISHER_KEY   — private Ed25519 PEM path (default
#                            release/publisher/iflow-publisher-2026.pem). In CI the key
#                            arrives as the PLUGIN_PUBLISHER_KEY_B64 secret decoded to a
#                            temp file, and this variable points at that file.
#   PLUGIN_PUBLISHER_KEY_ID — trust-store key id (default iflow-publisher-2026).
#
# Signature sidecar format (written by fengyu sign, mirrored by sign-release-package.sh):
#   { "algorithm": "Ed25519", "keyId": "<id>", "sha256": "<hex>", "signature": "<base64>" }
# The signature covers the EXACT archive bytes; verify with
# crypto.verify(null, bytes, publicKey, Buffer.from(signature, 'base64')).
set -euo pipefail
cd "$(dirname "$0")/.."

PLUGIN_ROOT="${1:-OfficialPlugins}"
PLUGIN_SIGNING="${PLUGIN_SIGNING:-on}"
KEY_PATH="${PLUGIN_PUBLISHER_KEY:-release/publisher/iflow-publisher-2026.pem}"
KEY_ID="${PLUGIN_PUBLISHER_KEY_ID:-iflow-publisher-2026}"
CLI="toolchain/cli/bin/fengyu.mjs"

case "$PLUGIN_SIGNING" in
  off)
    echo "[sign-plugins] PLUGIN_SIGNING=off — shipping UNSIGNED official plugins (local dev only)"
    exit 0
    ;;
  on) ;;
  *)
    echo "FAIL: PLUGIN_SIGNING must be 'on' or 'off' (got '$PLUGIN_SIGNING')" >&2
    exit 1
    ;;
esac

[ -f "$KEY_PATH" ] \
  || { echo "FAIL: publisher key not found: $KEY_PATH (set PLUGIN_PUBLISHER_KEY, or export the \
PLUGIN_PUBLISHER_KEY_B64 secret; PLUGIN_SIGNING=off skips signing for local dev)" >&2; exit 1; }
[ -f "$CLI" ] || { echo "FAIL: plugin CLI not found: $CLI (run plugins builds first)" >&2; exit 1; }

sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "FAIL: neither sha256sum nor shasum is available" >&2
    exit 1
  fi
}

shopt -s nullglob
archives=("$PLUGIN_ROOT"/plugin-*/dist/*.fyp)
shopt -u nullglob
[ "${#archives[@]}" -gt 0 ] \
  || { echo "FAIL: no official plugin .fyp archives found — build them first \
(node toolchain/cli/bin/fengyu.mjs build OfficialPlugins/plugin-<id>)" >&2; exit 1; }

for archive in "${archives[@]}"; do
  # Writes <archive>.sig.json (atomic rename); the .fyp bytes are NOT modified.
  node "$CLI" sign "$archive" --key "$KEY_PATH" --key-id "$KEY_ID" >/dev/null
  [ -f "${archive}.sig.json" ] \
    || { echo "FAIL: fengyu sign produced no sidecar: ${archive}.sig.json" >&2; exit 1; }
  # Recompute the checksum AFTER signing so the sidecar always describes the shipped bytes.
  printf '%s  %s\n' "$(sha256_hex "$archive")" "$(basename "$archive")" > "${archive}.sha256"
  echo "[sign-plugins] signed $(basename "$archive") (key $KEY_ID)"
done

echo "[sign-plugins] ${#archives[@]} official plugin(s) signed with $KEY_ID"
