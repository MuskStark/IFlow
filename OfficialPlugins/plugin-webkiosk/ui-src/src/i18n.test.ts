import { describe, expect, it } from 'vitest'
import { messagesFor } from './i18n'

const required = [
  'wk.cardTitle',
  'wk.pageDescription',
  'wk.platform.warning',
  'wk.status.cardTitle',
  'wk.state.running',
  'wk.state.stopped',
  'wk.state.error',
  'wk.page.label',
  'wk.login.in',
  'wk.login.page',
  'wk.login.hint',
  'wk.memory.caption',
  'wk.memory.browserLimit',
  'wk.facts.nodes',
  'wk.facts.uptime',
  'wk.facts.reloads',
  'wk.facts.lastReload',
  'wk.reason.heap',
  'wk.reason.nodes',
  'wk.reason.age',
  'wk.reason.manual',
  'wk.reason.rendererCrashed',
  'wk.action.start',
  'wk.action.stop',
  'wk.action.reload',
  'wk.action.save',
  'wk.settings.cardTitle',
  'wk.settings.runningHint',
  'wk.field.url',
  'wk.field.browser',
  'wk.browser.auto',
  'wk.browser.custom',
  'wk.field.browserPath',
  'wk.field.heapLimitMb',
  'wk.field.nodeLimit',
  'wk.field.maxSessionMinutes',
  'wk.field.checkIntervalSeconds',
  'wk.field.minReloadIntervalSeconds',
  'wk.field.autoRelaunch',
  'wk.field.extraArgs',
  'wk.login.sectionTitle',
  'wk.login.enable',
  'wk.login.username',
  'wk.login.password',
  'wk.password.saved',
  'wk.password.none',
  'wk.login.clearPassword',
  'wk.login.advanced',
  'wk.field.loginUrlPattern',
  'wk.login.note',
]

describe.each(['en', 'zh-CN'])('Web Kiosk messages for %s', (locale) => {
  it('contains every visible UI string', () => {
    const messages = messagesFor(locale)
    for (const key of required) expect(messages[key], key).toBeTruthy()
  })
})

it('keeps identical locale keys and falls back to English', () => {
  expect(Object.keys(messagesFor('zh-CN')).sort()).toEqual(Object.keys(messagesFor('en')).sort())
  expect(messagesFor('fr')).toBe(messagesFor('en'))
})
