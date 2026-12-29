// DOM 构建与格式化工具。
// 安全规则：所有来自 API 的文本只能通过本文件的 h()/txt() 进入 DOM（textContent），
// 严禁把服务器数据拼进 innerHTML。

/* ── DOM DSL ───────────────────────────────────────────────────
   h('div', {class:'panel', onclick}, child, child, ...)
   字符串子节点 → 文本节点；null/undefined/false 忽略；数组展开。 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v; // 仅限静态字面量，禁止服务器数据
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  append(el, children);
  return el;
}
function append(el, kids) {
  for (const c of kids) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) { append(el, c); continue; }
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
}

/* ── 常用小组件 ──────────────────────────────────────────────── */
export function icon(name, cls = 'ic') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#${name}`);
  s.append(u);
  return s;
}

// 状态胶囊: pill('ok', '运行中') / pill('err', '失败', 'i-warn')
export function pill(kind, text, iconName) {
  const p = h('span', { class: `pill ${kind}` });
  if (iconName) p.append(icon(iconName));
  else if (kind === 'ok' || kind === 'err') p.append(h('span', { class: `dot ${kind === 'ok' ? 'ok' : 'err'}` }));
  p.append(text);
  return p;
}

// 新鲜度戳: “18 分钟前上报 (今天 14:29)”
export function stamp(relText, absText, { label = '' } = {}) {
  const s = h('span', { class: 'stamp' }, icon('i-clock'));
  if (label) s.append(label);
  s.append(h('b', { style: 'color:var(--ink-2)' }, relText));
  if (absText) s.append(h('span', { class: 'abs' }, ` (${absText})`));
  return s;
}

// 用量条 gauge
export function gauge(label, valueText, ratio, foot, cls = '') {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  return h('div', { class: `gauge ${cls}` },
    h('div', { class: 'g-l' }, h('span', {}, label), h('b', {}, valueText)),
    h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })),
    foot ? h('div', { class: 'g-foot' }, foot) : null);
}

// 模块图标芯片（含状态点）。mod = { id, state }; kioskActivated 时网页大屏芯片金底。
export function modchip(mod, { gold = false } = {}) {
  const cls = mod.state === 'error' ? 'modchip err' : mod.state === 'disabled' ? 'modchip off' : (gold ? 'modchip gold' : 'modchip');
  const label = displayName(mod.id, mod.name);
  const c = h('span', { class: cls, title: label, role: 'img', 'aria-label': `${label}：${stateText(mod.state)}` });
  c.append(icon(modIcon(mod.id), 'ic'));
  c.append(h('i', { class: 'st' }));
  return c;
}
export function modIcon(id) {
  const map = {
    'fan.summer.webkiosk': 'i-screen',
    'fan.summer.markdown': 'i-doc',
    'fan.summer.excel': 'i-grid',
    'fan.summer.email': 'i-mail',
    'fan.summer.offlinepython': 'i-script',
  };
  return map[id] || 'i-doc';
}
export function modName(id) {
  const map = {
    'fan.summer.webkiosk': '网页大屏',
    'fan.summer.markdown': 'Markdown',
    'fan.summer.excel': 'Excel 拆分器',
    'fan.summer.email': '邮件中心',
    'fan.summer.offlinepython': '离线 Python',
  };
  return map[id] || id;
}

// 模块显示名：控制台目录的中文名优先。终端上报的 name 来自插件 manifest
// （官方插件为英文名），直接回显会让中文界面混入英文模块名 —— 只有目录里
// 没有的模块（第三方）才回退到上报名。
export function displayName(id, reported) {
  const known = modName(id);
  return known !== id ? known : (reported || id);
}
export function stateText(s) {
  return { ok: '正常', error: '异常', disabled: '已停用', running: '运行中', stopped: '未启动', degraded: '异常', upgrading: '升级中' }[s] || s;
}

/* ── 时间格式化（epoch ms → 显示） ───────────────────────────── */
export const NBSP_HYPHEN = '\u2011'; // 终端名中的不换行连字符（设计稿约定）

function d(ts) { return new Date(ts); }
const pad = (n) => String(n).padStart(2, '0');

export function fmtClock(ts) { const x = d(ts); return `${pad(x.getHours())}:${pad(x.getMinutes())}`; }
export function fmtClockSec(ts) { const x = d(ts); return `${pad(x.getHours())}:${pad(x.getMinutes())}:${pad(x.getSeconds())}`; }
export function fmtDate(ts) { const x = d(ts); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; }
export function fmtDateTime(ts) { return `${fmtDate(ts)} ${fmtClock(ts)}`; }
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// “今天 14:29 / 昨天 11:20 / 周三 09:00 / 12-01 09:00”
export function fmtAbs(ts, now = Date.now()) {
  const x = d(ts), n = d(now);
  const day = (a) => new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const diffDays = Math.round((day(n) - day(x)) / 86400000);
  const hm = fmtClock(ts);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `昨天 ${hm}`;
  if (diffDays > 1 && diffDays < 7) return `${WEEK[x.getDay()]} ${hm}`;
  return `${pad(x.getMonth() + 1)}-${pad(x.getDate())} ${hm}`;
}

// 相对时间: “18 分钟前 / 3 小时前 / 2 天前 / 刚刚”
export function relPast(ts, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return '刚刚';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr} 小时前`;
  const dd = Math.floor(hr / 24);
  if (dd < 30) return `${dd} 天前`;
  return fmtDate(ts);
}

// 相对将来: “42 分钟后 / 3 小时后”
export function relFuture(ts, now = Date.now()) {
  const s = Math.floor((ts - now) / 1000);
  if (s <= 0) return '即将';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟后`;
  const hr = Math.floor(m / 60);
  if (hr < 48) return `${hr} 小时后`;
  return `${Math.floor(hr / 24)} 天后`;
}

// 已逾期多久: “已逾期 26 小时”
export function overdueFor(ts, now = Date.now()) {
  const m = Math.max(1, Math.floor((now - ts) / 60000));
  if (m < 60) return `已逾期 ${m} 分钟`;
  return `已逾期 ${Math.floor(m / 60)} 小时`;
}

// mm:ss / hh:mm:ss 倒计时
export function fmtCountdown(msLeft) {
  const s = Math.max(0, Math.floor(msLeft / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  if (hh > 0) return `${pad(hh)}:${pad(mm)}:${pad(ss)}`;
  return `${pad(mm)}:${pad(ss)}`;
}

export function fmtDuration(seconds) {
  if (seconds == null) return '—';
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} 分钟`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr} 小时 ${m % 60} 分`;
  return `${Math.floor(hr / 24)} 天 ${hr % 24} 小时`;
}

export function fmtUptime(seconds) {
  if (seconds == null) return '—';
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} 分钟`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr} 小时 ${m % 60} 分`;
  return `${Math.floor(hr / 24)} 天 ${hr % 24} 小时`;
}

export function fmtMb(mb) {
  if (mb == null) return '—';
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export function fmtBytes(n) {
  if (n == null) return '—';
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

export function fmtNum(n) { return (n ?? 0).toLocaleString('zh-Hans-CN'); }

/* ── 服务器时间偏移 ─────────────────────────────────────────────
   API 响应若携带 serverTime / now（epoch ms），据此校正本地时钟。
   now() 返回校正后的当前时间。 */
let offset = 0;
export function calibrate(serverTime) {
  if (typeof serverTime === 'number' && Number.isFinite(serverTime)) {
    offset = serverTime - Date.now();
  }
}
export function now() { return Date.now() + offset; }

/* ── 其它 ────────────────────────────────────────────────────── */
export function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// http(s) URL 校验（大屏跳转网址）
export function isHttpUrl(s) {
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; }
  catch { return false; }
}
