---
title: Official Plugin — Web Kiosk
description: Walkthrough of fan.summer.webkiosk (v4.0.5) — a pure-UI official plugin that keeps a web dashboard on an unattended fullscreen display — a separate kiosk browser window with a persistent login profile, a memory guard that reloads leaking pages before the tab dies, and a relaunch watchdog. Display only, no AI tools, not browser automation.
lang: en
---

# Official Plugin — Web Kiosk

`fan.summer.webkiosk` keeps one web page — typically a data dashboard you must log in to — on an **unattended fullscreen display**. You open the plugin from the Tools page, enter the system's URL, click **Start kiosk**, and the worker launches a locally installed Chromium-family browser in kiosk mode. From then on a memory guard reloads the page before a leaking dashboard exhausts the tab, an optional login helper keeps you signed in across reloads, and a watchdog brings the window back if the browser ever goes away. It is **user-operated only**: the plugin exposes no AI tools.

## What it is (and what it is not)

- It shows a web system in a **locked fullscreen window of its own** — it does **not** embed the page inside the app window.
- It is **not browser automation**. Driving pages programmatically for the Agent remains the host-embedded [Browser Capability](/en/plugins/official-browser); the kiosk merely keeps one page alive for people to look at.
- It is a **pure-UI plugin**: seven worker RPCs driven from its panel, and no `aiTools` entry in the manifest.

## Why a separate fullscreen window

Plugin pages run in a sandboxed iframe locked down by `default-src 'self'`, and a real system embedded in a cross-site iframe lives in a **third-party context** — Chromium does not send `SameSite=Lax` cookies there, so a cookie-based login could never be kept. Opening the page in its own browser window keeps it a **first-party** page with its own persistent profile, which is exactly what makes "stay signed in" possible.

## The manifest

```json
{
  "schemaVersion": 2,
  "id": "fan.summer.webkiosk",
  "name": "Web Kiosk",
  "version": "4.0.5",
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
- **`permissions: ["network"]` only** — everything else happens inside the plugin's private data directory and the local browser.
- The worker is a standard Java `backend/worker.jar` driven over JSON-RPC on stdio.

## How it works

### Browser launch and the DevTools link

The worker looks for a locally installed Chromium-family browser — Microsoft Edge first, then Google Chrome, Chromium, and common domestic builds such as the UOS and 360 browsers (Windows, macOS, and Linux/UOS layouts are probed; an explicit executable path can be configured). Firefox and other non-Chromium browsers are not supported. The browser is launched with:

- `--kiosk` — the fullscreen lock (Esc and F11 do not leave it);
- a dedicated persistent `--user-data-dir` under the plugin's private data folder (`browser-profile/`) — cookies and storage survive every reload and restart;
- `--remote-debugging-port=0` — Chromium picks a free **loopback** port per launch and publishes it in `DevToolsActivePort` inside the profile.

The worker then talks to the browser over the Chrome DevTools protocol on loopback, using only the JDK's built-in WebSocket — no automation library, no extra download. It attaches to the first http(s) page and closes any extra page the browser opened, so the kiosk shows exactly one page.

### The memory guard

Every `checkIntervalSeconds` (default 15) the worker samples the page's JavaScript heap and DOM node count via `Performance.getMetrics` and reloads the page when any limit trips:

- heap ≥ `heapLimitMb` (default 1536 MB);
- DOM nodes ≥ `nodeLimit` (default 600,000);
- or `maxSessionMinutes` (default 360; `0` = off) elapsed since the last reload or launch.

A **10-second settle window** follows each load (heap metrics lag a reload) and two guard reloads are at least `minReloadIntervalSeconds` (default 60) apart, so a page that legitimately sits near a threshold cannot cause a reload storm. Thresholds saved while the kiosk runs apply **immediately**.

### Staying logged in

The persistent profile keeps cookies and storage across reloads and restarts. After any load that lands on a login page — recognized by matching the page URL against `loginUrlPattern`, a regex whose default requires whole keywords (`login`, `sign-in`, `auth`, `sso`, …, so `/cascade` is not mistaken for a login page) — the optional automatic login fills the user and password fields the way a real edit does (native value setter plus `input`/`change` events, so React/Vue controlled inputs accept it) and submits the form — clicking the submit button, or pressing Enter when the page has none — then navigates back to the configured URL. The last page visited on the configured site is remembered and reopened on relaunch, so the display does not drop back to the entry page.

With automatic login **on**, logging out of the system inside the kiosk is not possible — the kiosk signs straight back in. Turn automatic login off to switch accounts (turning it off also drops the stored password).

### Fullscreen and the watchdog

The window always runs in kiosk mode. When the browser process exits or the page renderer crashes, a watchdog brings it back — auto-relaunch is on by default — with a 2 s → 60 s backoff, so a browser that cannot start never spins the CPU (a launch that stays up for a minute resets the backoff). Stopping the kiosk from the plugin panel is the way to close it; the login profile is kept for the next start.

## Settings reference

Saved values are merged: a null or blank field keeps its current value. Guard thresholds (heap, nodes, session age, intervals) apply to a running kiosk immediately; the URL, browser, and extra arguments apply at its next launch.

| Field | Default | Range | Meaning |
| --- | --- | --- | --- |
| `url` | — (required) | absolute http(s) | The page to display. Non-ASCII characters are percent-encoded, so dashboard URLs with unencoded parameters work. |
| `browserPath` | empty = auto-detect | path | Browser executable; empty picks the first browser found by `detectBrowsers`. |
| `heapLimitMb` | 1536 | 128–8192 | Reload once the page's JavaScript heap reaches this many MB. |
| `nodeLimit` | 600000 | 10000–5000000 | Reload once the DOM holds this many nodes. |
| `maxSessionMinutes` | 360 | 0–10080 | Reload at least this often, in minutes; `0` disables the age-based reload. |
| `checkIntervalSeconds` | 15 | 5–600 | Seconds between memory samples. |
| `minReloadIntervalSeconds` | 60 | 10–3600 | Minimum seconds between two guard reloads — the anti reload-storm cooldown. |
| `autoRelaunch` | on | on / off | Relaunch the window automatically when the browser process exits or crashes. |
| `extraArgs` | empty | text | Extra browser command-line arguments, one per line or whitespace-separated (double quotes group words). Reserved switches are filtered out — see [Security notes](#security-notes). |

Automatic login (used when enabled):

| Field | Default | Meaning |
| --- | --- | --- |
| `autoLogin.enabled` | off | Fill the login form automatically whenever the kiosk lands on the login page. |
| `autoLogin.username` | empty | Login user name. |
| `autoLogin.password` | not stored | Write-only: a new value replaces the stored one, a blank keeps it, and the stored one is never returned (`hasPassword` only). Saving while automatic login is off, or checking *Clear the saved password*, drops it. |
| `autoLogin.userSelector` | empty = auto-detect | CSS selector of the user-name field. |
| `autoLogin.passwordSelector` | empty = auto-detect | CSS selector of the password field. |
| `autoLogin.submitSelector` | empty = auto-detect | CSS selector of the submit button; without one the first visible submit button is clicked, or Enter is pressed when the page has none. |
| `autoLogin.loginUrlPattern` | built-in default | Regex matched against the page URL to recognize the login page. The default requires keyword boundaries (see below), so `/cascade` is not mistaken for a `cas` login page. |

The built-in default — each keyword must sit between non-alphanumerics:

```regex
(?i)(^|[^a-z0-9])(login|log[-_]?in|sign[-_]?in|auth|passport|sso|cas)([^a-z0-9]|$)
```

## Status reference

The panel polls `status` every 3 seconds while the kiosk runs:

| Field | Values / meaning |
| --- | --- |
| `state` | `running` \| `stopped` \| `error`. |
| `url` / `title` | The page currently shown in the kiosk. |
| `loggedIn` | `logged-in` \| `login-page` \| `unknown` — derived from the page URL and the login pattern. |
| Memory meter | `heapUsedMb` against the configured `heapLimitMb`, plus the browser's own tab heap ceiling (`heapSizeLimitMb`, `0` while unknown). |
| `nodes` | DOM nodes currently held by the page. |
| `uptimeSeconds` | Seconds since the kiosk window was last launched. |
| `reloadCount` | Reloads performed since the worker started (automatic + manual). |
| `lastReloadAt` / `lastReloadReason` | ISO-8601 time of, and the reason for, the most recent reload: `heap`, `nodes`, `age`, `manual`, `renderer-crashed`. |
| `lastError` | Most recent launch/guard error. |
| `config` | The settings currently in effect. |

## Methods

The worker registers seven JSON-RPC methods — all UI-facing. There are **no AI tools**, and the manifest asks only for the `network` permission:

| Method | Purpose |
| --- | --- |
| `start` | Open the saved URL in the kiosk window (a provided `url` is saved first). A launch failure is reported in the returned status, not thrown. |
| `stop` | Close the kiosk window and stop the guard; the login profile is kept for the next start. |
| `status` | Report the state snapshot described above. |
| `reload` | Reload the page now, with an optional free-text `reason` (the panel's reload button records `manual`). No-op when the kiosk is not running. |
| `getSettings` | Return the saved settings; the password is never included (`hasPassword` only). |
| `saveSettings` | Validate and persist the settings (merge semantics above); returns the effective config. |
| `detectBrowsers` | List the Chromium-based browsers found on this machine, most preferred first. |

See [Worker (JSON-RPC)](/en/plugins/worker) for the transport and [Manifest](/en/plugins/manifest) for the schema.

## Security notes

- **The login password is stored in the plugin's private data directory** (`settings.json`), created owner-only where POSIX permissions apply; on Windows the user-profile ACL of the data directory is the boundary.
- **The password is never returned by the RPC API** (`hasPassword` only), never logged, and never appears in an error message — even a DevTools error payload that would echo the login script is reported without its text. It travels only inside the DevTools message to the loopback browser.
- **The DevTools port is loopback-only with a per-launch random port.** `--remote-allow-origins` is deliberately not passed, so pages cannot drive the kiosk over DevTools.
- **`extraArgs` cannot override the kiosk's own wiring.** `--user-data-dir`, the debugging port/pipe, and switches that would weaken or defeat the kiosk (`--remote-allow-origins`, `--enable-automation`, `--disable-web-security`, `--disable-site-isolation-trials`, `--headless`, `--incognito`, `--guest`) are filtered out.
- **Kiosk mode is not an OS lockdown.** Alt+F4 and the OS key combination still reach the desktop; while auto-relaunch is on, closing the window just brings it back. Use the OS kiosk / assigned-access features for a true lockdown.

## Limitations

- A Chromium-family browser must be installed on the machine (Firefox is not supported).
- A dashboard that leaks faster than the sampling interval can still crash the tab — the guard reloads it and the watchdog restores the window, but the crash itself cannot be prevented.
- Stopping the host app also stops the guard: the worker's shutdown hook closes the kiosk browser, so the display never keeps running without its memory guard.
- In web (browser) mode the kiosk window opens on the machine running the **backend** — the plugin is meant for the desktop app running on the display machine.
- Automatic login cannot handle CAPTCHA, SMS codes, or SSO pop-ups. For non-standard login forms, set the field selectors; otherwise rely on the persistent profile keeping the session alive instead of re-login.

## Local verification

```bash
./mvnw -B -pl OfficialPlugins/plugin-webkiosk test
```

The end-to-end suite against a real (headless) browser is opt-in — the default build never launches a browser, and no test ever opens a visible kiosk window:

```bash
./mvnw -B -pl OfficialPlugins/plugin-webkiosk test \
  -Dfengyu.kiosk.liveTest=true -Dtest=KioskSessionLiveTest
```

## Next steps

- [Plugin Overview](/en/plugins/overview) — the shipped official set.
- [Built-in Browser Capability](/en/plugins/official-browser) — the automation capability, a different job.
- [UI Micro-frontend](/en/plugins/ui-microfrontend) — how the panel loads in the sandboxed iframe.
