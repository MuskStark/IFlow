/**
 * Automatic login for the kiosk page — a port of the reference implementation
 * `OfficialPlugins/plugin-webkiosk/src/main/java/fan/summer/fengyu/plugin/webkiosk/AutoLogin.java`
 * (READ-ONLY reference): recognise the login page from its URL pattern, fill the user and
 * password fields the way a real edit does (native value setter + `input`/`change` events, so
 * React/Vue controlled inputs accept it), then click the submit control — or press Enter in
 * the password field when no submit button is found.
 *
 * Secret handling (contract): the password only ever travels as a JSON literal argument
 * embedded in the fill script (`JSON.stringify`, exactly like the reference's Gson embedding)
 * — it is never interpolated into JavaScript source, never logged, and never placed in an
 * error message. `executeJavaScript` rejections can echo the evaluated script (which carries
 * the password), so they are replaced by a fixed, secret-free detail string.
 */

/** The page surface the login flow needs; satisfied by the real kiosk window handle. */
export interface KioskLoginPage {
  evaluate<T = unknown>(script: string): Promise<T>
  url(): string
  sendEnter(): void
}

export interface KioskLoginConfig {
  enabled: boolean
  username: string
  password: string
  userSelector: string
  passwordSelector: string
  submitSelector: string
  urlPattern: string
}

export interface LoginAttemptOutcome {
  submitted: boolean
  /** Secret-free human detail (fixed strings or page-reported reasons without values). */
  detail: string
}

/** How long the in-page script waits for the login fields to render (port of FORM_WAIT). */
const FORM_WAIT_MS = 20_000
/** How long to wait for the page to leave the login URL after a submit (port of LEAVE_WAIT). */
export const LEAVE_WAIT_MS = 30_000
/** Poll interval while waiting for the page to leave the login URL. */
const LEAVE_POLL_MS = 500

/**
 * Compile the configured login-page URL pattern (JS RegExp semantics, `find`-style — a
 * partial match anywhere in the URL). A blank or invalid pattern compiles to null and NEVER
 * matches, so a corrupt pattern disables auto-login instead of firing on every page.
 */
export function compileLoginPattern(pattern: string): RegExp | null {
  const source = typeof pattern === 'string' ? pattern.trim() : ''
  if (!source) return null
  try {
    return new RegExp(source)
  } catch {
    return null
  }
}

/** true when `url` matches the compiled login-page pattern. */
export function isLoginPage(url: string, pattern: RegExp | null): boolean {
  return !!pattern && typeof url === 'string' && url.length > 0 && pattern.test(url)
}

/**
 * The login fill script with its arguments embedded as ONE JSON literal (JSON.stringify
 * escapes quotes and backslashes, so a password containing quotes cannot break out of the
 * script — the same guarantee as the reference's Gson embedding). The replacer is a FUNCTION
 * on purpose: a string replacement would interpret `$&`/`` $` ``/`$'`/`$$` sequences inside a
 * password as substitution patterns and mangle the credential.
 */
export function buildFillScript(login: KioskLoginConfig): string {
  const args = {
    user: login.username,
    pass: login.password,
    userSelector: blankToNull(login.userSelector),
    passwordSelector: blankToNull(login.passwordSelector),
    submitSelector: blankToNull(login.submitSelector),
    waitMs: FORM_WAIT_MS,
  }
  return FILL_SCRIPT.replace('__ARGS__', () => JSON.stringify(args))
}

/**
 * Fills the login form on the current page and submits it. Page-side failures (no form
 * found) are reported through {@link LoginAttemptOutcome.submitted} rather than thrown.
 */
export async function attemptAutoLogin(
  page: KioskLoginPage,
  login: KioskLoginConfig,
): Promise<LoginAttemptOutcome> {
  let result: unknown
  try {
    result = await page.evaluate(buildFillScript(login))
  } catch {
    // DevTools/executeJavaScript error payloads can echo the evaluated script — which
    // carries the password. Report the failure without the message so the secret never
    // reaches a log, summary or status field.
    return { submitted: false, detail: 'the login script did not run on the page' }
  }
  if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true) {
    const reason = (result as { reason?: unknown } | null)?.reason
    return {
      submitted: false,
      detail: typeof reason === 'string' && reason ? reason : 'no result from the page',
    }
  }
  const mode = (result as { mode?: unknown }).mode
  if (mode === 'enter') {
    page.sendEnter()
    return { submitted: true, detail: 'submitted with Enter' }
  }
  return { submitted: true, detail: 'clicked submit' }
}

/**
 * Blocks (polling) until the page URL stops matching the login pattern; false on timeout.
 * An evaluate failure while polling means a navigation took the evaluation context away —
 * that only happens once the form went through, so it counts as having left.
 */
export async function waitUntilLeftLogin(
  page: KioskLoginPage,
  pattern: RegExp | null,
  timeoutMs: number = LEAVE_WAIT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let href: string
    try {
      href = String((await page.evaluate('location.href')) ?? '')
    } catch {
      return true
    }
    if (!isLoginPage(href, pattern)) return true
    await sleep(LEAVE_POLL_MS)
  }
  return false
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function blankToNull(value: string): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Port of AutoLogin.java's FILL_SCRIPT (selector defaults, visibility checks, native value
 * setter + input/change events, submit-button text heuristic, Enter fallback). One deliberate
 * deviation: an invalid CUSTOM selector is swallowed by `pick` (the reference let the
 * querySelector error escape into the reason) — querySelector error messages echo the
 * selector, and keeping every failure reason fixed keeps the secret-free detail guarantee.
 */
const FILL_SCRIPT = `
(async () => {
  const a = __ARGS__;
  if (typeof a.user !== 'string' || typeof a.pass !== 'string') return { ok: false, reason: 'missing credentials' };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const USER_FALLBACK = 'input[type="email"],input[type="text"],input[autocomplete="username"],input[name*="user" i],input[name*="account" i],input[name*="login" i],input[name*="mobile" i],input[name*="phone" i]';
  const PASS_FALLBACK = 'input[type="password"]';
  const SUBMIT_FALLBACK = 'button[type="submit"],input[type="submit"],button:not([type]),[role="button"]';
  const pick = (selector, fallback) => {
    try {
      if (selector) return document.querySelector(selector);
      return Array.from(document.querySelectorAll(fallback)).find(visible) || null;
    } catch (e) {
      return null;
    }
  };
  const deadline = Date.now() + a.waitMs;
  let user = null; let pass = null;
  while (Date.now() < deadline) {
    user = pick(a.userSelector, USER_FALLBACK);
    pass = pick(a.passwordSelector, PASS_FALLBACK);
    if (user && pass) break;
    await sleep(200);
  }
  if (!pass) return { ok: false, reason: 'password field not found' };
  if (!user) return { ok: false, reason: 'user field not found' };
  const setValue = (el, value) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  setValue(user, a.user);
  setValue(pass, a.pass);
  let submit = null;
  try {
    submit = a.submitSelector ? document.querySelector(a.submitSelector) : null;
    if (!submit && !a.submitSelector) {
      submit = Array.from(document.querySelectorAll(SUBMIT_FALLBACK)).filter(visible)
        .find((b) => /登录|登陆|login|log in|sign in|确定|下一步|next/i.test(b.innerText || b.value || '')) || null;
    }
  } catch (e) {
    submit = null;
  }
  if (submit && visible(submit)) { submit.click(); return { ok: true, mode: 'click' }; }
  pass.focus();
  return { ok: true, mode: 'enter' };
})()
`
