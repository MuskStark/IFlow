import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  attemptAutoLogin,
  buildFillScript,
  compileLoginPattern,
  isLoginPage,
  waitUntilLeftLogin,
  type KioskLoginPage,
} from '../src/kiosk/kiosk-autologin'

const LOGIN = {
  enabled: true,
  username: 'wall-user',
  password: 's3cret-pw',
  userSelector: '',
  passwordSelector: '',
  submitSelector: '#submit-btn',
  urlPattern: '(login|signin)',
}

/** Minimal page double: scripted evaluate answers + a sendEnter spy. */
function fakePage(scripted: Record<string, (script: string) => unknown> = {}) {
  const evaluates: string[] = []
  const sendEnter = vi.fn()
  const page: KioskLoginPage = {
    evaluate: async <T>(script: string) => {
      evaluates.push(script)
      for (const [needle, answer] of Object.entries(scripted)) {
        if (script.includes(needle)) return answer(script) as T
      }
      return undefined as T
    },
    url: () => '',
    sendEnter,
  }
  return { page, evaluates, sendEnter }
}

describe('compileLoginPattern / isLoginPage', () => {
  it('compiles valid patterns with find (partial-match) semantics', () => {
    const pattern = compileLoginPattern('login|signin')
    expect(pattern).toBeInstanceOf(RegExp)
    expect(isLoginPage('https://corp.example.com/login?id=1', pattern)).toBe(true)
    expect(isLoginPage('https://corp.example.com/dashboard', pattern)).toBe(false)
  })

  it('treats a blank pattern as no match (never match-everything)', () => {
    expect(compileLoginPattern('')).toBeNull()
    expect(compileLoginPattern('   ')).toBeNull()
    expect(isLoginPage('https://anything.example.com/login', compileLoginPattern(''))).toBe(false)
  })

  it('treats an invalid pattern as no match', () => {
    expect(compileLoginPattern('(unclosed')).toBeNull()
    expect(isLoginPage('https://corp.example.com/login', compileLoginPattern('(unclosed'))).toBe(false)
  })
})

describe('buildFillScript', () => {
  it('embeds the credentials as ONE JSON literal argument', () => {
    const script = buildFillScript(LOGIN)
    expect(script).toContain('{"user":"wall-user","pass":"s3cret-pw"')
    expect(script).toContain('"submitSelector":"#submit-btn"')
  })

  it('never interpolates the password into the script source itself', () => {
    const script = buildFillScript(LOGIN)
    // Outside the single JSON literal the password must not appear anywhere.
    const withoutLiteral = script.replace('"pass":"s3cret-pw"', '')
    expect(withoutLiteral).not.toContain('s3cret-pw')
    // The script reads its arguments from that literal, nothing else.
    expect(script).toContain('const a = {"user"')
  })

  it('escapes quotes and backslashes in the password so the literal cannot break out', () => {
    const script = buildFillScript({ ...LOGIN, password: 'pa"s\\w' })
    expect(script).toContain('"pass":"pa\\"s\\\\w"')
  })

  it('keeps $-substitution sequences ($&, $`, $\', $$) literal in the password', () => {
    // A string-replacement would interpret these as replacement patterns and mangle the JSON
    // literal (e.g. $& would inject the matched __ARGS__ text into the credential).
    const password = 'p$&w$d$\'x$$y$1z'
    const script = buildFillScript({ ...LOGIN, password })
    const literal = JSON.stringify({ user: LOGIN.username, pass: password })
    expect(script).toContain(`const a = ${literal.slice(0, -1)},"userSelector":null`)
    expect(script).not.toContain('__ARGS__')
  })

  it('nulls out blank selectors so the page fallbacks take over', () => {
    const script = buildFillScript(LOGIN)
    expect(script).toContain('"userSelector":null')
    expect(script).toContain('"passwordSelector":null')
  })
})

describe('attemptAutoLogin', () => {
  it('clicks the submit control when the page reports mode click', async () => {
    const { page, evaluates, sendEnter } = fakePage({ 'const a =': () => ({ ok: true, mode: 'click' }) })
    const outcome = await attemptAutoLogin(page, LOGIN)
    expect(outcome).toEqual({ submitted: true, detail: 'clicked submit' })
    expect(sendEnter).not.toHaveBeenCalled()
    // The one evaluate call was the fill script with the credentials as its literal.
    expect(evaluates).toHaveLength(1)
    expect(evaluates[0]).toContain('"pass":"s3cret-pw"')
  })

  it('sends a trusted Enter when no submit control was found (mode enter)', async () => {
    const { page, sendEnter } = fakePage({ 'const a =': () => ({ ok: true, mode: 'enter' }) })
    const outcome = await attemptAutoLogin(page, LOGIN)
    expect(outcome).toEqual({ submitted: true, detail: 'submitted with Enter' })
    expect(sendEnter).toHaveBeenCalledTimes(1)
  })

  it('reports page-side failures without values in the detail', async () => {
    const { page } = fakePage({ 'const a =': () => ({ ok: false, reason: 'password field not found' }) })
    const outcome = await attemptAutoLogin(page, LOGIN)
    expect(outcome).toEqual({ submitted: false, detail: 'password field not found' })
  })

  it('reports a script failure with a FIXED detail — never the error message', async () => {
    const password = 's3cret-pw'
    const sendEnter = vi.fn()
    const page: KioskLoginPage = {
      // The rejection message echoes the evaluated script, which carries the password.
      evaluate: async () => { throw new Error(`SyntaxError: ${password} is not valid JS`) },
      url: () => '',
      sendEnter,
    }
    const outcome = await attemptAutoLogin(page, LOGIN)
    expect(outcome.submitted).toBe(false)
    expect(outcome.detail).toBe('the login script did not run on the page')
    expect(JSON.stringify(outcome)).not.toContain(password)
  })

  it('reports no result when the page returned nothing usable', async () => {
    const { page } = fakePage()
    const outcome = await attemptAutoLogin(page, LOGIN)
    expect(outcome).toEqual({ submitted: false, detail: 'no result from the page' })
  })
})

describe('waitUntilLeftLogin', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('returns true immediately when the URL left the pattern', async () => {
    const { page } = fakePage({ 'location.href': () => 'https://corp.example.com/dashboard' })
    expect(await waitUntilLeftLogin(page, compileLoginPattern('login'))).toBe(true)
  })

  it('returns true when the evaluation context was lost (navigation in flight)', async () => {
    const page: KioskLoginPage = {
      evaluate: async () => { throw new Error('Execution context was destroyed') },
      url: () => '',
      sendEnter: vi.fn(),
    }
    expect(await waitUntilLeftLogin(page, compileLoginPattern('login'))).toBe(true)
  })

  it('times out with false when the page stays on the login URL', async () => {
    const { page } = fakePage({ 'location.href': () => 'https://corp.example.com/login?retry=1' })
    const pending = waitUntilLeftLogin(page, compileLoginPattern('login'))
    const done = vi.fn()
    void pending.then(done)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(done).toHaveBeenCalled()
    expect(await pending).toBe(false)
  })
})
