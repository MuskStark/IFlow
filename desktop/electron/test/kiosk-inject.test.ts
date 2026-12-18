import { describe, it, expect } from 'vitest'

import {
  buildInjectionCssScript,
  buildKioskEventScript,
  injectionStyleId,
  injectionWithinCap,
  isValidInjectionName,
  INJECTION_MAX_BYTES,
  INJECTION_NAME_PATTERN,
} from '../src/kiosk/kiosk-inject'

describe('injection validation', () => {
  it('accepts exactly the documented name shape [A-Za-z0-9._-]{1,64}', () => {
    expect(INJECTION_NAME_PATTERN.source).toBe('^[A-Za-z0-9._-]{1,64}$')
    for (const good of ['a', 'branding.css', 'My_Widget-2', 'x'.repeat(64)]) {
      expect(isValidInjectionName(good)).toBe(true)
    }
    for (const bad of ['', 'x'.repeat(65), 'has space', 'slash/ed', 'semi;colon', 'uniöp', '<script>']) {
      expect(isValidInjectionName(bad)).toBe(false)
    }
  })

  it('caps the combined css + script content at 256 KiB (UTF-8 bytes)', () => {
    expect(INJECTION_MAX_BYTES).toBe(256 * 1024)
    expect(injectionWithinCap('', 'x'.repeat(INJECTION_MAX_BYTES))).toBe(true)
    expect(injectionWithinCap('', 'x'.repeat(INJECTION_MAX_BYTES + 1))).toBe(false)
    // The cap counts css + script TOGETHER and measures UTF-8 bytes, not chars.
    expect(injectionWithinCap('y'.repeat(INJECTION_MAX_BYTES - 1), 'x')).toBe(true)
    expect(injectionWithinCap('ä'.repeat((INJECTION_MAX_BYTES / 2) - 1), 'ä')).toBe(true) // 2 bytes each
    expect(injectionWithinCap('ä'.repeat((INJECTION_MAX_BYTES / 2) + 1), '')).toBe(false) // one char over
  })

  it('keys the css style element by the injection name (DOM-id safe)', () => {
    expect(injectionStyleId('branding.css')).toBe('fengyu-kiosk-inject-css-branding.css')
  })
})

describe('injection css script', () => {
  it('creates and fills the named style element, embedding the css as a JSON literal', () => {
    const script = buildInjectionCssScript('badge', '.badge { color: red }')
    expect(script).toContain(`getElementById(${JSON.stringify(injectionStyleId('badge'))})`)
    expect(script).toContain("document.createElement('style')")
    expect(script).toContain(JSON.stringify('.badge { color: red }'))
    // $-substitution sequences must survive as data, not be interpreted.
    expect(buildInjectionCssScript('badge', '$& $` $$')).toContain(JSON.stringify('$& $` $$'))
  })

  it('replaces the content of an existing element (replace semantics per document)', () => {
    const script = buildInjectionCssScript('badge', '.v2 {}')
    // Same getElementById target, then a plain textContent overwrite — no duplicate elements.
    expect(script).toContain('el.textContent =')
    expect(script).toContain('if (!el)')
  })

  it('removes the style element for empty css (remove/replacement cleanup)', () => {
    const script = buildInjectionCssScript('badge', '')
    expect(script).toContain('el.remove()')
    expect(script).not.toContain("createElement('style')")
  })
})

describe('fengyu:kiosk event channel script', () => {
  it('dispatches the exact documented detail shapes as JSON literals', () => {
    expect(buildKioskEventScript({ type: 'load' })).toContain(`detail: ${JSON.stringify({ type: 'load' })}`)
    expect(buildKioskEventScript({ type: 'zoom', factor: 1.21 }))
      .toContain(`detail: ${JSON.stringify({ type: 'zoom', factor: 1.21 })}`)
    expect(buildKioskEventScript({ type: 'reload', reason: 'heap' }))
      .toContain(`detail: ${JSON.stringify({ type: 'reload', reason: 'heap' })}`)
    expect(buildKioskEventScript({ type: 'state', state: 'running' }))
      .toContain(`detail: ${JSON.stringify({ type: 'state', state: 'running' })}`)
    // Every event rides on the one CustomEvent name the contract pins.
    expect(buildKioskEventScript({ type: 'load' })).toContain("new CustomEvent('fengyu:kiosk'")
    expect(buildKioskEventScript({ type: 'load' })).toContain('window.dispatchEvent(')
  })

  it('installs the replay bootstrap: a listener plus a non-enumerable __fengyuKioskEvents getter', () => {
    const script = buildKioskEventScript({ type: 'load' })
    expect(script).toContain("addEventListener('fengyu:kiosk'")
    expect(script).toContain('__fengyuKioskEvents')
    expect(script).toContain('Object.defineProperty(window')
    // Latest-wins per type: the capture replaces the detail of a seen type.
    expect(script).toContain('latest[t].detail = e.detail')
    // Guarded dispatch: a dying document cannot break the shell.
    expect(script).toContain('} catch (e)')
  })
})
