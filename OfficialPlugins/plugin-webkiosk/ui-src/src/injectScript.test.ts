/**
 * Runs the SHIPPED injection script (the worker jar's kiosk/ui-inject.js resource) under jsdom
 * with a minimal fake page DOM — no Electron, no real browser — to pin the page-side behaviour
 * the worker bakes in: panel toggle + persistence, zoom badge, reload bookkeeping and the
 * auto-enter step walker (login guard, done pattern, required-step failure, SPA navigation,
 * retry). Content assertions read the script's page-global mirrors, because the panel and the
 * badge live in CLOSED shadow roots on purpose.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'

// The shipped resource of the worker jar, resolved from the ui-src cwd (vitest runs there;
// same cwd-relative style as officialSdk.test.ts).
const SCRIPT_PATH = path.resolve(process.cwd(), '../src/main/resources/kiosk/ui-inject.js')
const SCRIPT = fs.readFileSync(SCRIPT_PATH, 'utf8')

interface Step {
  selector: string
  waitMs?: number
  required?: boolean
}

interface UiConfig {
  version: string
  monitorKey: string
  login: { enabled: boolean; urlPattern: string }
  heapLimitMb: number
  nodeLimit: number
  reloadCount: number
  lastReloadReason: string
  lastReloadAt: number
  zoomFactor: number
  enter: {
    enabled: boolean
    steps: Step[]
    doneUrlPattern: string
    appearanceTimeoutMs: number
    pollMs: number
  }
}

/**
 * The jsdom realm window, loosely typed on purpose: each JSDOM() builds its own realm, so
 * the vitest-global DOM types do not line up with the page realm and the script's page
 * globals are read as plain properties.
 */
type KioskWindow = any

const BASE_CONFIG: UiConfig = {
  version: 'vtest1',
  monitorKey: 'webkiosk.ui.monitor',
  login: { enabled: false, urlPattern: 'login' },
  heapLimitMb: 1000,
  nodeLimit: 10000,
  reloadCount: 4,
  lastReloadReason: 'heap',
  lastReloadAt: Date.now() - 30_000,
  zoomFactor: 1,
  enter: {
    enabled: true,
    steps: [],
    doneUrlPattern: '',
    appearanceTimeoutMs: 1500,
    pollMs: 25,
  },
}

function evaluate(dom: JSDOM, config: UiConfig): void {
  // Java's String.replace is global (KioskUiAssets swaps every occurrence — the token also
  // appears in the header comment), so mirror that here.
  dom.window.eval(SCRIPT.split('__FENGYU_UI_CONFIG__').join(JSON.stringify(config)))
}

/** A fake kiosk page; every element with an id counts its synthetic clicks. */
function loadPage(config: UiConfig, body = '', url = 'https://dash.example.test/screen'): {
  window: KioskWindow
  document: Document
} {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  const document = dom.window.document
  // jsdom has no layout engine: rects come back 0×0 and performance.memory is absent
  // (the panel's memory row renders "—"). Give the fake targets a real-ish rect and count
  // their synthetic clicks BEFORE the script runs (the walker starts on install).
  for (const el of Array.from(document.querySelectorAll('[id]')) as Element[]) {
    el.getBoundingClientRect = () =>
      ({ width: 100, height: 30, top: 0, left: 0, right: 100, bottom: 30, x: 0, y: 0 }) as unknown as DOMRect
    el.addEventListener('click', () => {
      el.setAttribute('data-clicked', String(Number(el.getAttribute('data-clicked') ?? '0') + 1))
    })
  }
  evaluate(dom, config)
  return { window: dom.window as KioskWindow, document }
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function clicks(document: Document, id: string): number {
  return Number(document.getElementById(id)?.getAttribute('data-clicked') ?? '0')
}

describe('injected kiosk UI script (shipped resource, jsdom)', () => {
  it('is idempotent per fingerprint and rebuilds on a new one', () => {
    const { window, document } = loadPage(BASE_CONFIG)
    expect(document.getElementById('webkiosk-ui-host')).not.toBeNull()
    expect(window.__fengyuKioskUiVersion).toBe('vtest1')

    // Same fingerprint: re-running the script in the SAME page must be a no-op
    // (still exactly one host, still the same install).
    const same = new JSDOM('<html><body></body></html>', {
      url: 'https://dash.example.test/screen',
      runScripts: 'outside-only',
    })
    evaluate(same, BASE_CONFIG)
    evaluate(same, BASE_CONFIG)
    expect(same.window.document.querySelectorAll('#webkiosk-ui-host')).toHaveLength(1)
    expect((same.window as KioskWindow).__fengyuKioskUiVersion).toBe('vtest1')

    // A new fingerprint (a settings change re-applied to a live page): the old install is
    // disposed and rebuilt — still exactly one host, new version marker.
    const rebuilt = new JSDOM('<html><body></body></html>', {
      url: 'https://dash.example.test/screen',
      runScripts: 'outside-only',
    })
    evaluate(rebuilt, BASE_CONFIG)
    evaluate(rebuilt, { ...BASE_CONFIG, version: 'vtest2' })
    expect(rebuilt.window.document.querySelectorAll('#webkiosk-ui-host')).toHaveLength(1)
    expect((rebuilt.window as KioskWindow).__fengyuKioskUiVersion).toBe('vtest2')
  })

  it('keeps the panel hidden by default, toggles it with Ctrl/Cmd+Alt+M and persists the flag', async () => {
    const { window, document } = loadPage(BASE_CONFIG)
    const host = document.getElementById('webkiosk-ui-host') as HTMLElement
    expect(host.style.display).toBe('none')
    expect(window.__fengyuKioskUiPanel?.visible).toBe(false)

    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'm', ctrlKey: true, altKey: true, bubbles: true }))
    await tick(10)
    expect(host.style.display).toBe('')
    expect(window.__fengyuKioskUiPanel?.visible).toBe(true)
    expect(window.localStorage.getItem(BASE_CONFIG.monitorKey)).toBe('1')

    // The toggle also works with the Mac meta key.
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'M', metaKey: true, altKey: true, bubbles: true }))
    await tick(10)
    expect(host.style.display).toBe('none')
    expect(window.__fengyuKioskUiPanel?.visible).toBe(false)
    expect(window.localStorage.getItem(BASE_CONFIG.monitorKey)).toBe('0')

    // A fresh page on the same origin with the persisted flag = 1 shows the panel without a
    // keystroke (the flag survives guard reloads and app restarts by design).
    const dom = new JSDOM('<html><body></body></html>', {
      url: 'https://dash.example.test/screen',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    })
    const storage = dom.window.localStorage
    storage.setItem(BASE_CONFIG.monitorKey, '1')
    evaluate(dom, BASE_CONFIG)
    expect((dom.window.document.getElementById('webkiosk-ui-host') as HTMLElement).style.display).toBe('')
    expect((dom.window as KioskWindow).__fengyuKioskUiPanel?.visible).toBe(true)
  })

  it('renders the panel rows with baked values and "—" for unavailable memory', async () => {
    const body = '<div id="a"></div><div id="b"></div>'
    const { window, document } = loadPage(BASE_CONFIG, body)
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'm', ctrlKey: true, altKey: true, bubbles: true }))
    await tick(50)
    const text = window.__fengyuKioskUiPanel?.text ?? ''
    expect(text).toContain('Kiosk monitor')
    expect(text).toContain('dash.example.test')
    expect(text).toContain('4 · memory limit')
    expect(text).toContain('100%')
    expect(text).toContain('—') // no performance.memory in jsdom
    expect((document.getElementById('webkiosk-ui-host') as HTMLElement).style.transform).toBe('')
  })

  it('shows a fading zoom badge on live zoom events and compensates the panel scale', async () => {
    const { window, document } = loadPage(BASE_CONFIG)
    const badge = document.getElementById('webkiosk-ui-badge') as HTMLElement
    expect(window.__fengyuKioskUiBadge?.visible).toBe(false)

    window.dispatchEvent(new window.CustomEvent('fengyu:kiosk', { detail: { type: 'zoom', factor: 1.1 } }))
    await tick(10)
    expect(badge.style.display).toBe('')
    expect(window.__fengyuKioskUiBadge?.text).toBe('110%')
    expect(badge.style.transform).toContain('0.9091')

    // While the panel is hidden the scale simply applies on the next render (showing it).
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'm', ctrlKey: true, altKey: true, bubbles: true }))
    await tick(10)
    expect((document.getElementById('webkiosk-ui-host') as HTMLElement).style.transform).toContain('0.9091')

    await tick(2300)
    expect(badge.style.display).toBe('none')
    expect(window.__fengyuKioskUiBadge?.visible).toBe(false)
  })

  it('bumps reload bookkeeping on reload events and seeds it from the baked config', async () => {
    const { window } = loadPage(BASE_CONFIG)
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'm', ctrlKey: true, altKey: true, bubbles: true }))
    await tick(30)
    expect(window.__fengyuKioskUiPanel?.text).toContain('4 · memory limit')

    window.dispatchEvent(new window.CustomEvent('fengyu:kiosk', { detail: { type: 'reload', reason: 'manual' } }))
    await tick(30)
    expect(window.__fengyuKioskUiPanel?.text).toContain('5 · manual')

    // The bookkeeping persists into sessionStorage for the next document (guard reloads).
    expect(window.sessionStorage.getItem('webkiosk.ui.reloads')).toContain('"count":5')
  })

  it('walks the steps on load, clicking visible elements in order', async () => {
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: {
        ...BASE_CONFIG.enter,
        steps: [
          { selector: '#nav-tab', waitMs: 10, required: true },
          { selector: 'button.present', waitMs: 10, required: true },
        ],
      },
    }
    const body = '<div id="nav-tab">tab</div><button id="go" class="present">present</button>'
    const { window, document } = loadPage(config, body)
    await tick(400)
    expect(clicks(document, 'nav-tab')).toBeGreaterThan(0)
    expect(clicks(document, 'go')).toBeGreaterThan(0)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')
  })

  it('stops when the URL matches the done pattern and never clicks there', async () => {
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: {
        ...BASE_CONFIG.enter,
        doneUrlPattern: 'bigscreen',
        steps: [{ selector: '#nav-tab', waitMs: 10, required: true }],
      },
    }
    const { window, document } = loadPage(config, '<div id="nav-tab">tab</div>', 'https://dash.example.test/bigscreen')
    await tick(300)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')
    expect(clicks(document, 'nav-tab')).toBe(0)
  })

  it('never clicks while auto-login is on and the URL matches the login pattern', async () => {
    const config: UiConfig = {
      ...BASE_CONFIG,
      login: { enabled: true, urlPattern: 'login' },
      enter: { ...BASE_CONFIG.enter, steps: [{ selector: '#nav-tab', waitMs: 10, required: true }] },
    }
    const { window, document } = loadPage(config, '<div id="nav-tab">tab</div>', 'https://dash.example.test/auth/login')
    await tick(300)
    expect(window.__fengyuKioskEnterResult?.state).toBe('not-run')
    expect(clicks(document, 'nav-tab')).toBe(0)
  })

  it('reports a failed run with the step index when a required element never appears', async () => {
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: {
        ...BASE_CONFIG.enter,
        appearanceTimeoutMs: 200,
        pollMs: 20,
        steps: [
          { selector: '#nav-tab', waitMs: 10, required: true },
          { selector: '#missing', waitMs: 10, required: true },
        ],
      },
    }
    const body = '<div id="nav-tab">tab</div>'
    const { window, document } = loadPage(config, body)
    await tick(1200)
    expect(clicks(document, 'nav-tab')).toBeGreaterThan(0)
    const result = window.__fengyuKioskEnterResult
    expect(result?.state).toBe('failed')
    expect(result?.step).toBe(1)
    expect(result?.reason).toContain('15 s')
  })

  it('skips a non-required missing step and continues', async () => {
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: {
        ...BASE_CONFIG.enter,
        appearanceTimeoutMs: 150,
        pollMs: 20,
        steps: [
          { selector: '#missing', waitMs: 10, required: false },
          { selector: '#go', waitMs: 10, required: true },
        ],
      },
    }
    const body = '<button id="go">go</button>'
    const { window, document } = loadPage(config, body)
    await tick(1200)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')
    expect(clicks(document, 'go')).toBeGreaterThan(0)
  })

  it('re-runs the steps on SPA-style URL changes', async () => {
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: {
        ...BASE_CONFIG.enter,
        doneUrlPattern: 'bigscreen',
        steps: [{ selector: '#nav-tab', waitMs: 10, required: true }],
      },
    }
    const body = '<div id="nav-tab">tab</div>'
    const { window, document } = loadPage(config, body)
    await tick(400)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done') // steps clicked on the first load
    const firstRunClicks = clicks(document, 'nav-tab')
    expect(firstRunClicks).toBeGreaterThan(0)

    // SPA navigation: the (wrapped) pushState restarts the walk on the new URL — which now
    // matches the done pattern, so the run finishes without clicking again.
    window.history.pushState({}, '', 'https://dash.example.test/bigscreen')
    await tick(700)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')
    expect(clicks(document, 'nav-tab')).toBe(firstRunClicks)
  })

  it('re-runs the steps through the retry global', async () => {
    const body = '<div id="nav-tab">tab</div>'
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: { ...BASE_CONFIG.enter, steps: [{ selector: '#nav-tab', waitMs: 10, required: true }] },
    }
    const { window, document } = loadPage(config, body)
    await tick(400)
    const before = clicks(document, 'nav-tab')
    expect(before).toBeGreaterThan(0)

    window.__fengyuKioskUiRetryEnter?.()
    await tick(400)
    expect(clicks(document, 'nav-tab')).toBeGreaterThan(before)
  })

  it('stays inert without the steps feature: report says not-run, nothing is clicked', async () => {
    const body = '<div id="nav-tab">tab</div>'
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: { ...BASE_CONFIG.enter, enabled: false, steps: [] },
    }
    const { window, document } = loadPage(config, body)
    await tick(100)
    expect(window.__fengyuKioskEnterResult?.state).toBe('not-run')
    expect(clicks(document, 'nav-tab')).toBe(0)
  })

  it('does NOT click-loop when a sticky SPA tab re-pushes its own URL', async () => {
    // The loop shape the restart guard exists for: the step's selector stays clickable and
    // every click pushes the SAME route (location.href unchanged). Before the guard, every
    // pushState restarted the walk from step 0 → re-click → pushState → … forever.
    const body = '<div id="nav-tab">tab</div>'
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: { ...BASE_CONFIG.enter, steps: [{ selector: '#nav-tab', waitMs: 10, required: true }] },
    }
    const { window, document } = loadPage(config, body)
    // The fake tab re-pushes its own route on click (a same-URL pushState).
    document.getElementById('nav-tab')!.addEventListener('click', () => {
      window.history.pushState({}, '', '/screen')
    })
    await tick(500)
    const afterFirstRun = clicks(document, 'nav-tab')
    expect(afterFirstRun).toBe(1)

    // Several in-page re-pushes of the SAME URL (what a navigation event storm looks like):
    // none of them may restart the walk, so the click count stays at exactly one.
    for (let i = 0; i < 5; i++) {
      window.history.pushState({}, '', '/screen')
      await tick(400)
    }
    expect(clicks(document, 'nav-tab')).toBe(1)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')
  })

  it('restarts the walk when the URL actually changes', async () => {
    const body = '<div id="nav-tab">tab</div>'
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: { ...BASE_CONFIG.enter, steps: [{ selector: '#nav-tab', waitMs: 10, required: true }] },
    }
    const { window, document } = loadPage(config, body)
    await tick(400)
    expect(clicks(document, 'nav-tab')).toBe(1)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')

    // A REAL navigation to a fresh URL (pushed by the SPA itself, not by the walk) restarts
    // the steps: the run re-clicks the selector on the new page.
    window.history.pushState({}, '', '/other-view')
    await tick(700)
    expect(clicks(document, 'nav-tab')).toBe(2)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')
  })

  it('caps SPA-navigation restarts per page load; only an explicit retry re-runs after that', async () => {
    const body = '<div id="nav-tab">tab</div>'
    const config: UiConfig = {
      ...BASE_CONFIG,
      enter: { ...BASE_CONFIG.enter, steps: [{ selector: '#nav-tab', waitMs: 10, required: true }] },
    }
    const { window, document } = loadPage(config, body)
    await tick(400)
    expect(clicks(document, 'nav-tab')).toBe(1) // the load run

    // Nine genuine URL moves (each a fresh route): the walk restarts for the first five,
    // then the cap kicks in and no further auto-restart happens.
    for (let i = 1; i <= 9; i++) {
      window.history.pushState({}, '', `/route-${i}`)
      await tick(400)
    }
    // 1 load run + 5 capped auto-restarts — NOT 10.
    expect(clicks(document, 'nav-tab')).toBe(6)
    expect(window.__fengyuKioskEnterResult?.state).toBe('done')

    // Only an explicit retry works past the cap.
    window.__fengyuKioskUiRetryEnter?.()
    await tick(400)
    expect(clicks(document, 'nav-tab')).toBe(7)
  }, 20_000)

  it('re-installation tears the old listener set down: the hotkey toggles exactly once', async () => {
    const body = '<div id="nav-tab">tab</div>'
    const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
      url: 'https://dash.example.test/screen',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    })
    const document = dom.window.document
    for (const el of Array.from(document.querySelectorAll('[id]')) as Element[]) {
      el.getBoundingClientRect = () =>
        ({ width: 100, height: 30, top: 0, left: 0, right: 100, bottom: 30, x: 0, y: 0 }) as unknown as DOMRect
    }

    // Install THREE times (two fingerprint changes → two dispose/rebuild cycles).
    evaluate(dom, BASE_CONFIG)
    evaluate(dom, { ...BASE_CONFIG, version: 'vtest2' })
    evaluate(dom, { ...BASE_CONFIG, version: 'vtest3' })
    expect(document.querySelectorAll('#webkiosk-ui-host')).toHaveLength(1)

    // Count how many LIVE keydown handler sets react to one press: every handler set calls
    // e.preventDefault() after its modifier check, so a leaked old closure would push the
    // count past 1. The disposed sets must not react at all (and the mirror must show the
    // panel toggled exactly once, not flicker N times).
    const press = async (key: string, meta: boolean): Promise<number> => {
      const event = new dom.window.KeyboardEvent('keydown', {
        key, ctrlKey: !meta, metaKey: meta, altKey: true, bubbles: true,
      })
      let handled = 0
      const original = event.preventDefault.bind(event)
      ;(event as unknown as { preventDefault: () => void }).preventDefault = () => {
        handled += 1
        original()
      }
      dom.window.dispatchEvent(event)
      await tick(30)
      return handled
    }

    expect(await press('m', false)).toBe(1)
    expect((dom.window as KioskWindow).__fengyuKioskUiPanel?.visible).toBe(true)

    expect(await press('M', true)).toBe(1)
    expect((dom.window as KioskWindow).__fengyuKioskUiPanel?.visible).toBe(false)
  })
})
