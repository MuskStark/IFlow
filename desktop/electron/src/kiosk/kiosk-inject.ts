/**
 * Generic kiosk page-injection + event channel (pure builders + validation — no Electron
 * import, unit-testable without a window). This is the extension surface that lets kiosk
 * FEATURES ship as plugin updates: the shell only provides the generic mechanism here,
 * never a concrete UI feature.
 *
 *  - PERSISTENT INJECTIONS: named css/script items the shell applies to every REAL page
 *    load (did-finish-load) of a kiosk — including after guard reloads and crash
 *    relaunches — until removed or the kiosk closes. css lands in a dedicated `<style>`
 *    element keyed by the injection name (re-applying REPLACES its content); script runs
 *    in the page's MAIN world through `executeJavaScript`, one evaluate per half so a
 *    syntactically broken script cannot take down another injection's css.
 *  - EVENT CHANNEL: the shell itself defines NO page-global API. It only dispatches DOM
 *    events on `window`:
 *
 *        new CustomEvent('fengyu:kiosk', { detail })
 *
 *    Injected scripts subscribe with `window.addEventListener('fengyu:kiosk', (e) => …)`.
 *    The exact detail shapes (the contract for every injected script):
 *
 *        { type: 'load' }                 — a real page finished loading; dispatched BEFORE
 *                                           the persistent injections of that load run
 *        { type: 'zoom', factor: 1.1 }    — layout zoom changed (1 = 100 %)
 *        { type: 'reload', reason: 'heap' } — the shell reloaded the page (guard threshold,
 *                                           manual reload, crash recovery)
 *        { type: 'state', state: 'running' } — the kiosk lifecycle state changed
 *                                           ('running' | 'restarting' | 'stopped')
 *
 *    Because injected scripts attach through `executeJavaScript` (main world) and may run
 *    long after the events they care about fired, {@link buildKioskEventScript} — the ONE
 *    script the shell evaluates per event — first installs a tiny replay bootstrap (the
 *    only page-global the shell ever creates): `window.__fengyuKioskEvents`, a
 *    non-enumerable getter that always exposes the LAST event per type as an array of
 *    `{ type, detail }` in first-seen order, so a later-injected script still sees e.g.
 *    the running state it missed.
 */

import type { KioskState } from './kiosk-manager'

/** Per-injection content cap: css + script together, in UTF-8 bytes. */
export const INJECTION_MAX_BYTES = 256 * 1024

/** Injection names must match this exactly (usable inside a DOM id and a registry key). */
export const INJECTION_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/** One persistent injection item (`kiosk_open.inject[]`, `kiosk_inject`). */
export interface KioskInjection {
  /** Unique per kiosk; also keys the css `<style>` element inside the page. */
  name: string
  /** css applied (and re-applied) on every real page load; '' = none. */
  css: string
  /** Script evaluated in the page's main world on every real page load; '' = none. */
  script: string
}

/** true when the name is usable in a DOM id/selector and as the registry key. */
export function isValidInjectionName(name: string): boolean {
  return INJECTION_NAME_PATTERN.test(name)
}

/** true when the combined css+script content fits the documented per-item cap. */
export function injectionWithinCap(css: string, script: string): boolean {
  return Buffer.byteLength(css + script, 'utf8') <= INJECTION_MAX_BYTES
}

/** DOM id of the `<style>` element that carries one injection's css (name is id-safe). */
export function injectionStyleId(name: string): string {
  return `fengyu-kiosk-inject-css-${name}`
}

/**
 * The css half of one injection: (re)install the named `<style>` element with the given
 * content; EMPTY css removes the element instead. The name is validated against
 * {@link INJECTION_NAME_PATTERN}, so it is safe inside both the element id and the
 * `getElementById` argument — no escaping beyond the JSON string literal is needed.
 */
export function buildInjectionCssScript(name: string, css: string): string {
  const styleId = injectionStyleId(name)
  if (!css) {
    return `(function () {
  var el = document.getElementById(${JSON.stringify(styleId)});
  if (el) el.remove();
})();`
  }
  return `(function () {
  var el = document.getElementById(${JSON.stringify(styleId)});
  if (!el) {
    el = document.createElement('style');
    el.id = ${JSON.stringify(styleId)};
    document.documentElement.appendChild(el);
  }
  el.textContent = ${JSON.stringify(css)};
})();`
}

/** The exact `fengyu:kiosk` CustomEvent detail shapes (see the module doc block). */
export type KioskEventDetail =
  | { type: 'load' }
  | { type: 'zoom'; factor: number }
  | { type: 'reload'; reason: string }
  | { type: 'state'; state: KioskState }

/**
 * ONE evaluate per shell event: installs the replay bootstrap (idempotent per document)
 * and then dispatches the CustomEvent. Kept in a single script so the bootstrap can never
 * lag the very first event of a fresh document.
 */
export function buildKioskEventScript(detail: KioskEventDetail): string {
  return `(function () {
  if (!window.__fengyuKioskEvents) {
    var latest = Object.create(null);
    var order = [];
    var capture = function (e) {
      var t = e && e.detail && e.detail.type;
      if (!t) return;
      if (!latest[t]) {
        latest[t] = { type: t, detail: e.detail };
        order.push(latest[t]);
      } else {
        latest[t].detail = e.detail;
      }
    };
    window.addEventListener('fengyu:kiosk', capture, true);
    Object.defineProperty(window, '__fengyuKioskEvents', {
      get: function () {
        return order.map(function (x) { return { type: x.type, detail: x.detail }; });
      },
      configurable: false,
    });
  }
  try {
    window.dispatchEvent(new CustomEvent('fengyu:kiosk', { detail: ${JSON.stringify(detail)} }));
  } catch (e) { /* a dying document cannot dispatch; the next load re-reports */ }
})();`
}
