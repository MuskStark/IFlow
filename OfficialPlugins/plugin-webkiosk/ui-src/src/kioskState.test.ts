import { describe, expect, it } from 'vitest'
import type { GetSettingsOutput } from './generated/fengyu-rpc'
import {
  buildSavePayload,
  formFromSettings,
  memoryLevel,
  memoryPercent,
  reloadReasonKey,
  resolveBrowserMode,
  splitUptime,
  type KioskForm,
} from './kioskState'

const baseForm: KioskForm = {
  url: 'https://wall.example.test/dashboard',
  browserPath: '',
  heapLimitMb: 1536,
  nodeLimit: 600000,
  maxSessionMinutes: 360,
  checkIntervalSeconds: 15,
  minReloadIntervalSeconds: 60,
  autoRelaunch: true,
  extraArgs: '--disable-gpu',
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
    browserPath: null,
    heapLimitMb: 1536,
    nodeLimit: 600000,
    maxSessionMinutes: 360,
    checkIntervalSeconds: 15,
    minReloadIntervalSeconds: 60,
    autoRelaunch: true,
    extraArgs: null,
    autoLogin: {
      enabled: false,
      hasPassword: false,
      loginUrlPattern: '',
      ...login,
    },
  }
}

describe('memory level', () => {
  it('ranks ok below 70%, warning below 90%, error at or above 90%', () => {
    expect(memoryLevel(500, 1536)).toBe('ok')
    expect(memoryLevel(1076, 1536)).toBe('warning') // 1076/1536 ≈ 70.05%
    expect(memoryLevel(1383, 1536)).toBe('error') // 1383/1536 ≈ 90.04%
    expect(memoryLevel(2000, 1536)).toBe('error')
  })

  it('treats a missing or zero threshold/usage as ok', () => {
    expect(memoryLevel(512, 0)).toBe('ok')
    expect(memoryLevel(0, 1536)).toBe('ok')
  })

  it('computes a clamped percentage of the threshold', () => {
    expect(memoryPercent(768, 1536)).toBe(50)
    expect(memoryPercent(3072, 1536)).toBe(100)
    expect(memoryPercent(512, 0)).toBe(0)
  })
})

describe('uptime splitting', () => {
  it('splits seconds into whole units', () => {
    expect(splitUptime(3661)).toEqual({ hours: 1, minutes: 1, seconds: 1 })
    expect(splitUptime(125)).toEqual({ hours: 0, minutes: 2, seconds: 5 })
    expect(splitUptime(59)).toEqual({ hours: 0, minutes: 0, seconds: 59 })
  })

  it('zeroes invalid input', () => {
    expect(splitUptime(0)).toEqual({ hours: 0, minutes: 0, seconds: 0 })
    expect(splitUptime(-5)).toEqual({ hours: 0, minutes: 0, seconds: 0 })
    expect(splitUptime(Number.NaN)).toEqual({ hours: 0, minutes: 0, seconds: 0 })
  })
})

describe('browser selection mode', () => {
  const detected = ['/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']

  it('selects auto when nothing is saved', () => {
    expect(resolveBrowserMode('', detected)).toEqual({ mode: 'auto', matchedPath: null })
    expect(resolveBrowserMode(null, detected)).toEqual({ mode: 'auto', matchedPath: null })
  })

  it('selects the saved path when it is a detected browser', () => {
    expect(resolveBrowserMode(detected[1], detected))
      .toEqual({ mode: 'saved', matchedPath: detected[1] })
  })

  it('falls back to custom when the saved path is not detected', () => {
    expect(resolveBrowserMode('/opt/browser/custom', detected))
      .toEqual({ mode: 'custom', matchedPath: null })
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
    expect(form.browserPath).toBe('')
    expect(form.heapLimitMb).toBe(1536)
    expect(form.extraArgs).toBe('')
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
  it('maps every worker reason to an i18n key', () => {
    expect(reloadReasonKey('heap')).toBe('wk.reason.heap')
    expect(reloadReasonKey('nodes')).toBe('wk.reason.nodes')
    expect(reloadReasonKey('age')).toBe('wk.reason.age')
    expect(reloadReasonKey('manual')).toBe('wk.reason.manual')
    expect(reloadReasonKey('renderer-crashed')).toBe('wk.reason.rendererCrashed')
  })

  it('leaves unknown and missing reasons raw', () => {
    expect(reloadReasonKey('something-new')).toBeNull()
    expect(reloadReasonKey(null)).toBeNull()
    expect(reloadReasonKey(undefined)).toBeNull()
  })
})
