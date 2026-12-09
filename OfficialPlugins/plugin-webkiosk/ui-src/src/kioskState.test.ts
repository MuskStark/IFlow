import { describe, expect, it } from 'vitest'
import type { GetSettingsOutput } from './generated/fengyu-rpc'
import {
  buildSavePayload,
  formFromSettings,
  loginStateKey,
  reloadReasonKey,
  usageLevel,
  usagePercent,
  zoomPercent,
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
