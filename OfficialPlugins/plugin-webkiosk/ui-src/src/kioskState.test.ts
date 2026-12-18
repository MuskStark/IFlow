import { describe, expect, it } from 'vitest'
import type { GetSettingsOutput } from './generated/fengyu-rpc'
import {
  MAX_ENTER_STEPS,
  buildSavePayload,
  enterResultView,
  formFromSettings,
  loginStateKey,
  reloadReasonKey,
  sanitizeEnterSteps,
  uptimeClock,
  usageLevel,
  usagePercent,
  zoomPercent,
  type EnterStepForm,
  type KioskForm,
} from './kioskState'

const baseForm: KioskForm = {
  url: 'https://wall.example.test/dashboard',
  heapLimitMb: 1536,
  nodeLimit: 600000,
  maxSessionMinutes: 360,
  checkIntervalSeconds: 15,
  minReloadIntervalSeconds: 60,
  autoRelaunch: true,
  autoLoginEnabled: false,
  loginUsername: '',
  loginPassword: '',
  clearPassword: false,
  userSelector: '',
  passwordSelector: '',
  submitSelector: '',
  loginUrlPattern: '',
  enterSteps: [],
  enterStepsEnabled: false,
  enterDoneUrlPattern: '',
}

function settingsWithLogin(login: Partial<NonNullable<GetSettingsOutput['autoLogin']>>): GetSettingsOutput {
  return {
    url: 'https://wall.example.test/dashboard',
    heapLimitMb: 1536,
    nodeLimit: 600000,
    maxSessionMinutes: 360,
    checkIntervalSeconds: 15,
    minReloadIntervalSeconds: 60,
    autoRelaunch: true,
    enterSteps: [],
    enterStepsEnabled: false,
    enterDoneUrlPattern: null,
    autoLogin: {
      enabled: false,
      hasPassword: false,
      loginUrlPattern: '',
      ...login,
    },
  }
}

describe('usage level', () => {
  it('ranks ok below 70%, warning below 90%, error at or above 90%', () => {
    expect(usageLevel(500, 1536)).toBe('ok')
    expect(usageLevel(1076, 1536)).toBe('warning') // 1076/1536 ≈ 70.05%
    expect(usageLevel(1383, 1536)).toBe('error') // 1383/1536 ≈ 90.04%
    expect(usageLevel(2000, 1536)).toBe('error')
  })

  it('treats a missing or zero limit/usage as ok', () => {
    expect(usageLevel(512, 0)).toBe('ok')
    expect(usageLevel(0, 1536)).toBe('ok')
  })

  it('computes a clamped percentage of the limit', () => {
    expect(usagePercent(768, 1536)).toBe(50)
    expect(usagePercent(3072, 1536)).toBe(100)
    expect(usagePercent(512, 0)).toBe(0)
    expect(usagePercent(400000, 600000)).toBe(67)
  })
})

describe('zoom factor display', () => {
  it('formats the effective zoom factor as a display percent', () => {
    expect(zoomPercent(1)).toBe(100)
    expect(zoomPercent(1.1)).toBe(110)
    expect(zoomPercent(0.25)).toBe(25)
    expect(zoomPercent(5)).toBe(500)
    expect(zoomPercent(1.21)).toBe(121)
  })

  it('treats a missing or invalid value as 100 % (older shells without the field)', () => {
    expect(zoomPercent(undefined)).toBe(100)
    expect(zoomPercent(null)).toBe(100)
    expect(zoomPercent(0)).toBe(100)
    expect(zoomPercent(Number.NaN)).toBe(100)
    expect(zoomPercent(-1)).toBe(100)
  })
})

describe('uptime clock', () => {
  it('formats a locale-neutral H:MM:SS clock', () => {
    expect(uptimeClock(0)).toBe('0:00:00')
    expect(uptimeClock(59)).toBe('0:00:59')
    expect(uptimeClock(3600)).toBe('1:00:00')
    expect(uptimeClock(3665)).toBe('1:01:05')
    expect(uptimeClock(86400 + 125)).toBe('24:02:05')
  })

  it('treats missing or invalid values as zero', () => {
    expect(uptimeClock(undefined)).toBe('0:00:00')
    expect(uptimeClock(null)).toBe('0:00:00')
    expect(uptimeClock(-5)).toBe('0:00:00')
    expect(uptimeClock(Number.NaN)).toBe('0:00:00')
  })
})

describe('enter step sanitizing', () => {
  const step = (selector: string, waitMs?: number, required?: boolean): Partial<EnterStepForm> =>
    ({ selector, ...(waitMs !== undefined ? { waitMs } : {}), ...(required !== undefined ? { required } : {}) })

  it('trims selectors, drops blanks and clamps waitMs', () => {
    const steps = sanitizeEnterSteps([
      step('  #nav  ', 1200, true),
      step('   ', 100, true),
      step('button.present', undefined, undefined),
      step('.tab', -50, false),
      step('.huge', 999_999, false),
    ])
    expect(steps).toEqual([
      { selector: '#nav', waitMs: 1200, required: true },
      { selector: 'button.present', waitMs: 500, required: false },
      { selector: '.tab', waitMs: 0, required: false },
      { selector: '.huge', waitMs: 60_000, required: false },
    ])
  })

  it('caps the list at the worker maximum', () => {
    const many = Array.from({ length: 30 }, (_, i) => step(`#s${i}`, 10, false))
    expect(sanitizeEnterSteps(many)).toHaveLength(MAX_ENTER_STEPS)
  })

  it('tolerates junk rows and non-array input', () => {
    expect(sanitizeEnterSteps([null, undefined, 42])).toEqual([])
    expect(sanitizeEnterSteps('nope')).toEqual([])
    expect(sanitizeEnterSteps([{ selector: 42, waitMs: 'x' }])).toEqual([])
  })
})

describe('enter result display', () => {
  it('maps the fixed states onto their i18n keys', () => {
    expect(enterResultView('not-run')).toEqual({ key: 'wk.enter.state.notRun' })
    expect(enterResultView('running')).toEqual({ key: 'wk.enter.state.running' })
    expect(enterResultView('done')).toEqual({ key: 'wk.enter.state.done' })
  })

  it('maps a failure to a 1-based step number', () => {
    expect(enterResultView('failed:0')).toEqual({ key: 'wk.enter.state.failed', arg: 1 })
    expect(enterResultView('failed:2')).toEqual({ key: 'wk.enter.state.failed', arg: 3 })
  })

  it('falls back to not-run for missing or foreign values', () => {
    expect(enterResultView(null)).toEqual({ key: 'wk.enter.state.notRun' })
    expect(enterResultView(undefined)).toEqual({ key: 'wk.enter.state.notRun' })
    expect(enterResultView('page-text')).toEqual({ key: 'wk.enter.state.notRun' })
    expect(enterResultView('failed:')).toEqual({ key: 'wk.enter.state.notRun' })
  })
})

describe('enter steps in the form and payload', () => {
  it('copies the saved steps into the editable form', () => {
    const saved = settingsWithLogin({})
    saved.enterSteps = [
      { selector: '#nav', waitMs: 800, required: true },
      { selector: 'button.present', waitMs: 500, required: false },
    ]
    saved.enterStepsEnabled = true
    saved.enterDoneUrlPattern = 'present'
    const form = formFromSettings(saved)
    expect(form.enterSteps).toEqual([
      { selector: '#nav', waitMs: 800, required: true },
      { selector: 'button.present', waitMs: 500, required: false },
    ])
    expect(form.enterStepsEnabled).toBe(true)
    expect(form.enterDoneUrlPattern).toBe('present')
  })

  it('omits the step list when the form and the saved settings are both empty', () => {
    const payload = buildSavePayload(baseForm, null)
    expect(Object.hasOwn(payload, 'enterSteps')).toBe(false)
    expect(payload.enterStepsEnabled).toBe(false)
    expect(Object.hasOwn(payload, 'enterDoneUrlPattern')).toBe(false)
  })

  it('sends a sanitized step list and keeps the enabled switch', () => {
    const form: KioskForm = {
      ...baseForm,
      enterStepsEnabled: true,
      enterSteps: [
        { selector: ' #nav ', waitMs: 10_000, required: true },
        { selector: '   ', waitMs: 0, required: false },
      ],
      enterDoneUrlPattern: 'present|bigscreen',
    }
    const payload = buildSavePayload(form, null)
    expect(payload.enterSteps).toEqual([{ selector: '#nav', waitMs: 10_000, required: true }])
    expect(payload.enterStepsEnabled).toBe(true)
    expect(payload.enterDoneUrlPattern).toBe('present|bigscreen')
  })

  it('sends an empty step list when a saved list must be clearable', () => {
    const saved = settingsWithLogin({})
    saved.enterSteps = [{ selector: '#old', waitMs: 500, required: false }]
    const payload = buildSavePayload(baseForm, saved)
    expect(payload.enterSteps).toEqual([])
  })

  it('sends a blank done pattern when a stored pattern must be clearable', () => {
    const saved = settingsWithLogin({})
    saved.enterDoneUrlPattern = 'present'
    const payload = buildSavePayload(baseForm, saved)
    expect(payload.enterDoneUrlPattern).toBe('')
  })
})

describe('form copy', () => {
  it('never round-trips the password through the form', () => {
    const form = formFromSettings(settingsWithLogin({ enabled: true, username: 'ops', hasPassword: true }))
    expect(form.loginPassword).toBe('')
    expect(form.clearPassword).toBe(false)
    expect(form.loginUsername).toBe('ops')
    expect(form.autoLoginEnabled).toBe(true)
  })

  it('fills plain fields from the config', () => {
    const form = formFromSettings(settingsWithLogin({}))
    expect(form.url).toBe('https://wall.example.test/dashboard')
    expect(form.heapLimitMb).toBe(1536)
    expect(form.nodeLimit).toBe(600000)
  })
})

describe('save payload', () => {
  it('sends ordinary fields and omits an empty password', () => {
    const payload = buildSavePayload(baseForm, null)
    expect(payload.url).toBe(baseForm.url)
    expect(payload.heapLimitMb).toBe(1536)
    expect(payload.autoLoginEnabled).toBe(false)
    expect(Object.hasOwn(payload, 'loginPassword')).toBe(false)
    expect(Object.hasOwn(payload, 'clearPassword')).toBe(false)
    expect(Object.hasOwn(payload, 'userSelector')).toBe(false)
    expect(Object.hasOwn(payload, 'loginUrlPattern')).toBe(false)
    expect(Object.hasOwn(payload, 'browserPath')).toBe(false)
    expect(Object.hasOwn(payload, 'extraArgs')).toBe(false)
  })

  it('sends the password only when typed, clearPassword only when checked', () => {
    const typed = buildSavePayload({ ...baseForm, loginPassword: 's3cret' }, null)
    expect(typed.loginPassword).toBe('s3cret')

    const clearing = buildSavePayload(baseForm, settingsWithLogin({ hasPassword: true }))
    expect(Object.hasOwn(clearing, 'loginPassword')).toBe(false)
    expect(Object.hasOwn(clearing, 'clearPassword')).toBe(false)

    const clearingChecked = buildSavePayload({ ...baseForm, clearPassword: true }, settingsWithLogin({ hasPassword: true }))
    expect(clearingChecked.clearPassword).toBe(true)
    expect(Object.hasOwn(clearingChecked, 'loginPassword')).toBe(false)
  })

  it('omits advanced fields that are blank both in the form and in the stored settings', () => {
    const saved = settingsWithLogin({
      userSelector: null,
      passwordSelector: null,
      submitSelector: null,
      loginUrlPattern: '',
    })
    const payload = buildSavePayload(baseForm, saved)
    for (const key of ['userSelector', 'passwordSelector', 'submitSelector', 'loginUrlPattern'] as const) {
      expect(Object.hasOwn(payload, key), key).toBe(false)
    }
  })

  it('sends advanced fields when typed or when a stored value must be clearable', () => {
    const typed = buildSavePayload({ ...baseForm, userSelector: '#user' }, null)
    expect(typed.userSelector).toBe('#user')

    const clearingStored = buildSavePayload(baseForm, settingsWithLogin({ submitSelector: '#go' }))
    expect(clearingStored.submitSelector).toBe('')

    const stored = settingsWithLogin({ loginUrlPattern: 'auth' })
    expect(buildSavePayload(baseForm, stored).loginUrlPattern).toBe('')
    expect(buildSavePayload({ ...baseForm, loginUrlPattern: 'cas' }, stored).loginUrlPattern).toBe('cas')
  })

  it('keeps the current value by omitting non-finite numeric input', () => {
    const form = { ...baseForm, heapLimitMb: Number.NaN }
    const payload = buildSavePayload(form, null)
    expect(Object.hasOwn(payload, 'heapLimitMb')).toBe(false)
  })
})

describe('reload reasons', () => {
  it('maps every known shell reason to an i18n key', () => {
    expect(reloadReasonKey('heap')).toBe('wk.reason.heap')
    expect(reloadReasonKey('nodes')).toBe('wk.reason.nodes')
    expect(reloadReasonKey('session')).toBe('wk.reason.age')
    expect(reloadReasonKey('age')).toBe('wk.reason.age')
    expect(reloadReasonKey('manual')).toBe('wk.reason.manual')
    expect(reloadReasonKey('crash')).toBe('wk.reason.crash')
    expect(reloadReasonKey('renderer-crashed')).toBe('wk.reason.crash')
  })

  it('leaves unknown and missing reasons raw', () => {
    expect(reloadReasonKey('something-new')).toBeNull()
    expect(reloadReasonKey(null)).toBeNull()
    expect(reloadReasonKey(undefined)).toBeNull()
  })
})

describe('login state', () => {
  it('maps the fixed yes/no/unknown vocabulary onto i18n keys', () => {
    expect(loginStateKey('yes')).toBe('wk.login.in')
    expect(loginStateKey('no')).toBe('wk.login.out')
    expect(loginStateKey('unknown')).toBe('wk.login.unknown')
  })

  it('treats missing or foreign values as unknown', () => {
    expect(loginStateKey(null)).toBe('wk.login.unknown')
    expect(loginStateKey(undefined)).toBe('wk.login.unknown')
    expect(loginStateKey('login-page')).toBe('wk.login.unknown')
  })
})
