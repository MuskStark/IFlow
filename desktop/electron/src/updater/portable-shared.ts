import { createWriteStream, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { logUpdate } from './update-log'

/**
 * Platform-neutral helpers shared by the Windows portable self-updater
 * (portable-updater.ts) and the Linux/UOS portable self-updater
 * (linux-portable-updater.ts): the update-feed probe shape, version comparison,
 * and the size-capped, digest-verified zip download. Anything Windows- or
 * Linux-specific (portable detection, replace-script choreography, extraction)
 * stays in its platform module.
 */

/**
 * Hard cap on the portable zip download, mirroring the backend's MAX_JAR_BYTES (512 MB) in
 * SelfUpdateService: a corrupt or malicious feed must never stream unbounded bytes into the
 * staging area. Enforced twice — against a declared Content-Length before any byte is read, and
 * against the bytes actually received (the header is a claim, not a fact).
 */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024

export interface PortableUpdateInfo {
  version: string
  zipUrl: string
  sha256: string | null
  releaseUrl: string
  releaseName: string
}

export interface GitHubAsset {
  name: string
  browser_download_url: string
  digest?: string | null
}

export interface GitHubRelease {
  tag_name: string
  name: string | null
  html_url: string
  assets: GitHubAsset[]
}

/**
 * Resolve the release-check URL for a portable channel. When FENGYU_UPDATE_API_BASE is set it
 * is the iFlow Store base URL (the Settings 升级渠道 — the store replaces the old FY-Proxy
 * distribution center), whose compat layer serves a GitHub-compatible release object per
 * channel (e.g. `windows-portable`, `uos-portable`). Otherwise it falls back to the GitHub API.
 */
export function releaseFeedUrl(channel: string, repo: string): string {
  const apiBase = (process.env.FENGYU_UPDATE_API_BASE || '').replace(/\/+$/, '')
  return apiBase
    ? `${apiBase}/api/v1/compat/fengyu/fengyu-releases/api/releases/latest?channel=${channel}`
    : `https://api.github.com/repos/${repo}/releases?per_page=1`
}

/**
 * Normalize a release-check response body into a single release. GitHub returns an array
 * [release]; the store/FY-Proxy compat layer returns a single release object (or [] when
 * empty).
 */
export function pickLatestRelease(body: unknown): GitHubRelease | null {
  if (Array.isArray(body)) return body.length > 0 ? body[0] : null
  return (body ?? null) as GitHubRelease | null
}

/** Fetch a release asset as text (e.g. the published SHA256SUMS.txt digest source). */
export async function fetchText(url: string, fetchImpl: typeof fetch): Promise<string> {
  const resp = await fetchImpl(url, {
    headers: { 'User-Agent': 'FengYu-Updater', Accept: 'application/vnd.github+json' },
  })
  if (!resp.ok) throw new Error(`Fetch returned HTTP ${resp.status} for ${url}`)
  return resp.text()
}

export function parseSha256Digest(digest: string | null | undefined): string | null {
  if (!digest) return null
  const match = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim())
  return match ? match[1].toLowerCase() : null
}

/**
 * Extract the digest for `assetName` from a SHA256SUMS.txt body (`<hex>  <name>` lines).
 * Returns null when the manifest or the entry is missing.
 */
export function parseSha256Sums(manifest: string, assetName: string): string | null {
  for (const line of manifest.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.*)$/i.exec(line.trim())
    if (match && match[2] === assetName) return match[1].toLowerCase()
  }
  return null
}

export function stripLeadingV(tag: string): string {
  return tag.startsWith('v') || tag.startsWith('V') ? tag.slice(1) : tag
}

/**
 * Walk up from the extract dir to its `update-staging-*` root (null when not under one).
 * `pathMod` selects the platform-specific join/resolve so the Windows caller gets backslash
 * behaviour and the Linux caller POSIX (unit tests fake either platform on any host).
 */
export function findStagingRoot(
  extractDir: string,
  pathMod: Pick<typeof import('node:path').posix, 'resolve' | 'dirname' | 'basename'>,
): string | null {
  let dir = pathMod.resolve(extractDir)
  for (let i = 0; i < 4; i++) {
    if (pathMod.basename(dir).startsWith('update-staging-')) return dir
    const parent = pathMod.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/**
 * App-semver compare for `MAJOR.MINOR.PATCH` + optional `-alpha/-beta/-rc.N`. Returns >0 if
 * `left` is newer, 0 if equal, <0 if `right` is newer. Mirrors the backend's ordering so the
 * frontend and shell agree on which version wins.
 */
export function compareVersions(left: string, right: string): number {
  const a = numeric(left)
  const b = numeric(right)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  const la = preRelease(left)
  const lb = preRelease(right)
  if (la.label === lb.label) return la.num - lb.num
  return preReleaseRank(la.label) - preReleaseRank(lb.label)
}

function numeric(version: string): [number, number, number] {
  const core = version.split('-')[0].split('.')
  const out: [number, number, number] = [0, 0, 0]
  for (let i = 0; i < Math.min(core.length, 3); i++) out[i] = parseInt(core[i], 10) || 0
  return out
}

function preRelease(version: string): { label: string; num: number } {
  const dash = version.indexOf('-')
  if (dash < 0) return { label: '', num: 0 }
  const suffix = version.slice(dash + 1)
  const dot = suffix.indexOf('.')
  const label = dot < 0 ? suffix : suffix.slice(0, dot)
  const num = dot < 0 ? 0 : parseInt(suffix.slice(dot + 1), 10) || 0
  return { label, num }
}

function preReleaseRank(label: string): number {
  if (!label) return 4 // release
  if (label === 'alpha') return 1
  if (label === 'beta') return 2
  if (label === 'rc') return 3
  return 0
}

/**
 * Download a file with the hard size cap and (optional) SHA-256 gate. `expectedSha256` null
 * means digest-optional (the Windows HTTPS status quo); the Linux portable caller ALWAYS passes
 * a digest — its policy refuses unverified packages outright.
 *
 * Progress milestones are logged at 25% steps (the renderer gets every tick); enough to see a
 * stall in the log without one line per chunk.
 */
export async function downloadFileTo(
  url: string,
  dest: string,
  expectedSha256: string | null,
  onProgress: (percent: number) => void,
  fetchImpl: typeof fetch,
): Promise<void> {
  const startedAt = Date.now()
  const resp = await fetchImpl(url, { headers: { 'User-Agent': 'FengYu-Updater' } })
  if (!resp.ok || !resp.body) throw new Error(`Download failed: HTTP ${resp.status}`)
  const total = Number(resp.headers.get('content-length') || 0)
  logUpdate(`[download] fetching ${url} (declared size ${total || 'unknown'} bytes)`)
  if (total > MAX_DOWNLOAD_BYTES) {
    // Declared over the cap: refuse before a single byte is streamed (release the connection
    // best-effort on the way out).
    try { void resp.body.cancel().catch(() => {}) } catch { /* body already closed */ }
    throw new Error(
      `Portable update download refused: Content-Length ${total} exceeds the ` +
        `${MAX_DOWNLOAD_BYTES / (1024 * 1024)} MB cap`,
    )
  }
  let received = 0
  const sha256 = createHash('sha256')
  const stream = createWriteStream(dest)
  const reader = (
    resp.body as unknown as {
      getReader: () => {
        read: () => Promise<{ done: boolean; value?: Uint8Array }>
        cancel: () => Promise<void>
      }
    }
  ).getReader()
  // A write failure must surface as a rejected promise, not an unhandled 'error' event: the
  // first stream error settles this promise, and every write/end below races against it.
  const streamFailed = new Promise<never>((_, reject) => stream.once('error', reject))
  let lastMilestone = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      received += value.byteLength
      if (received > MAX_DOWNLOAD_BYTES) {
        // The header lied or is absent: abort mid-flight instead of filling the disk.
        throw new Error(
          `Portable update download aborted: ${received} bytes received exceeds the ` +
            `${MAX_DOWNLOAD_BYTES / (1024 * 1024)} MB cap`,
        )
      }
      sha256.update(value)
      if (total > 0) {
        const percent = Math.min(100, Math.round((received / total) * 100))
        onProgress(percent)
        const milestone = Math.floor(percent / 25) * 25
        if (milestone > lastMilestone) {
          lastMilestone = milestone
          logUpdate(`[download] ${percent}%`)
        }
      }
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          stream.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()))
        }),
        streamFailed,
      ])
    }
    await Promise.race([
      new Promise<void>((resolve) => {
        stream.end(() => resolve()) // a flush failure surfaces via 'error' → streamFailed
      }),
      streamFailed,
    ])
    const actualSha256 = sha256.digest('hex')
    logUpdate(
      `[download] complete: ${received} bytes in ${Date.now() - startedAt} ms, sha256 ${actualSha256}` +
        (expectedSha256 ? ` (feed declared ${expectedSha256})` : ' (no digest declared)'),
    )
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      logUpdate(`[download] FAILED: sha256 mismatch — expected ${expectedSha256}, got ${actualSha256}`)
      throw new Error(`Portable update SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`)
    }
  } catch (err) {
    logUpdate(`[download] FAILED after ${received} bytes: ${err instanceof Error ? err.message : String(err)}`)
    // Controlled failure on every path (cap hit, network error, write error, digest mismatch):
    // abort the transfer, tear down the stream, and drop the half-written zip so nothing
    // corrupt lingers in staging. The caller's finally repeats the file cleanup harmlessly.
    try { void reader.cancel().catch(() => {}) } catch { /* reader already closed */ }
    stream.destroy()
    try { rmSync(dest, { force: true }) } catch { /* ignore */ }
    throw err
  }
}
