---
title: Official Plugin — Web Kiosk
description: Walkthrough of fan.summer.webkiosk (v4.0.7) — a pure-UI official plugin that keeps a web dashboard on an unattended fullscreen display of the iFlow desktop app — the app's own kiosk window with a persistent login profile, a memory guard that reloads leaking pages before they die, and a relaunch watchdog. Display only, no AI tools, not browser automation.
lang: en
---

# Official Plugin — Web Kiosk

`fan.summer.webkiosk` keeps one web page — typically a data dashboard you must log in to — on an **unattended fullscreen display**. You open the plugin from the Tools page, enter the system's URL, click **Start kiosk**, and the iFlow desktop app opens its own kiosk window over that page. From then on the app guards the page's memory and reloads it before a leaking dashboard dies, keeps the login profile across reloads, optionally replays the login form automatically, and reopens the window if it ever closes or crashes. It is **user-operated only**: the plugin exposes no AI tools.

## What it is (and what it is not)

- It shows a web system in the **desktop app's own locked fullscreen window** — it does **not** embed the page inside the plugin panel, and it does **not** launch an external browser.
- It is **desktop-app only**. A backend started without the desktop shell (plain browser or IDE) has no kiosk window to control; the plugin then answers with a localized "The web kiosk is available only in the iFlow desktop app" error instead of a stack trace.
- It is **not browser automation**. Driving pages programmatically for the Agent remains the host-embedded [Browser Capability](/en/plugins/official-browser); the kiosk merely keeps one page alive for people to look at.
- It is a **pure-UI plugin**: six worker RPCs driven from its panel, and no `aiTools` entry in the manifest.

## Why a separate fullscreen window

Plugin pages run in a sandboxed iframe locked down by `default-src 'self'`, and a real system embedded in a cross-site iframe lives in a **third-party context** — Chromium does not send `SameSite=Lax` cookies there, so a cookie-based login could never be kept. The desktop app opens the page in its **own** window with its **own persistent profile**, which keeps it a **first-party** page — exactly what makes "stay signed in" possible.

## The manifest

```json
{
  "schemaVersion": 2,
  "id": "fan.summer.webkiosk",
  "name": "Web Kiosk",
  "version": "4.0.7",
  "engines": { "fengyu": ">=4.0.0-rc.2 <5.0.0" },
  "category": "network",
  "ui": { "entry": "ui/index.html" },
  "backend": { "runtime": "java", "protocolVersion": 1, "callTimeoutSeconds": 60 },
  "permissions": ["network"],
  "official": true
}
```

Key points:

- **No `aiTools`** — the kiosk is operated from its panel, never from chat.
- **`permissions: ["network"]` only** — everything else happens inside the plugin's private data directory and the desktop app's own kiosk window.
- The worker is a standard Java `backend/worker.jar` driven over JSON-RPC on stdio.

## How it works

### The plugin is a thin proxy, the app owns the window

The worker launches nothing itself. Every panel call is forwarded to the **backend kiosk broker**, and the **desktop shell** executes it through its bridge with four ops:

| Bridge op | When the panel triggers it |
| --- | --- |
| `kiosk_open {id, url, limits, autoRelaunch, login}` | **Start kiosk** (the op is idempotent; a second open re-applies the configuration) |
| `kiosk_close {id}` | **Stop** |
| `kiosk_status {id}` | **status** (polled every ~3 s while the panel is visible) |
| `kiosk_reload {id, reason}` | **Reload now** |

The shell owns the fullscreen window, the persistent login partition, the memory guard, the timed reload, the crash/relaunch watchdog, and the automatic login. Because the window outlives the worker process, the kiosk also keeps running when a plugin update restarts the worker — the shell never loses its guard.

### The memory guard

The shell samples the page's JavaScript heap and DOM node count every `checkIntervalSeconds` (default 15) and reloads the page when any limit trips:

- heap ≥ `heapLimitMb` (default 1536 MB);
- DOM nodes ≥ `nodeLimit` (default 600,000);
- or `maxSessionMinutes` (default 360; `0` = off) since the last reload/start.

A minimum spacing of `minReloadIntervalSeconds` (default 60) between guard reloads keeps a page that legitimately sits near a threshold from triggering a reload storm.

### Staying signed in

The kiosk window uses a **persistent login partition owned by the desktop app**, so cookies and storage survive every reload and relaunch. The optional **automatic login** is executed by the shell: whenever a load lands on the login page (recognized by matching the page URL against `loginUrlPattern`), it fills the user-name and password fields and submits the form, then returns to the configured dashboard URL.

Automatic login credentials live in the plugin's private data directory and are sent **only** inside `kiosk_open`'s `login` object when the window is opened. When automatic login is **on**, you cannot sign out inside the kiosk — the page is simply signed back in. To switch accounts, turn automatic login off first (saving while it is off, or checking "Clear the saved password", discards the stored password).

### Zoom and the monitoring panel

The kiosk window supports **browser-style page zoom**:

- **Zoom in / out:** `Ctrl` (or `Cmd` on macOS) + `+` / `-`, including the numpad keys — multiplicative 10 % steps, clamped to 25 %–500 %;
- **Reset:** `Ctrl/Cmd` + `0`;
- **Continuous:** holding `Ctrl` while rolling the mouse wheel, or a trackpad pinch, zooms continuously (gesture events are coalesced to one step per ~150 ms so a flick does not overshoot).

The zoom factor is **remembered per site** by the desktop app and survives page reloads, guard reloads, crash relaunches and app restarts; each change briefly shows a "110 %" indicator near the top-right. The exit overlay and the monitoring panel compensate for the zoom and keep a constant on-screen size. The kiosk opened through this panel always allows zooming; the desktop bridge's `kiosk_open` also accepts an optional `allowZoom:false` flag for deployments that need a fixed layout (the panel does not expose it).

Pressing **`Ctrl/Cmd` + `Alt + M`** toggles a small **floating monitoring panel** pinned to the kiosk's top-left corner. While visible it refreshes every second with the run state, the current page host (full URL in the tooltip), memory and DOM usage with colour-coded bars (amber at ≥ 75 %, red at ≥ 90 % of the configured limits), the reload count, the last reload reason, the time since the last reload and the current zoom. Its on/off state is remembered across kiosk closes and app restarts, and nothing is sampled while it is hidden. The panel is shown only on real pages — while the built-in error page is up, that page itself is the status surface, and the panel returns together with the dashboard. The toggle lives on the display itself: the backend kiosk broker forwards only the fixed `kiosk_open` / `kiosk_close` / `kiosk_status` / `kiosk_reload` op family, so the panel cannot be switched remotely (the desktop bridge has a `kiosk_monitor {id, visible}` op for callers that reach the shell directly).

### Fullscreen and the watchdog

The window is always fullscreen. When the shell observes the window gone or its page crashed, the watchdog reopens it — automatic re-open is on by default (`autoRelaunch`). The right way to stop a kiosk is **Stop** in the plugin panel; the login partition is kept for the next start.

## Settings reference

Saved values are merged: a null or blank field keeps its current value. **All settings apply at the next start of the kiosk window** (the shell reads them from the `kiosk_open` call).

| Field | Default | Range | Meaning |
| --- | --- | --- | --- |
| `url` | — (required) | absolute http(s) | The page to display. Non-ASCII characters are percent-encoded; dashboard URLs with unencoded parameters work as-is. |
| `heapLimitMb` | 1536 | 128–8192 | Reload once the page's JavaScript heap reaches this many MB. |
| `nodeLimit` | 600000 | 10000–5000000 | Reload once the DOM holds this many nodes. |
| `maxSessionMinutes` | 360 | 0–10080 | Reload at least this often; `0` turns the age-based reload off. |
| `checkIntervalSeconds` | 15 | 5–600 | Seconds between memory samples. |
| `minReloadIntervalSeconds` | 60 | 10–3600 | Minimum seconds between two guard reloads — the anti-storm cooldown. |
| `autoRelaunch` | on | on / off | Reopen the window when the shell observes it closed or crashed. |

Automatic login (used when enabled):

| Field | Default | Meaning |
| --- | --- | --- |
| `autoLogin.enabled` | off | Fill the login form automatically whenever the kiosk lands on the login page. |
| `autoLogin.username` | empty | Login user name. |
| `autoLogin.password` | not saved | Write-only: a new value replaces the stored one, blank keeps it, and the stored value is never returned (only `hasPassword`). Saving while automatic login is off, or checking "Clear the saved password", discards it. |
| `autoLogin.userSelector` | empty = auto-detect | CSS selector of the user-name field. |
| `autoLogin.passwordSelector` | empty = auto-detect | CSS selector of the password field. |
| `autoLogin.submitSelector` | empty = auto-detect | CSS selector of the submit button; without one the shell clicks the first visible submit button, or presses Enter when the page has none. |
| `autoLogin.loginUrlPattern` | built-in default | Regex matched against the page URL to recognize the login page. The default requires keyword boundaries, so `/cascade` is not mistaken for a `cas` login page. |

The built-in default regex — each keyword must sit between non-alphanumerics:

```regex
(?i)(^|[^a-z0-9])(login|log[-_]?in|sign[-_]?in|auth|passport|sso|cas)([^a-z0-9]|$)
```

## Status reference

The panel polls `status` every ~3 s while it is visible:

| Field | Values / meaning |
| --- | --- |
| `state` | `running` \| `stopped` \| `restarting` — as reported by the desktop shell. |
| `url` / `title` | The page currently shown in the kiosk window. |
| `loggedIn` | `yes` \| `no` \| `unknown` — the login state of the kiosk page. |
| Memory | `heapUsedMb` against the configured `heapLimitMb`. |
| `nodes` | DOM nodes currently held, against the configured `nodeLimit`. |
| `zoomFactor` | Effective page zoom (1 = 100 %) — changes with the shortcuts above and is remembered per site. |
| `reloadCount` | Reloads performed by the shell for this kiosk (automatic + manual). |
| `lastReloadReason` | Reason of the most recent reload, e.g. `heap`, `nodes`, `session` (the timed reload), `manual`, `crash`. |
| `lastError` | Most recent guard/relaunch error reported by the shell (or the last broker failure). |
| `config` | The settings currently saved for the kiosk. |

## Methods

The worker registers six JSON-RPC methods — all UI-facing. **No AI tools**, and the manifest requests only the `network` permission:

| Method | Purpose |
| --- | --- |
| `start` | Open the saved URL in the shell's kiosk window (a provided `url` is saved first). Requires the desktop app: without it the call fails with the localized `INVALID_ARGUMENT` error; other failures are reported in the returned status instead of thrown. |
| `stop` | Close the kiosk window; the login partition is kept. |
| `status` | The status snapshot described above, merging the shell's answer with the saved settings. |
| `reload` | Reload the page now, with an optional free-text `reason` (the panel's button records `manual`). A no-op when nothing runs. |
| `getSettings` | The saved settings; the password is never included (only `hasPassword`). |
| `saveSettings` | Validate and persist the settings (merge semantics above); returns the effective configuration. |

Transport details: [Worker (JSON-RPC)](/en/plugins/worker); manifest schema: [Manifest](/en/plugins/manifest).

## Security notes

- **The login password is stored only in the plugin's private data directory** (`settings.json`), created owner-only on filesystems with POSIX permissions; on Windows the data directory's user-profile ACL is the boundary.
- **The password never comes back through the RPC API** (only `hasPassword`), never appears in a log line, and never appears in an error message. It leaves the worker exactly once per open — inside `kiosk_open`'s `login` object — and is afterwards used only inside the desktop app.
- **The kiosk window is not an OS-level lock.** Alt+F4 and OS shortcuts still reach the desktop; with `autoRelaunch` on, closing the window only makes it come back. For a true lockout use the operating system's kiosk / assigned-access mode.

## Limitations

- **The iFlow desktop app is required.** Web (browser) mode cannot open a kiosk window; the plugin targets desktop installations on the machine that shows the display.
- Dashboards that leak faster than the sample interval can still die — the guard reloads them and the watchdog reopens the window, but a crash itself cannot be prevented.
- Automatic login cannot handle captchas, SMS codes, or SSO pop-ups. Configure field selectors for non-standard login forms; otherwise rely on the persistent partition keeping the session alive rather than on re-login.

## Local verification

```bash
./mvnw -B -pl OfficialPlugins/plugin-webkiosk test
```

The tests run entirely against an in-memory broker double and a local HTTP stub — **no test ever launches a browser or touches a real kiosk window**.

## Next steps

- [Plugin overview](/en/plugins/overview) — the official plugin set shipped with the product.
- [Built-in browser capability](/en/plugins/official-browser) — automation, a different job.
- [UI micro frontend](/en/plugins/ui-microfrontend) — how the panel runs in its sandboxed iframe.
