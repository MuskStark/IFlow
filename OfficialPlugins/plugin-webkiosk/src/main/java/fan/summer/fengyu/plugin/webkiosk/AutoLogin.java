package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.time.Duration;
import java.util.regex.Pattern;

/**
 * Automatic login for the kiosk page: recognises the login page from its URL, fills the user and
 * password fields the way a real edit does (native value setter + {@code input}/{@code change}
 * events, so React/Vue controlled inputs accept it), submits the form, and waits for the page to
 * leave the login URL. Field selectors are optional — the defaults auto-detect the first visible
 * user/password inputs and a submit button.
 *
 * <p>The password only ever travels inside the DevTools message to the local browser; it is never
 * logged and never appears in an exception message.
 */
final class AutoLogin {

    /** Result of a submit attempt. */
    record Outcome(boolean submitted, String detail) {}

    private static final Duration FORM_WAIT = Duration.ofSeconds(20);
    private static final Duration LEAVE_WAIT = Duration.ofSeconds(30);
    private static final Duration CALL_TIMEOUT = Duration.ofSeconds(FORM_WAIT.getSeconds() + 5);

    private AutoLogin() {}

    /** true when {@code url} matches the configured login-page pattern. */
    static boolean isLoginPage(String url, Pattern pattern) {
        return url != null && pattern.matcher(url).find();
    }

    /**
     * Fills the login form on the current page and submits it. Page-side failures (no form found)
     * are reported through {@link Outcome#submitted()} rather than thrown.
     */
    static Outcome submit(CdpClient cdp, KioskSettings.LoginSettings login) {
        JsonElement result;
        try {
            result = cdp.evaluate(fillScript(login), true, CALL_TIMEOUT);
        } catch (CdpClient.CdpException rejected) {
            // DevTools error payloads can echo the evaluated script — which carries the password.
            // Report the failure without the message so the secret never reaches a log or response.
            return new Outcome(false, "the login script did not run on the page");
        }
        if (result == null || !result.isJsonObject()) {
            return new Outcome(false, "no result from the page");
        }
        JsonObject outcome = result.getAsJsonObject();
        if (!outcome.has("ok") || !outcome.get("ok").getAsBoolean()) {
            return new Outcome(false, text(outcome, "reason"));
        }
        if ("enter".equals(text(outcome, "mode"))) {
            pressEnter(cdp);
        }
        return new Outcome(true, "enter".equals(text(outcome, "mode")) ? "submitted with Enter" : "clicked submit");
    }

    /**
     * The login script with its arguments embedded as a JSON literal (Gson escapes the values, so
     * quotes and backslashes in a password cannot break out of the script).
     */
    static String fillScript(KioskSettings.LoginSettings login) {
        JsonObject args = new JsonObject();
        args.addProperty("user", login.username());
        args.addProperty("pass", login.password());
        args.addProperty("userSelector", blankToNull(login.userSelector()));
        args.addProperty("passwordSelector", blankToNull(login.passwordSelector()));
        args.addProperty("submitSelector", blankToNull(login.submitSelector()));
        args.addProperty("waitMs", FORM_WAIT.toMillis());
        return FILL_SCRIPT.replace("__ARGS__", args.toString());
    }

    /**
     * Blocks until the page URL stops matching {@code pattern}; false on timeout or when the
     * waiting thread was interrupted (a stop must not busy-spin out the rest of the deadline).
     */
    static boolean waitUntilLeftLogin(CdpClient cdp, Pattern pattern, Duration timeout) {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            try {
                JsonElement href = cdp.evaluate("location.href", false, Duration.ofSeconds(5));
                if (href == null || href.isJsonNull() || !isLoginPage(href.getAsString(), pattern)) {
                    return true;
                }
            } catch (CdpClient.CdpException navigating) {
                // a navigation in flight drops the evaluation context — that only happens when
                // the form went through, so treat it as having left the login page
                return true;
            }
            if (sleep(500)) {
                return false; // interrupted: the session is being stopped
            }
        }
        return false;
    }

    private static void pressEnter(CdpClient cdp) {
        JsonObject down = new JsonObject();
        down.addProperty("type", "keyDown");
        down.addProperty("key", "Enter");
        down.addProperty("code", "Enter");
        down.addProperty("windowsVirtualKeyCode", 13);
        down.addProperty("nativeVirtualKeyCode", 13);
        down.addProperty("text", "\r");
        down.addProperty("unmodifiedText", "\r");
        JsonObject up = new JsonObject();
        up.addProperty("type", "keyUp");
        up.addProperty("key", "Enter");
        up.addProperty("code", "Enter");
        up.addProperty("windowsVirtualKeyCode", 13);
        up.addProperty("nativeVirtualKeyCode", 13);
        cdp.call("Input.dispatchKeyEvent", down, Duration.ofSeconds(5));
        cdp.call("Input.dispatchKeyEvent", up, Duration.ofSeconds(5));
    }

    private static String text(JsonObject obj, String key) {
        return obj.has(key) && !obj.get(key).isJsonNull() ? obj.get(key).getAsString() : "";
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    /** Sleeps, reporting whether the wait was cut short by an interrupt. */
    private static boolean sleep(long ms) {
        try {
            Thread.sleep(ms);
            return false;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return true;
        }
    }

    private static final String FILL_SCRIPT = """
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
                if (selector) return document.querySelector(selector);
                return Array.from(document.querySelectorAll(fallback)).find(visible) || null;
              };
              const deadline = Date.now() + a.waitMs;
              let user = null; let pass = null;
              while (Date.now() < deadline) {
                try {
                  user = pick(a.userSelector, USER_FALLBACK);
                  pass = pick(a.passwordSelector, PASS_FALLBACK);
                } catch (e) {
                  return { ok: false, reason: 'invalid selector: ' + e.message };
                }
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
            """;
}
