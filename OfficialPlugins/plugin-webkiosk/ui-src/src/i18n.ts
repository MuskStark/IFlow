/**
 * Client-side i18n for the Web Kiosk UI. The host pushes the active locale through
 * `environment` events; this module ships the `wk.*` message map for en/zh and picks the matching
 * table. Mirrors the markdown frontend i18n shape (flat keys + messagesFor/format).
 *
 * Both tables MUST keep identical key sets so neither locale ever renders a raw key.
 */
import { createFengYuI18n } from '@infinia/plugin-ui'

export type Messages = Record<string, string>

const en: Messages = {
  'wk.cardTitle': 'Web Kiosk',
  'wk.pageDescription': 'Put a webpage on an unattended full-screen display of the iFlow desktop app: it stays signed in, survives crashes, and reloads before the page runs out of memory.',
  'wk.platform.warning': 'The kiosk window opens on the machine running the FengYu backend, inside the iFlow desktop app. A backend started without the desktop app (plain browser or IDE) cannot open a kiosk.',
  'wk.status.cardTitle': 'Status',
  'wk.status.loading': 'Loading status…',
  'wk.state.running': 'Running',
  'wk.state.stopped': 'Stopped',
  'wk.state.restarting': 'Restarting',
  'wk.state.unknown': 'Unknown',
  'wk.page.label': 'Current page',
  'wk.page.none': 'No page open',
  'wk.login.label': 'Login',
  'wk.login.in': 'Signed in',
  'wk.login.out': 'Not signed in',
  'wk.login.unknown': 'Unknown',
  'wk.login.hint': 'The page is not signed in — automatic login (below) signs it back in after every reload.',
  'wk.memory.title': 'Memory',
  'wk.memory.caption': 'Used {0} · reload threshold {1}',
  'wk.nodes.caption': 'DOM nodes {0} · reload threshold {1}',
  'wk.facts.reloads': 'Reloads',
  'wk.facts.lastReload': 'Last reload reason',
  'wk.facts.never': 'Never',
  'wk.reason.heap': 'Memory threshold reached',
  'wk.reason.nodes': 'Too many page nodes',
  'wk.reason.age': 'Scheduled reload',
  'wk.reason.manual': 'Manual reload',
  'wk.reason.crash': 'Recovered after a crash',
  'wk.action.start': 'Start kiosk',
  'wk.action.stop': 'Stop',
  'wk.action.reload': 'Reload now',
  'wk.action.save': 'Save settings',
  'wk.error.actionFailed': 'The operation failed',
  'wk.error.load': 'Could not load settings',
  'wk.settings.cardTitle': 'Settings',
  'wk.settings.runningHint': 'Settings apply to the kiosk window at its next start.',
  'wk.field.url': 'Dashboard URL',
  'wk.field.urlHint': 'Absolute http(s) address of the page to display.',
  'wk.field.heapLimitMb': 'Memory reload threshold (MB)',
  'wk.field.nodeLimit': 'DOM node threshold',
  'wk.field.maxSessionMinutes': 'Scheduled reload (minutes, 0 = off)',
  'wk.field.checkIntervalSeconds': 'Check interval (seconds)',
  'wk.field.minReloadIntervalSeconds': 'Minimum reload spacing (seconds)',
  'wk.field.autoRelaunch': 'Reopen the window after it closes or crashes',
  'wk.login.sectionTitle': 'Automatic login',
  'wk.login.enable': 'Enable automatic login',
  'wk.login.username': 'Username',
  'wk.login.password': 'Password',
  'wk.password.saved': 'Saved (leave blank to keep)',
  'wk.password.none': 'Not saved',
  'wk.login.clearPassword': 'Clear the saved password',
  'wk.login.advanced': 'Advanced',
  'wk.login.selectorHint': 'Leave blank to auto-detect.',
  'wk.field.userSelector': 'Username field CSS selector',
  'wk.field.passwordSelector': 'Password field CSS selector',
  'wk.field.submitSelector': 'Submit button CSS selector',
  'wk.field.loginUrlPattern': 'Login URL pattern (regex)',
  'wk.login.note': 'The password is stored only in the private data folder of this plugin on this machine, and is only sent to the app when the kiosk window is opened.',
  'wk.notify.saved': 'Settings saved',
}

const zh: Messages = {
  'wk.cardTitle': '网页大屏浏览器',
  'wk.pageDescription': '把网页大屏常驻在智流平台桌面版的无人值守全屏显示上：保持登录状态、崩溃后自动恢复，并在页面内存耗尽前自动刷新。',
  'wk.platform.warning': '大屏窗口由智流平台桌面版在 FengYu 后端所在机器上打开。未经桌面版启动的后端（纯浏览器或 IDE）无法打开大屏。',
  'wk.status.cardTitle': '运行状态',
  'wk.status.loading': '正在加载状态…',
  'wk.state.running': '运行中',
  'wk.state.stopped': '已停止',
  'wk.state.restarting': '重启中',
  'wk.state.unknown': '未知',
  'wk.page.label': '当前页面',
  'wk.page.none': '未打开页面',
  'wk.login.label': '登录状态',
  'wk.login.in': '已登录',
  'wk.login.out': '未登录',
  'wk.login.unknown': '未知',
  'wk.login.hint': '页面尚未登录——下方启用自动登录后，每次刷新都会自动重新登录。',
  'wk.memory.title': '内存',
  'wk.memory.caption': '已用 {0} · 刷新阈值 {1}',
  'wk.nodes.caption': 'DOM 节点 {0} · 刷新阈值 {1}',
  'wk.facts.reloads': '刷新次数',
  'wk.facts.lastReload': '最近刷新原因',
  'wk.facts.never': '从未',
  'wk.reason.heap': '内存达到阈值',
  'wk.reason.nodes': '页面节点过多',
  'wk.reason.age': '定时刷新',
  'wk.reason.manual': '手动刷新',
  'wk.reason.crash': '崩溃后恢复',
  'wk.action.start': '启动大屏',
  'wk.action.stop': '停止',
  'wk.action.reload': '立即刷新',
  'wk.action.save': '保存设置',
  'wk.error.actionFailed': '操作失败',
  'wk.error.load': '设置加载失败',
  'wk.settings.cardTitle': '设置',
  'wk.settings.runningHint': '设置将在大屏窗口下次启动时生效。',
  'wk.field.url': '大屏地址',
  'wk.field.urlHint': '要展示页面的完整 http(s) 链接。',
  'wk.field.heapLimitMb': '内存刷新阈值 (MB)',
  'wk.field.nodeLimit': 'DOM 节点阈值',
  'wk.field.maxSessionMinutes': '定时刷新间隔 (分钟，0 = 关闭)',
  'wk.field.checkIntervalSeconds': '检测间隔 (秒)',
  'wk.field.minReloadIntervalSeconds': '两次刷新的最小间隔 (秒)',
  'wk.field.autoRelaunch': '窗口关闭或崩溃后自动重开',
  'wk.login.sectionTitle': '自动登录',
  'wk.login.enable': '启用自动登录',
  'wk.login.username': '用户名',
  'wk.login.password': '密码',
  'wk.password.saved': '已保存（留空保持不变）',
  'wk.password.none': '未保存',
  'wk.login.clearPassword': '清除已保存的密码',
  'wk.login.advanced': '高级',
  'wk.login.selectorHint': '留空 = 自动识别。',
  'wk.field.userSelector': '用户名输入框选择器',
  'wk.field.passwordSelector': '密码输入框选择器',
  'wk.field.submitSelector': '提交按钮选择器',
  'wk.field.loginUrlPattern': '登录页 URL 匹配规则（正则）',
  'wk.login.note': '密码仅保存在本机此插件的私有数据目录中，并且只在大屏窗口打开时发送给应用。',
  'wk.notify.saved': '设置已保存',
}

export const tables: Record<string, Messages> = { en, zh }
export const pluginI18n = createFengYuI18n(tables)

/** Resolve the active message table from a locale string (defaults to en). */
export function messagesFor(locale: string | undefined): Messages {
  if (!locale) return en
  return tables[locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'] ?? en
}

/** Look up a key with positional {0}/{1}/… substitution. Falls back to the key itself. */
export function format(messages: Messages, key: string, ...args: (string | number)[]): string {
  let out = messages[key] ?? key
  args.forEach((a, i) => { out = out.replaceAll(`{${i}}`, String(a)) })
  return out
}
