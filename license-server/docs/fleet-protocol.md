# iFlow fleet protocol (cloud control center)

Status: IMPLEMENTING — the single source of truth for the terminal agent (backend `fan.summer.fengyu.fleet`), the server (`license-server`, Go) and the console (`license-server/console`). Field names are exact. JSON everywhere, UTF-8. Times are epoch milliseconds (`ts`) unless a field name says otherwise. IDs are opaque strings.

## 1. Model

- **Terminal**: a device running iFlow, identified by `deviceId` (the backend's existing stable install id, `license.client-id`) and `machineCode` (existing machine fingerprint). Attributes: `name`, `group`, `tags[]`, `os`, `arch`, `installType` (`user-dir` | `system`), `appVersion`.
- **Module** = an installed plugin. A terminal reports `plugins[]`; a module-specific panel exists only for modules the terminal has.
- **Kiosk activated**: the terminal has the `fan.summer.webkiosk` plugin enabled AND reports a non-null `kiosk` block. Kiosk status is never shown for other terminals.
- **Contact model (intranet, minimal traffic)**: terminals contact the cloud only at their scheduled check (`checkIntervalSeconds`, default 3600) or during a **maintenance session** (`pollSeconds`, default 10). There is no heartbeat. "Online" is not a concept: the console shows `lastSeenAt`, `nextExpectedAt`, and flags `overdue` when `now > nextExpectedAt + overdueGraceSeconds` (default 1800).
- **Maintenance session**: an admin starts it; the terminal learns about it at its next check and then polls fast until the session ends (`endsAt`, default 30 min) or the admin stops it.

## 2. Terminal ↔ server

### 2.1 Authentication
Every terminal request carries:

```
X-Fleet-Device: <deviceId>
X-Fleet-Ts:     <epoch ms>
X-Fleet-Nonce:  <16 random bytes, hex>
X-Fleet-Mac:    hex( HMAC-SHA256( key, nonce || ":" || ts || ":" || deviceId || ":" || sha256hex(body) ) )
```

`key` = the terminal's fleet key = the baked license mac key (UTF-8 bytes of its hex string decoded to bytes). Until per-device keys exist, all terminals share it — a known limitation, same trust level as the license grant today. The server rejects a request whose `ts` is more than 300 s from server time, whose `nonce` was seen in the last 10 minutes (per device), or whose MAC does not verify (constant-time compare). Rejection: HTTP 401, no body detail.

TLS: the server serves HTTPS when `--tls-cert/--tls-key` are given. A terminal built with a pinned fingerprint refuses an HTTPS endpoint whose certificate SHA-256 does not match (fail closed). An HTTP endpoint is accepted only when the terminal is built without a pin (current field state).

### 2.2 `POST /v1/checkin` — the scheduled / in-session check
Request body:

```json
{
  "protocol": 1,
  "deviceId": "…", "machineCode": "…",
  "terminal": { "name": null, "group": null, "tags": null, "os": "UOS 22", "arch": "x86_64",
                "installType": "user-dir", "appVersion": "4.0.8" },
  "status": {
    "app": { "state": "running", "backendHealth": "ok", "backendHealthMs": 168, "uptimeSeconds": 93120,
             "memoryUsedMb": 2100, "memoryLimitMb": 4000, "diskUsedMb": 39120, "diskTotalMb": 65536,
             "dbSizeMb": 900, "errors24h": 0 },
    "plugins": [ { "id": "fan.summer.excel", "name": "Excel 拆分器", "version": "4.0.8",
                   "enabled": true, "state": "ok", "lastError": null } ],
    "kiosk": null
  },
  "acks": [ { "commandId": "c_…", "ok": true, "result": {}, "error": null, "finishedAt": 1734000000000 } ],
  "applied": { "defaultsRevision": 12, "policyRevision": 3 },
  "clientSeq": 41
}
```

`app.state` ∈ `running | stopped | degraded | upgrading`.
`terminal.name` is non-null only when the operator configured `fengyu.fleet.name` on the terminal; `terminal.tags` is always `null` — the console owns naming/tags, and a non-null value overwrites the console's `PATCH` assignment on every check-in. `plugins[].state` ∈ `ok | error | disabled`.
`kiosk` (only when activated): `{ "state": "running", "url": "…", "title": "…", "loggedIn": "yes", "heapUsedMb": 1900, "heapLimitMb": 2560, "nodes": 4861, "nodeLimit": 600000, "reloadCount": 2, "lastReloadReason": "session", "zoomFactor": 1.1, "uptimeSeconds": 94540, "lastError": null }`.

Response body:

```json
{
  "protocol": 1,
  "serverTime": 1734000000000,
  "checkIntervalSeconds": 3600,
  "overdueGraceSeconds": 1800,
  "policyRevision": 3,
  "defaultsRevision": 12,
  "defaults": { "platform": { "logLevel": "INFO" }, "plugins": { "fan.summer.webkiosk": { "…": "…" } },
                "locks": ["platform.logLevel"] },
  "session": null,
  "commands": [ { "id": "c_…", "type": "kiosk.reload", "params": {}, "issuedBy": "admin", "ts": 1734000000000 } ]
}
```

`session` when active: `{ "id": "s_…", "pollSeconds": 10, "endsAt": 1734001800000 }`. A session can also be requested by the server in a normal check response (that is how "连接" works: the admin queues a session, the terminal picks it up on its next check).
`commands` are delivered at least once until acknowledged; the server stops redelivering a command after 24 h and marks it `expired`.

### 2.3 Command vocabulary
Every command is `{ id, type, params, issuedBy, ts }`; the terminal answers with an `acks[]` entry on its next request (check or log post). Unknown `type` → ack `ok:false, error:"unsupported"`.

| type | params | effect |
|---|---|---|
| `session.ack` | `{}` | no-op heartbeat of the session (keeps ordering simple) |
| `app.restart` | `{}` | restart the iFlow application (shell relaunch) |
| `app.collectDiagnostics` | `{}` | collect a diagnostics bundle (versions, env summary with secrets redacted, recent errors) and return it as the ack `result` |
| `logging.setLevel` | `{ "level": "DEBUG" }` | runtime log level (INFO/WARN/ERROR/DEBUG) |
| `settings.apply` | `{ "scope": "platform", "key": "logLevel", "value": "INFO" }` | apply one defaults value (see §2.4) |
| `plugin.setEnabled` | `{ "pluginId": "…", "enabled": true }` | enable/disable an installed plugin |
| `plugin.install` | `{ "packageId": "pkg_…", "sha256": "…", "signature": "…", "keyId": "…" }` | download `/v1/packages/{packageId}`, verify sha256 + Ed25519 publisher signature, install through the existing trusted/staged path |
| `kiosk.open` | `{ "url": "https://…" }` | start the kiosk (module command) |
| `kiosk.close` | `{}` | stop the kiosk |
| `kiosk.reload` | `{ "reason": "manual" }` | reload the kiosk page |
| `kiosk.navigate` | `{ "url": "https://…" }` | navigate (http(s) only) |
| `kiosk.setZoom` | `{ "factor": 1.1 }` | zoom factor |
| `kiosk.retryEnter` | `{}` | re-run the plugin's auto-enter steps |
| `update.apply` | `{ "target": "app" , "version": "4.0.9" }` | start an app update that the shell supports (portable/user-dir installs); ack `error:"manual-required"` on system installs |

`kiosk.open` is the remote (re-)start entry point and may be queued whenever the terminal's last check-in reports the `fan.summer.webkiosk` module enabled — a stopped kiosk can never report a live block, so gating open on activation would make remote start impossible. The other `kiosk.*` commands are only queued for kiosk-activated terminals. All of them are routed by the terminal agent to the existing plugin kiosk broker (`PluginKioskService`).

### 2.4 Defaults and locks
`defaults` is a two-level map (`platform.*`, `plugins.<pluginId>.*`). The terminal applies a default only if the local value was never changed by the user (local overrides win), unless the key is listed in `locks` (then the cloud value always wins and the local UI shows it as locked). The terminal reports the per-key state in the next check-in under `status.settings` (optional block: `{ "<dotted.key>": "default" | "local" | "locked" }`) and the effective values under `status.settingsValues`. Platform keys today: `logLevel`, `checkIntervalSeconds` (may be raised, not lowered, by the terminal policy), `autoStart`. Plugin keys: whatever the plugin's settings file holds (the agent does not need to understand them; it merges JSON and signals the plugin).

### 2.5 `POST /v1/logs` — log upload (session only)
Request: `{ "protocol": 1, "deviceId": "…", "sessionId": "s_…", "clientSeq": 42, "chunks": [ { "source": "app" , "lines": [ { "ts": 1734000000000, "level": "INFO", "logger": "…", "msg": "…" } ] } ] }`. `source` ∈ `app` | `plugin:<pluginId>`. Redaction happens on the terminal before upload: every sensitive environment value, plus credential-shaped text (`password=…`, `token: …`, `Bearer <jwt>`). Max 500 lines per request, max 1 MiB body. Response: same shape as check-in (may carry commands).

### 2.6 `GET /v1/packages/{packageId}`
Terminal-authenticated download of a staged package (plugin `.fyp` or app package). Headers as in §2.1 with an empty body (sha256 of empty string). Response: raw bytes, `Content-Type: application/octet-stream`, `X-Package-Sha256`.

### 2.7 License grant
`POST /v1/grant` stays exactly as today (`{nonce, clientId, machineCode}` → `{expiry, nonce, mac}`), so terminals already in the field keep working. The server records the contact as a terminal sighting (device id only, no status).

## 3. Admin console ↔ server
Cookie session (`Set-Cookie: fleet_session=…; HttpOnly; SameSite=Strict; Path=/; Secure` when HTTPS). All `/api/admin/*` endpoints require it (401 otherwise) and a same-origin check (`Origin`/`Referer` must match the served origin for mutating calls). JSON in, JSON out; errors are `{ "error": { "code": "…", "message": "…" } }` with HTTP 400/401/403/404/409.

- `POST /api/admin/login` `{ "username", "password" }` → `{ "admin": { "username", "role": "owner" } }`; `POST /api/admin/logout`.
- `GET  /api/admin/overview` → `{ "totals": { "terminals", "healthy", "overdue", "appErrors", "pendingActions", "activeSessions" }, "versions": [ { "version", "count" } ], "modules": [ { "id", "name", "installed", "errors", "activatedKiosk" } ], "licenses": { "expiring30d" }, "groups": [ { "name", "total", "running", "errors", "stopped", "overdue" } ], "attention": [ { "kind", "severity", "text", "terminalIds": [] } ], "windows": [ … ], "recentAudit": [ … ] }`
- `GET  /api/admin/terminals?group=&q=&state=&module=&page=&pageSize=` → `{ "items": [ <terminal> ], "total", "page", "pageSize" }` where `<terminal>` = `{ deviceId, machineCode, name, group, tags, os, arch, installType, appVersion, appState, modules: [ { id, state } ], kioskActivated, lastSeenAt, nextExpectedAt, overdue, sessionId }`
- `GET  /api/admin/terminals/{id}` → terminal + `status` (last check-in payload) + `settingsStates`
- `PATCH /api/admin/terminals/{id}` `{ name?, group?, tags? }`
- `POST /api/admin/terminals/{id}/commands` `{ "type", "params" }` → `{ "command": { id, type, params, state: "queued", issuedBy, ts } }`
- `POST /api/admin/terminals/{id}/session` → `{ "session": { id, state: "requested" | "active", requestedAt, endsAt } }`; `DELETE` same path → ends it.
- `GET  /api/admin/terminals/{id}/logs?source=&level=&q=&limit=` → `{ "items": [ { ts, source, level, logger, msg } ], "sessionId", "collected" }` (only during/after a session; otherwise 409 `session-required`)
- `GET/PUT /api/admin/settings/defaults` body `{ "platform": {}, "plugins": {}, "locks": [] }` → bumps `defaultsRevision`
- `GET/POST /api/admin/groups`
- `GET /api/admin/terminals/{id}/commands` → command history with ack results
- `GET  /api/admin/sessions` → `{ "items": [ <session> ] }`; `GET /api/admin/sessions/{id}` → `{ "session": <session> }` where `<session>` = `{ id, deviceId, state: "requested" | "active" | "ended", requestedAt, activatedAt, endsAt, endedAt, pollSeconds }`. `GET /api/admin/terminals/{id}` ALSO embeds `session: <session> | null` (the current non-ended one).
- `GET  /api/admin/health` → `{ "serverTime", "version", "tls": boolean, "checkIntervalSeconds", "pendingCommands", "macKeyFingerprint": "sha256:…" (first 16 hex of the key's SHA-256 — never the key) }`; authenticated like the other admin endpoints.
- Shape clarifications (normative): `overview.totals` also carries `pendingCommands` (count of queued commands). `GET /api/admin/grants` → `{ "items": [ { "clientId", "machineCode", "name", "expiry", "lastIssuedAt", "lastIp" } ] }`. `GET /api/admin/bans` → `{ "items": [ { "id", "machineCode", "clientId", "ip", "reason", "createdAt", "createdBy" } ] }`, `POST` same shape minus `id/createdAt/createdBy`, `DELETE /api/admin/bans/{id}`. `GET /api/admin/groups` → `{ "items": [ { "name", "total" } ] }`, `POST { "name" }`. `GET /api/admin/audit` → `{ "items": [ { "ts", "actor", "action", "object", "params", "result" } ], "total", "page", "pageSize" }`. Terminal command history items: `{ id, type, params, issuedBy, ts, state: "queued" | "delivered" | "executed" | "failed" | "expired", ack: { ok, result, error, finishedAt } | null }`. Rollout detail: `{ id, packageId, window, batches: [ { index, count, observeSeconds, state, terminals: [ { "deviceId", "state": "pending" | "downloading" | "installed" | "failed" | "manual" | "expired", "detail" } ] } ], progress: { "installed", "failed", "pending", "total" } }`. `overview.windows` → `[ { "id", "name", "startAt", "endAt", "note" } ]`.
- First-run password: `POST /api/admin/password` `{ "currentPassword", "newPassword" }` (min 10 chars); until the bootstrap admin changes its password, every other admin call answers 403 `password-change-required`, and `GET /api/admin/health` stays allowed so the console can show the server state.
- Command types are exactly those of §2.3; the console must not offer cards for types that do not exist. Group-specific defaults are NOT part of this version (global defaults only).
- `GET  /api/admin/packages` ; `POST /api/admin/packages` (multipart: `file`, `kind` = `plugin` | `app`, `signature`, `keyId`) → `{ "package": { id, kind, name, version, sha256, signature, keyId, size, uploadedBy, uploadedAt, state: "published" } }`
- `POST /api/admin/rollouts` `{ "packageId", "targets": { "deviceIds": [], "groups": [], "versions": [] }, "window": { "startAt", "endAt" }, "batches": [ { "count": 2, "observeSeconds": 86400 } ] }` → `{ "rollout": { id, … } }`; `GET /api/admin/rollouts`, `GET /api/admin/rollouts/{id}`
- `GET  /api/admin/grants`, `GET/POST/DELETE /api/admin/bans`
- `GET  /api/admin/audit?actor=&action=&page=`
- `GET/POST /api/admin/admins` (owner only; never returns password material), `DELETE /api/admin/admins/{username}`

Audit: every mutating admin call appends `{ ts, actor, action, object, params (secrets redacted), result }` to the audit log; terminal command acks are audited too.

## 5. Publisher signatures and remote updates (normative addendum)

### 5.1 Publisher trust
- Publisher keys are Ed25519. A package's signature is `base64( Ed25519( privateKey, exact package bytes ) )`.
- **Terminal trust anchors**: keys listed in the host-bundled `/plugin/trusted-publishers.json` (shape documented in that file: `keys[{id, publicKey(PEM), namespaces[]}]`) merged with the operator overlay `<runtimeRoot>/trusted-plugin-publishers.json`. A key may only sign packages whose id starts with one of its `namespaces` entries (`"fan.summer."` covers every official plugin); app packages (kind `app`) require a key whose namespaces include the special entry `"app"`.
- **Server trust anchors**: PEM public keys under `<data-dir>/publishers/*.pem` (loaded at start; a server with no publishers accepts NO package uploads). The server verifies the signature over the uploaded bytes at upload time and REJECTS (400 `signature-required` / `signature-invalid` / `unknown-publisher`) otherwise — an unsigned or foreign-key package can never enter the library. Each stored package carries `verified: true` and the `keyId`.
- Trust anchors are NEVER distributed over the fleet channel (responses are not MAC-authenticated). Already-deployed terminals without the baked key need the operator overlay file or a new app build.

### 5.2 Package kinds
- `plugin`: a `.fyp`. The terminal installs it through the signed-install path (`installStaged`) after verifying sha256 + signature + namespace.
- `app`: an application update archive — `iFlow-<version>-win-x64-portable.zip` (Windows portable) or `iFlow-UOS-<version>-linux-<arch>-portable.zip` (UOS/Linux portable). Fields: `name`, `version`, `platform` (`windows` | `linux`), `arch` (`x64` | `arm64`), derived from the filename.

### 5.3 Version monotonicity
- For BOTH kinds the package version must be strictly greater than the target's installed version (plugin version for `plugin`, `appVersion` for `app`). The server validates this at rollout creation and marks non-eligible targets `not-eligible` instead of queueing a command; the terminal agent ALSO refuses with ack `error:"not-newer"` — a same-version push would be reverted by the host's bundled-plugin seeder on the next start.

### 5.4 Commands
- `plugin.install` params: `{ "packageId", "sha256", "signature", "keyId", "pluginId", "version" }` (all required). Ack on success: `{ "ok": true, "result": { "installedVersion": "…" } }`.
- `update.apply` params (app update): `{ "packageId", "sha256", "signature", "keyId", "version", "platform", "arch" }` (all required). Terminal flow: eligibility check (install type must be a user-dir/portable install; `installType: "system"` → ack `error:"manual-required"`; platform/arch mismatch → `error:"not-eligible"`) → stream-download from `/v1/packages/{packageId}` to `<runtimeRoot>/fleet/downloads/<packageId>.part` (rename to `.pkg` on completion), verify sha256, verify signature + `app` namespace → hand the verified local file to the shell (§5.5) → ack. Ack values: `{ "ok": true, "result": { "state": "applying", "targetVersion": "…" } }` when the shell accepted the job (the app then restarts into the new version; the next check-in's `appVersion` proves the result); `error` ∈ `manual-required` | `not-eligible` | `not-newer` | `download-failed` | `signature-invalid` | `sha256-mismatch` | `unsupported-by-shell` | `shell-busy` (an update is already in progress, OR the bridge request was sent and timed out — the job state is then unknown: the terminal keeps the archive and must never re-apply it).
- `app.restart`: the terminal asks the shell to restart (§5.5). Ack `{ "ok": true, "result": { "state": "restarting" } }` or `error:"unsupported-by-shell"`.

### 5.5 Backend → shell channel (loopback)
The Electron main process already runs the browser bridge (`POST /invoke`, header `X-Browser-Token`, body `{method, params}`), and the backend holds a client for it. New bridge methods, callable only by the backend (same token as every bridge op):
- `app_restart { "reason": "fleet" }` → `{ success, summary }`: graceful quit + relaunch of the same executable (uses the existing update-restart/relaunch helper; keeps the user's environment).
- `app_update_apply { "filePath", "sha256", "version", "kind": "portable-zip" }` → `{ success, summary }`: `filePath` must be an absolute path under the backend runtime root's `fleet/downloads/` directory (the shell rejects anything else), the shell re-verifies sha256, then reuses the EXISTING portable update apply pipeline for the running platform (Windows portable: `armPortableUpdate` + relaunch; Linux portable: the staged directory swap + relaunch). System installs (deb / NSIS / AppImage) answer `success:false` with summary `unsupported install type`. Returns as soon as the job is armed; the app then quits and relaunches.
- Shell responses use the usual bridge envelope `{ success, summary, … }`.

### 5.6 Rollout result derivation
Per-target state for `plugin` rollouts: `installed` when the ack is ok; `failed` otherwise; `manual` for `manual-required`/`unsupported-by-shell`; `not-eligible` for version/platform mismatch (never queued). For `app` rollouts: `applying` when the ack is ok (job armed), then `installed` once a later check-in reports `appVersion >= package.version`.

## 4. Storage
Server state lives in the server's data dir: `fleet.json` (terminals, last status, sessions, command queue, defaults, packages metadata, rollouts, admins) rewritten atomically (tmp + rename) under a mutex, plus append-only `grants.jsonl`, `audit.jsonl`. Uploaded packages are files under `packages/`. Bootstrap: first start with no admins prints a one-time setup URL / creates `admin` with a random password printed once to the log.
