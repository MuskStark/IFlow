/**
 * In-app pages for the kiosk window, rendered as `data:` URLs so a failure never leaves the
 * wall screen blank:
 *
 *  - the ERROR PAGE (main-frame load failed, or the load hung): title, host, human-readable
 *    reason, an automatic retry countdown and working Retry / Exit buttons. It is allowed
 *    past the kiosk's http(s)-only navigation guard as an explicit one-time exception (the
 *    entry navigates to it itself via `loadURL`, which never fires `will-navigate`; pages
 *    can only reach it through `__fengyuKioskAction`, which is never a navigation).
 *  - the EXIT OVERLAY, injected into real pages after every load: a small "退出大屏 / Exit"
 *    button in a closed shadow-DOM host (page CSS cannot restyle or hide it), invisible
 *    until the pointer moves and fading out after ~3s idle, plus the Esc-hold progress hint
 *    ("松开以取消 / release to cancel") the main process drives while Esc is held.
 *
 * Buttons never use any privileged bridge: they set `window.__fengyuKioskAction` ('retry' /
 * 'exit'), which the kiosk entry polls with `executeJavaScript` and clears. A compromised
 * page can at most set the same flag — the same actions the error page legitimately offers —
 * and nothing else: sandbox + contextIsolation stay on, there is still no preload, and the
 * http(s)-only `will-navigate` guard stays enforced for real pages.
 *
 * This module is pure (no Electron import) so the mapping and the page/overlay sources are
 * unit-testable without Electron.
 */

export type KioskFailureReasonKey = 'dns' | 'connect' | 'cert' | 'offline' | 'timeout' | 'generic'

export interface KioskFailureInfo {
  key: KioskFailureReasonKey
  /** Raw Chromium net-error name (or number) for the diagnostics line, '' when unknown. */
  code: string
}

/** Chromium net-error names that mean DNS resolution failed. */
const DNS_ERRORS = ['ERR_NAME_NOT_RESOLVED']
/** Names that mean "no network at all". */
const OFFLINE_ERRORS = ['ERR_INTERNET_DISCONNECTED']
/** Names that mean the server/network refused or dropped the connection. */
const CONNECT_ERRORS = [
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_FAILED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_TIMED_OUT',
  'ERR_PROXY_CONNECTION_FAILED',
]
/** Numeric Chromium net codes for the same buckets (fallback when the name is missing). */
const CODE_BUCKETS: Record<number, KioskFailureReasonKey> = {
  [-105]: 'dns', // ERR_NAME_NOT_RESOLVED
  [-106]: 'offline', // ERR_INTERNET_DISCONNECTED
  [-7]: 'connect', // ERR_TIMED_OUT
  [-100]: 'connect', // ERR_CONNECTION_CLOSED
  [-101]: 'connect', // ERR_CONNECTION_RESET
  [-102]: 'connect', // ERR_CONNECTION_REFUSED
  [-109]: 'connect', // ERR_ADDRESS_UNREACHABLE
  [-118]: 'connect', // ERR_CONNECTION_TIMED_OUT
  [-200]: 'cert', [-201]: 'cert', [-202]: 'cert', [-203]: 'cert', [-204]: 'cert',
  [-205]: 'cert', [-206]: 'cert', [-207]: 'cert', [-208]: 'cert', [-210]: 'cert', [-211]: 'cert',
}

/**
 * Map a `did-fail-load` (description like 'ERR_NAME_NOT_RESOLVED', numeric code) to a
 * human reason bucket. Certificate errors are everything matching ERR_CERT_* / ERR_SSL_*.
 * Unknown errors land in 'generic' with the code preserved for the diagnostics line.
 */
export function describeLoadFailure(description: string, errorCode: number): KioskFailureInfo {
  const name = /ERR_[A-Z0-9_]+/.exec(String(description))?.[0] ?? ''
  if (CODE_BUCKETS[errorCode]) return { key: CODE_BUCKETS[errorCode], code: name || String(errorCode) }
  if (DNS_ERRORS.includes(name)) return { key: 'dns', code: name }
  if (OFFLINE_ERRORS.includes(name)) return { key: 'offline', code: name }
  if (CONNECT_ERRORS.includes(name)) return { key: 'connect', code: name }
  if (name.startsWith('ERR_CERT_') || name.startsWith('ERR_SSL_')) return { key: 'cert', code: name }
  return { key: 'generic', code: name || (Number.isFinite(errorCode) && errorCode !== 0 ? String(errorCode) : '') }
}

/** Hostname of the kiosk URL for display; falls back to the raw input when unparseable. */
export function extractHost(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** Read-and-clear the button flag the error page and the exit overlay set. Main-process side. */
export const KIOSK_ACTION_POLL_SCRIPT
  = '(() => { const v = window.__fengyuKioskAction; window.__fengyuKioskAction = null; return typeof v === "string" ? v : null })()'

export interface KioskErrorPageParams {
  /** Displayed host of the dashboard URL that failed. */
  host: string
  reasonKey: KioskFailureReasonKey
  /** Diagnostics line (Chromium net-error name/code), '' to omit. */
  code: string
  /** Initial value of the automatic retry countdown, in seconds. */
  retrySeconds: number
  /** true → Chinese copy, false → English copy. */
  zh: boolean
}

const REASON_TEXT: Record<KioskFailureReasonKey, { zh: string; en: string }> = {
  dns: { zh: '未连接到内网或 DNS 无法解析', en: 'Not connected to the intranet, or the name could not be resolved' },
  connect: { zh: '无法连接到服务器', en: 'Could not connect to the server' },
  cert: { zh: '证书校验失败', en: 'Certificate verification failed' },
  offline: { zh: '网络未连接', en: 'No network connection' },
  timeout: { zh: '页面加载超时', en: 'The page took too long to load' },
  generic: { zh: '页面加载失败', en: 'The page failed to load' },
}

/**
 * Build the error page as a `data:` URL (self-contained, no network fetch). The page starts
 * an in-page countdown that sets `__fengyuKioskAction = 'retry'` at zero — the entry's own
 * backoff timer fires at the same moment, so the visual and the actual retry stay in step;
 * the Retry button short-circuits the countdown and the Exit button asks to leave.
 */
export function buildErrorPageUrl(p: KioskErrorPageParams): string {
  const t = (zh: string, en: string) => (p.zh ? zh : en)
  const title = t('无法打开大屏页面', 'Cannot open the dashboard')
  const reason = REASON_TEXT[p.reasonKey]?.[p.zh ? 'zh' : 'en'] ?? REASON_TEXT.generic.en
  const retryLabel = t('重试', 'Retry')
  const exitLabel = t('退出大屏', 'Exit')
  const codeLine = p.code
    ? `<p class="code" id="kiosk-code"></p>`
    : ''
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
html,body{margin:0;height:100%}
body{display:flex;align-items:center;justify-content:center;background:#101418;color:#e8eaed;
  font-family:system-ui,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif}
.card{max-width:560px;padding:40px 48px;text-align:center}
.icon{width:52px;height:52px;margin:0 auto 18px;border-radius:50%;background:#2b3138;color:#fbbc04;
  font-size:34px;line-height:52px;font-weight:700}
h1{font-size:22px;font-weight:600;margin:0 0 10px}
.host{font-size:14px;color:#9aa0a6;margin:0 0 4px;word-break:break-all}
.reason{font-size:15px;color:#e8eaed;margin:10px 0 2px}
.code{font-size:12px;color:#80868b;margin:2px 0 0;font-family:ui-monospace,monospace}
.countdown{font-size:13px;color:#9aa0a6;margin:22px 0 18px}
.btns{display:flex;gap:12px;justify-content:center}
button{font:inherit;font-size:14px;padding:8px 22px;border-radius:6px;cursor:pointer}
#kiosk-retry-btn{background:#8ab4f8;border:1px solid #8ab4f8;color:#101418}
#kiosk-exit-btn{background:transparent;border:1px solid #5f6368;color:#e8eaed}
button:hover{filter:brightness(1.1)}
</style></head><body><div class="card">
<div class="icon">!</div>
<h1 id="kiosk-title"></h1>
<p class="host" id="kiosk-host"></p>
<p class="reason" id="kiosk-reason"></p>
${codeLine}
<p class="countdown" id="kiosk-countdown"></p>
<div class="btns"><button id="kiosk-retry-btn"></button><button id="kiosk-exit-btn"></button></div>
</div>
<script>
window.__fengyuKioskAction = null;
window.__fengyuKioskErrorPage = true;
(function () {
  var TITLE = ${JSON.stringify(title)};
  var HOST = ${JSON.stringify(p.host)};
  var REASON = ${JSON.stringify(reason)};
  var CODE = ${JSON.stringify(p.code)};
  var RETRY_LABEL = ${JSON.stringify(retryLabel)};
  var EXIT_LABEL = ${JSON.stringify(exitLabel)};
  var COUNTDOWN = ${JSON.stringify(t('{n} 秒后自动重试', 'Retrying in {n}s'))};
  var DONE = ${JSON.stringify(t('正在重新连接…', 'Reconnecting…'))};
  document.getElementById('kiosk-title').textContent = TITLE;
  document.getElementById('kiosk-host').textContent = HOST;
  document.getElementById('kiosk-reason').textContent = REASON;
  if (CODE) document.getElementById('kiosk-code').textContent = CODE;
  var btnRetry = document.getElementById('kiosk-retry-btn');
  var btnExit = document.getElementById('kiosk-exit-btn');
  btnRetry.textContent = RETRY_LABEL;
  btnExit.textContent = EXIT_LABEL;
  var left = ${Math.max(1, Math.round(p.retrySeconds))};
  var el = document.getElementById('kiosk-countdown');
  var done = false;
  var fire = function () { if (!done) { done = true; window.__fengyuKioskAction = 'retry'; } };
  var render = function () { el.textContent = left <= 0 ? DONE : COUNTDOWN.replace('{n}', String(left)); };
  btnRetry.addEventListener('click', function () { left = 0; render(); fire(); });
  btnExit.addEventListener('click', function () { window.__fengyuKioskAction = 'exit'; });
  render();
  var timer = setInterval(function () {
    left -= 1;
    if (left <= 0) { clearInterval(timer); render(); fire(); } else { render(); }
  }, 1000);
})();
</script></body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)
}

export interface KioskOverlayParams {
  /** true → Chinese button/hint copy, false → English copy. */
  zh: boolean
}

/**
 * The exit overlay + Esc-hold hint, injected once per document. Everything renders inside a
 * CLOSED shadow root on a `#fengyu-kiosk-exit-host` element, so page CSS can neither restyle
 * nor hide the button, and the button's inline styles cannot be overridden by the page.
 * The button is invisible until the pointer moves and fades out after 3s idle, so it never
 * shows on an unattended screen. `window.__fengyuKioskEscHint(pct)` is driven by the main
 * process while Esc is held (pct 0–100; negative hides it again).
 */
export function buildExitOverlayScript(p: KioskOverlayParams): string {
  const exitLabel = p.zh ? '退出大屏' : 'Exit'
  const holdHint = p.zh ? '松开以取消' : 'Release to cancel'
  return `(function () {
  if (window.__fengyuKioskExitHost) return;
  window.__fengyuKioskExitHost = true;
  window.__fengyuKioskAction = window.__fengyuKioskAction || null;
  var host = document.createElement('div');
  host.id = 'fengyu-kiosk-exit-host';
  document.documentElement.appendChild(host);
  var shadow = host.attachShadow({ mode: 'closed' });
  var style = document.createElement('style');
  style.textContent = [
    ':host{all:initial}',
    ':host{position:fixed;top:12px;right:12px;z-index:2147483647;pointer-events:none;'
      // transform-origin + inline transform (set by the main process, see kiosk-zoom.ts)
      // keep the overlay at a constant on-screen size while the page layout zooms.
      + 'transform-origin:top right;'
      + 'font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
    'button{all:initial;pointer-events:auto;display:block;opacity:0;visibility:hidden;'
      + 'transition:opacity .4s ease;box-sizing:border-box;border:1px solid rgba(0,0,0,.15);'
      + 'background:rgba(255,255,255,.92);color:#1f2933;padding:6px 14px;border-radius:999px;'
      + 'font-size:13px;line-height:1.4;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)}',
    'button.show{opacity:.92;visibility:visible}',
    '#fengyu-kiosk-esc-hint{pointer-events:none;margin-top:6px;background:rgba(17,24,39,.85);color:#fff;'
      + 'font-size:12px;padding:6px 10px;border-radius:8px;visibility:hidden;min-width:96px;text-align:center}',
    '#fengyu-kiosk-esc-hint.show{visibility:visible}',
    '#fengyu-kiosk-esc-bar{height:3px;background:#4ade80;width:0%;border-radius:2px;margin-top:4px}',
  ].join('\\n');
  shadow.appendChild(style);
  var btn = document.createElement('button');
  btn.textContent = ${JSON.stringify(exitLabel)};
  shadow.appendChild(btn);
  var hint = document.createElement('div');
  hint.id = 'fengyu-kiosk-esc-hint';
  hint.textContent = ${JSON.stringify(holdHint)};
  var bar = document.createElement('div');
  bar.id = 'fengyu-kiosk-esc-bar';
  hint.appendChild(bar);
  shadow.appendChild(hint);
  var hideTimer = null;
  var poke = function () {
    btn.classList.add('show');
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(function () { btn.classList.remove('show'); }, 3000);
  };
  window.addEventListener('pointermove', poke, { passive: true });
  window.addEventListener('mousedown', poke, { passive: true });
  btn.addEventListener('click', function () { window.__fengyuKioskAction = 'exit'; });
  window.__fengyuKioskEscHint = function (pct) {
    if (typeof pct !== 'number' || pct < 0) { hint.classList.remove('show'); bar.style.width = '0%'; return; }
    hint.classList.add('show');
    bar.style.width = Math.min(100, pct) + '%';
  };
})();`
}
