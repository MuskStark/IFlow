import { describe, expect, it } from 'vitest'
import { messagesFor } from './i18n'

const required = [
  'wk.cardTitle',
  'wk.pageDescription',
  'wk.platform.warning',
  'wk.status.cardTitle',
  'wk.state.running',
  'wk.state.stopped',
  'wk.state.restarting',
  'wk.page.label',
  'wk.login.in',
  'wk.login.out',
  'wk.login.hint',
  'wk.memory.caption',
  'wk.nodes.caption',
  'wk.facts.reloads',
  'wk.facts.lastReload',
  'wk.facts.zoom',
  'wk.shortcuts.cardTitle',
  'wk.shortcuts.zoomIn',
  'wk.shortcuts.zoomInKeys',
  'wk.shortcuts.zoomOut',
  'wk.shortcuts.zoomOutKeys',
  'wk.shortcuts.reset',
  'wk.shortcuts.resetKeys',
  'wk.shortcuts.monitor',
  'wk.shortcuts.monitorKeys',
  'wk.shortcuts.exit',
  'wk.shortcuts.exitKeys',
  'wk.shortcuts.note',
  'wk.reason.heap',
  'wk.reason.nodes',
  'wk.reason.age',
  'wk.reason.manual',
  'wk.reason.crash',
  'wk.action.start',
  'wk.action.stop',
  'wk.action.reload',
  'wk.action.save',
  'wk.settings.cardTitle',
  'wk.settings.runningHint',
  'wk.field.url',
  'wk.field.heapLimitMb',
  'wk.field.nodeLimit',
  'wk.field.maxSessionMinutes',
  'wk.field.checkIntervalSeconds',
  'wk.field.minReloadIntervalSeconds',
  'wk.field.autoRelaunch',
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
