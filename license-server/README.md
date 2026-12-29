# license-server — FengYu 循环授权配套授权服务器

FengYu 客户端循环授权守卫（`fan.summer.fengyu.license.LicenseGuard` / `LicenseClient`）的配套签发服务器。纯 Go 标准库实现，零第三方依赖。

## 协议

```
POST <path>                        默认 /v1/grant，必须与烧进客户端的 URL 路径一致
Content-Type: application/json

{"nonce":"<64 个十六进制字符，每次请求随机>",
 "clientId":"<客户端稳定安装 id，可选；缺省时按来源 IP 归组>",
 "machineCode":"<sha256(硬件标识)，可选；机器码封禁的匹配键>"}

→ 200
{"expiry":<epoch 毫秒>,"nonce":"<原样回显>","mac":"<hex>"}

mac = hex(HMAC-SHA256(macKey, UTF-8("<nonce>:<expiryMillis>")))
expiry = now + 授权期限（默认 720h = 30 天 = 每次授权 1 个月）
```

Java 客户端校验：回显一致（常量时间比较）+ MAC 正确 + `expiry > now`（并钳制 ≤ 31 天）。
任何失败对客户端都是静默的"授权失败"，不会暴露原因（封禁的 403 也一样——被禁机器只会
在下次续期失败后于授权到期时静默终止）。`clientId` 由客户端生成并持久化
（`<运行时根>/license.client-id`，32 字节随机）；`machineCode` 由客户端启动时解算
（macOS=IOPlatformUUID / Windows=MachineGuid / Linux=machine-id 链，SHA-256 归一化）。
两者只用于签发台账与封禁匹配，不携带任何授权语义。

## 机器码与封禁（反作弊）

```bash
license-server bans                       # 列出封禁名单
license-server ban <机器码或clientId或IP> --note "cracked build #3"
license-server unban <同一身份>
license-server bans --json                # 机器可读
```

- 封禁按身份串匹配：请求的 **机器码 / clientId / 来源 IP** 任一命中即 403 拒绝续期；
  按 clientId 封禁可同时封掉该安装，按机器码封禁可穿透"重装换 clientId"的规避。
- 名单在 `bans.jsonl`（JSONL，`serve` 的 `--bans` 参数可改），**热重载**：改完即生效，
  无需重启；被禁请求会记录在服务器日志（`reason=banned`），不进签发台账。
- **生效时机**：客户端仅在授权剩余 <7 天或已过期时联系服务器，因此封禁在"下一次授权
  交换"生效——已过期/首次安装立即死亡，仍持有有效授权的机器最迟在其授权到期时终止
  （默认 720h 下最坏约 23 天）。想要更快的封禁传播，可在 serve 侧缩短 `--grant`
  （如 `--grant 24h` → 客户端进入持续续期窗口，约每小时一次）。
- **路径一致性**：`grants`/`ban`/`unban`/`bans` 默认读当前工作目录的
  `grants.jsonl`/`bans.jsonl`——如果 serve 启动时传了自定义 `--ledger`/`--bans`，
  查询与封禁命令必须传**同样的路径**，否则操作会落到另一份文件上（封禁看似生效实际
  未生效）。

## 密钥配对

服务器与客户端必须使用**同一个** 32 字节 HMAC key：

- 服务器：`--mac-key` 或环境变量 `FENGYU_LICENSE_MAC_KEY`（64 个小写十六进制字符）
- 客户端：`FengYu/license-build.properties` 的 `license.mac-key`（gitignored）

改 key 的完整流程：服务器换新 key 重启 → 客户端 properties 更新同一 key →
`node scripts/license-regen.mjs` → 重打包 FengYu 模块。

## 构建与运行

### 启动签发服务（serve）

```bash
cd license-server
go build -o license-server .

# 本地测试（HTTP）
FENGYU_LICENSE_MAC_KEY=<64 hex> ./license-server serve --listen 127.0.0.1:8443

# 生产（TLS）
FENGYU_LICENSE_MAC_KEY=<64 hex> ./license-server serve \
  --listen :8443 --tls-cert fullchain.pem --tls-key privkey.pem
```

省略子命令等价于 `serve`（兼容原始单模式用法）。每次成功签发都会向 `--ledger`
（默认 `grants.jsonl`，serve 工作目录，模式 0600）追加一行 JSON：

```json
{"ts":"2026-11-28T08:00:00Z","machine":"<机器码>","client":"<安装 id>","ip":"1.2.3.4","expiry":1798388448253,"nonce":"…"}
```

serve 参数：`--listen`、`--path`、`--mac-key`、`--grant`（Go duration，默认 `720h`；客户端侧上限 31 天）、
`--rate-per-minute`（默认 30/IP）、`--burst`（默认 10/IP）、`--tls-cert`/`--tls-key`、
`--ledger`（留空关闭记录）、`--bans`（留空关闭封禁）。SIGINT/SIGTERM 优雅停机。
健康检查：`GET /healthz` → `ok`。

### 查询客户端授权情况（grants）

```bash
license-server grants                       # 每个客户端一行：机器码/安装id/来源IP、授权次数、首/末授权时间、当前到期、active/expired
license-server grants --client 3f9c2e       # 前缀匹配机器码/安装id/IP，列出该客户端全部签发历史（封禁前的取证入口）
license-server grants --json                # 机器可读输出（含完整身份串）
license-server grants --ledger /path/grants.jsonl
```

归组优先级：**机器码 > 安装 id > 来源 IP**——同一台机器重装（clientId 变了）会合并进
同一行。表格中 64 位身份串显示为 16 位前缀，全量值用 `--json` 或 `--client` 明细查看；
`--client` 查到的机器码即可直接用于 `license-server ban`。台账文件可以拷贝到任意机器
上用 `grants` 查询，serve 运行中亦可随时读取/轮转（按行追加，reopen-per-write）。

交叉验证金标向量（Go `server_test.go` 与 Java `LicenseClientTest` 双侧钉死）：

```bash
printf '%s' '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff:1767225600000' \
  | openssl dgst -sha256 -mac HMAC -macopt hexkey:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
# = a8a8a5dd76d508fdd5f0c3fe036ccebb55e3f5f4d7588b6b281af4775b5e95b8
```

## 测试

```bash
go test ./... -count=1
go vet ./...
```

## 部署注意事项

- **端点对任何知晓 URL 的调用方都是开放的**（协议本身不含用户身份——按设计如此）。
  若需要收紧，请在反向代理层做来源限制；服务器不做 X-Forwarded-For 信任，
  限流以 TCP 对端 IP 为准（代理部署时全体共享代理 IP 的桶）。
- 生产务必 HTTPS（直接 TLS 或代理终止）；服务器在纯 HTTP 下启动会打印 WARN。
- 密钥只经 flag/环境变量注入，不落盘、不打日志；泄露即轮换（见上"密钥配对"）。

### Windows 运维脚本（windows/）

`windows/` 下是控制中心 Windows 发布包随附的四个运维脚本（GBK/CP936 编码 + CRLF 行尾，
提示信息为中文；发布时按字节复制进 `release/control-center-windows/`）：
`start-server.bat`（启动，经计划任务以 SYSTEM 账户运行）、`stop-server.bat`（先正常关闭
后强停，healthz 确认下线）、`restart-server.bat`（自提权一次后以 `--no-elevate` 内部参数
调用前两个脚本）、`uninstall-autostart.bat`（停服并删计划任务/防火墙规则/`server-task.cmd`，
数据文件一律保留）。脚本只依赖固定标识：计划任务名 `iFlowLicenseServer`、exe 名
`iflow-control-center-windows-amd64.exe`、防火墙规则名 `iFlow License 8443`；不依赖不入库的
`setup-autostart.bat`。

停止为何走"结束计划任务 + taskkill"：serve 用 `signal.NotifyContext(os.Interrupt, SIGTERM)`
等待信号，但 Windows 上 `os.Interrupt` 只能以控制台 Ctrl 事件送达，SYSTEM 账户的
session-0 后台进程没有可从运维会话触达的控制台，服务端也没有 `--stop`/pid-file/管理端停机
接口，因此脚本只能硬停。这对数据是安全的：`fleet.json` 每次变更即 tmp + fsync + rename
原子落盘（`fleet.go` `saveLocked`），`grants.jsonl` / `bans.jsonl` / `audit.jsonl` 为追加写，
读取时跳过损坏行（`ledger.go` `readLedger`）——硬停最多丢一条正在追加的记录，不会损坏状态。

---

# Fleet cloud control center (iFlow, fleet-protocol.md)

The same binary now also serves the **iFlow fleet cloud control center**: the
terminal API for the backend's `fan.summer.fengyu.fleet` agent, the admin console
API, and the embedded console UI. The exact wire contract is
`docs/fleet-protocol.md` (field names there are normative). Everything below
supplements the grant server described above — the `/v1/grant` behaviour is
unchanged, and every successful grant contact is additionally recorded as a
terminal sighting (device id, machine code, IP, time; no status is invented).

## Data directory

All server state lives under `--data-dir` (default: the directory of the
executable; falls back to the working directory if that cannot be resolved):

```
<data-dir>/fleet.json     single-writer state (terminals, sessions, command queue,
                          defaults/locks/policy, packages metadata, rollouts, admins);
                          rewritten atomically (tmp + fsync + rename) under a mutex
<data-dir>/grants.jsonl   append-only grant ledger (as before, --ledger overrides)
<data-dir>/bans.jsonl     ban list, hot-reloaded (as before, --bans overrides)
<data-dir>/audit.jsonl    append-only audit trail (mutating admin calls + command acks;
                          password/token/secret/key parameter values are redacted)
<data-dir>/packages/<id>  staged distribution packages (600 MiB cap, streamed to disk)
<data-dir>/publishers/    publisher trust anchors (§5.1): *.pem Ed25519 public keys,
                          each with an optional same-name *.json sidecar declaring
                          its namespaces — see the section below
<data-dir>/logs/<sid>.jsonl  maintenance-session log uploads (latest 20,000 lines per session)
```

A corrupt `fleet.json` refuses to start: the bad file is kept as
`fleet.json.corrupt-<ts>` and the error names it, so data is never silently lost.

## First-run admin bootstrap

The first `serve` start with no admins creates `admin` (owner role) with a random
20-char one-time password **printed once to stderr**, and locks every admin
endpoint except `POST /api/admin/password` (code `password-change-required`)
until that password is changed (minimum 10 characters). `GET /api/admin/health`
stays available so the console can show server state.

CLI helpers (run while the server is stopped; they rewrite `fleet.json` directly):

```bash
license-server admin-add <user> [--role owner|operator]   # prints a one-time password
license-server admin-passwd <user>                        # resets to a new one-time password
```

On a live server use `POST/DELETE /api/admin/admins` instead (owner only).

## Terminal API (agent side)

`POST /v1/checkin` (2 MiB cap), `POST /v1/logs` (1 MiB cap, 500 lines/request,
session-gated), `GET /v1/packages/{packageId}`. Authentication per §2.1:
HMAC-SHA256 over `nonce:ts:deviceId:sha256hex(body)` with the fleet key (the
64-hex mac key hex-decoded to its 32 bytes — same `--mac-key`/env value as the
grant), ±300 s clock window, per-device nonce replay cache (10 min),
constant-time compare, bare 401 on any failure. Commands are delivered
at-least-once until acked (or expired after 24 h); `kiosk.*` commands are only
queued for terminals whose last status carries a non-null `kiosk` block (409
otherwise). Maintenance sessions: requested → active on the terminal's next
check → ended (admin stop or `endsAt`, default 30 min, poll 10 s).

## Admin console API

Cookie session (`fleet_session`; `HttpOnly; SameSite=Strict; Path=/`, `Secure`
over TLS), server-side session table with 12 h idle expiry, login rate limit
(5 failures / 5 min per IP+username → 429), and a same-origin CSRF check
(`Origin`/`Referer` must match the served host for every mutating call). All
endpoints and their pinned response shapes are listed in
`docs/fleet-protocol.md` §3; highlights: `/api/admin/overview`, `terminals`
(list/detail/patch/commands/session/logs), `sessions`, `settings/defaults`
(the global `checkIntervalSeconds` policy travels inside
`defaults.platform.checkIntervalSeconds` and is clamped 60..86400), `groups`,
`packages` (multipart upload with server-side SHA-256 and publisher-signature
verification — see below; `PATCH …/{id}` toggles published/revoked),
`publishers` (read-only view of the trust anchors), `rollouts` (batched staged
rollouts with per-device §5.6 states plus `POST …/preview` for the eligibility
preview), `grants`, `bans`, `audit`, `admins` (owner only), `health`
(`macKeyFingerprint` = first 16 hex of SHA-256 of the key).

## Publisher signatures and remote updates (§5)

Package uploads are only accepted when they carry a **verifiable Ed25519
publisher signature**; unsigned or foreign-key packages can never enter the
library.

### Trust anchors (server side)

- Put each publisher's Ed25519 public key as a PEM file under
  `<data-dir>/publishers/<keyId>.pem`. The filename base is the `keyId` the
  console shows and uploads must reference. Keys are loaded once at start —
  adding or rotating a key means dropping the PEM in place and restarting the
  server.
- Each key may declare the plugin-id prefixes it may sign via an optional
  sidecar `<data-dir>/publishers/<keyId>.json`:
  `{"namespaces": ["fan.summer."]}`. App packages require a key whose
  namespaces include the special entry `"app"`. A key with **no** namespaces
  can sign nothing — there is no default-allow.
- `GET /api/admin/publishers` lists the anchors as
  `{ items: [{ keyId, namespaces, fingerprint }] }` (fingerprint =
  `sha256:<64 hex>` over the 32-byte public key). The console uses it to warn
  when no keys are configured and to populate the upload drawer's key selector.

Generate a publisher key pair (keep the private key with the release process;
only the `.pem` half ever touches the server):

```bash
openssl genpkey -algorithm ed25519 -out publisher-private.pem
openssl pkey -in publisher-private.pem -pubout -out <data-dir>/publishers/ops.pem
printf '{"namespaces":["fan.summer."]}' > <data-dir>/publishers/ops.json
```

Rotation: generate a new key, add its PEM (+ sidecar), restart, and publish
new packages under the new `keyId`. Old packages keep the `keyId` they were
verified with; anchors are never distributed over the fleet channel (§5.1).

### Upload rules

`POST /api/admin/packages` (multipart `kind`, `signature`, `keyId`, `file`)
verifies, in order: anchors configured → signature+keyId present
(`signature-required`) → keyId anchored (`unknown-publisher`) → Ed25519
signature over the exact uploaded bytes (`signature-invalid`) → namespace
coverage for the package kind/id (`namespace-mismatch`). Metadata comes from
the package itself: plugin `.fyp` → `id`/`name`/`version` from
`manifest.json`; app → `version`/`platform`/`arch` from the §5.2 filename
patterns (`iFlow-<version>-win-<arch>-portable.zip` /
`iFlow-UOS-<version>-linux-<arch>-portable.zip`, arch `x64|arm64`) — anything
else is rejected. Stored packages carry `verified: true`, the `keyId` and the
signing key's namespaces. A server with **no** anchors refuses every upload
(`no-publishers-configured`).

### Rollout eligibility and results (§5.3, §5.6)

At creation each resolved target is checked against its last check-in and
split: eligible targets are queued in batches; the rest are recorded
`not-eligible` with a machine reason (`system-install`, `platform-mismatch`,
`arch-mismatch`, `not-newer`, `plugin-missing`, `no-checkin`) and never
receive a command. Rules: the package version must be **strictly greater**
than the installed one (plugin version for plugins — a terminal without the
plugin joins only when the rollout sets `allowMissing: true`; `appVersion`
plus platform/arch match for apps); app rollouts additionally require a
`user-dir` install. If nothing is eligible the rollout is refused
(`no-eligible-targets`). `POST /api/admin/rollouts/preview` runs the same
computation without creating anything (the console wizard shows it before
confirming). Delivery commands follow §5.4: plugin packages ride
`plugin.install {packageId, sha256, signature, keyId, pluginId, version}`, app
packages ride `update.apply {packageId, sha256, signature, keyId, version,
platform, arch}` — the same shapes the console sends for single-terminal
commands. Per-target results: `installed` (ack ok), `applying` (update.apply
ack ok — turns `installed` once a later check-in reports
`appVersion >= package.version`), `manual` (`manual-required` /
`unsupported-by-shell`), `failed` (any other ack error), `expired`,
`not-eligible` (never queued).

The console UI itself lives in `console/` and is embedded at build time
(`go:embed console` — the non-`all` form keeps underscore entries out, so the
developer harness in `console/_mock/` is not built into the binary): served at
`/` with `Cache-Control: no-store`, correct MIME types, no path traversal,
`mock/` and `_mock/` never served, SPA fallback for unknown non-`/api`
non-`/v1` GET paths, and a 503 placeholder page when `index.html` is missing
from the build.

## TLS and terminal pinning

`--tls-cert/--tls-key` work exactly as for the grant server. For terminals built
with a pinned fingerprint, generate a self-signed certificate and note its
SHA-256 fingerprint:

```bash
openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
  -keyout fleet-key.pem -out fleet-cert.pem \
  -subj "/CN=fleet.example.internal" \
  -addext "subjectAltName=IP:203.0.113.10,DNS:fleet.example.internal"

openssl x509 -in fleet-cert.pem -noout -fingerprint -sha256
# sha256 Fingerprint=AB:CD:…   ← the pin (colons/case are normalized client-side)
```

Serve with `--tls-cert fleet-cert.pem --tls-key fleet-key.pem`; the terminal
agent refuses any endpoint whose certificate SHA-256 does not match the pin
(fail closed). HTTP endpoints are accepted only by terminals built without a
pin (current field state).

## Server version

`GET /api/admin/health` reports `version` (const `serverVersion` in
`adminapi.go`, currently `4.0.9`); bump it with app releases.
