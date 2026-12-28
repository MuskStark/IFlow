#!/usr/bin/env bash
# Sign an application release package (e.g. a portable zip) with the publisher key.
#
# Usage: scripts/sign-release-package.sh <file>
#
# Produces NEXT TO the input:
#   <file>.sig.json  — Ed25519 publisher signature over the EXACT file bytes, in the same
#                      JSON format `fengyu sign` writes for .fyp plugins:
#                        { "algorithm": "Ed25519", "keyId": "<id>", "sha256": "<hex>",
#                          "signature": "<base64>" }
#                      (2-space indent, trailing newline, atomic rename).
#   <file>.sha256    — recomputed checksum sidecar, `<hex>  <basename>` (sha256sum -c format).
#
# `fengyu sign` only accepts .fyp archives, so this script signs with openssl directly —
# `openssl pkeyutl -sign -rawin` is Ed25519 — and re-verifies the signature before exiting.
# The fleet channel (fleet-protocol.md §5) requires kind=app packages to carry exactly this
# signature shape (base64 Ed25519 over the exact package bytes, verified against the
# publisher key whose namespaces include "app").
#
# Environment: same as sign-official-plugins.sh (PLUGIN_SIGNING=off escapes for local dev;
# PLUGIN_PUBLISHER_KEY, PLUGIN_PUBLISHER_KEY_ID).
set -euo pipefail

PLUGIN_SIGNING="${PLUGIN_SIGNING:-on}"
KEY_PATH="${PLUGIN_PUBLISHER_KEY:-release/publisher/iflow-publisher-2026.pem}"
KEY_ID="${PLUGIN_PUBLISHER_KEY_ID:-iflow-publisher-2026}"

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <file>" >&2
  exit 2
fi
FILE="$1"
[ -f "$FILE" ] || { echo "FAIL: package not found: $FILE" >&2; exit 1; }

case "$PLUGIN_SIGNING" in
  off)
    echo "[sign-package] PLUGIN_SIGNING=off — $FILE stays UNSIGNED (local dev only)"
    exit 0
    ;;
  on) ;;
  *)
    echo "FAIL: PLUGIN_SIGNING must be 'on' or 'off' (got '$PLUGIN_SIGNING')" >&2
    exit 1
    ;;
esac

# Ed25519 needs OpenSSL: the macOS default openssl is LibreSSL, whose PEM loader
# rejects Ed25519 keys — fall back to the Homebrew openssl@3 on that platform.
if [ -n "${OPENSSL:-}" ]; then
  command -v "$OPENSSL" >/dev/null 2>&1 \
    || { echo "FAIL: OPENSSL=$OPENSSL not found" >&2; exit 1; }
else
  for candidate in openssl /opt/homebrew/bin/openssl /usr/local/bin/openssl \
      /opt/homebrew/opt/openssl@3/bin/openssl /opt/homebrew/opt/openssl@4/bin/openssl; do
    if command -v "$candidate" >/dev/null 2>&1 \
        && "$candidate" version 2>/dev/null | grep -q '^OpenSSL'; then
      OPENSSL="$candidate"
      break
    fi
  done
  [ -n "${OPENSSL:-}" ] \
    || { echo "FAIL: no Ed25519-capable openssl found (LibreSSL cannot read Ed25519 keys; \
install openssl@3 or set OPENSSL=<path>)" >&2; exit 1; }
fi
[ -f "$KEY_PATH" ] \
  || { echo "FAIL: publisher key not found: $KEY_PATH (set PLUGIN_PUBLISHER_KEY, or export the \
PLUGIN_PUBLISHER_KEY_B64 secret; PLUGIN_SIGNING=off skips signing for local dev)" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Ed25519 signs with no digest: -rawin feeds the exact bytes (OpenSSL 1.1.1+).
"$OPENSSL" pkeyutl -sign -inkey "$KEY_PATH" -rawin -in "$FILE" -out "$work/sig.bin" \
  || { echo "FAIL: openssl could not sign $FILE (is $OPENSSL Ed25519-capable?)" >&2; exit 1; }
signature="$("$OPENSSL" base64 -A -in "$work/sig.bin")"

hash="$("$OPENSSL" dgst -sha256 -hex "$FILE" | awk '{print $NF}')"

# Self-check against the derived public key before anything is written next to the package.
"$OPENSSL" pkey -in "$KEY_PATH" -pubout -out "$work/pub.pem" 2>/dev/null
"$OPENSSL" pkeyutl -verify -pubin -inkey "$work/pub.pem" -rawin -in "$FILE" -sigfile "$work/sig.bin" >/dev/null \
  || { echo "FAIL: signature self-verification failed for $FILE" >&2; exit 1; }

# Same JSON shape (and byte layout) as toolchain/cli's sign.mjs sidecar.
tmp="${FILE}.sig.json.tmp-$$"
{
  printf '{\n'
  printf '  "algorithm": "Ed25519",\n'
  printf '  "keyId": "%s",\n' "$KEY_ID"
  printf '  "sha256": "%s",\n' "$hash"
  printf '  "signature": "%s"\n' "$signature"
  printf '}\n'
} > "$tmp"
mv -f "$tmp" "${FILE}.sig.json"

printf '%s  %s\n' "$hash" "$(basename "$FILE")" > "${FILE}.sha256"

echo "[sign-package] signed $(basename "$FILE") (key $KEY_ID): ${FILE}.sig.json + ${FILE}.sha256"
