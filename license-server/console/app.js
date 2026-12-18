// iFlow 智流平台 · 云控中心 — SPA 入口: 路由 + 全局骨架。
// 约束: 无框架、无构建；路由用 history.pushState（服务器对未知路径回退 index.html）；
// 所有 API 文本经 util.h() 进入 DOM（textContent），禁止 innerHTML 注入服务器数据。

import { mountIcons } from './icons.js';
import { h, icon, now, fmtClockSec, fmtDuration, fmtNum } from './util.js';
import { api, onUnauthorized, onPasswordChangeRequired, apiHooks } from './api.js';
import { toast, mountLive, openDrawer } from './components.js';
import { calibrate } from './util.js';
apiHooks.calibrate = calibrate;

import * as loginView from './views/login.js';
import * as overviewView from './views/overview.js';
import * as terminalsView from './views/terminals.js';
import * as terminalDetailView from './views/terminal-detail.js';
import * as sessionsView from './views/sessions.js';
import * as sessionView from './views/session.js';
import * as settingsView from './views/settings.js';
import * as updatesView from './views/updates.js';
import * as licensesView from './views/licenses.js';
import * as auditView from './views/audit.js';

/* ── 路由表 ─────────────────────────────────────────────────── */
const routes = [
  { path: '/login', view: loginView, bare: true, title: '登录' },
  { path: '/', view: overviewView, nav: 'overview', title: '总览' },
  { path: '/terminals', view: terminalsView, nav: 'terminals', title: '终端列表' },
  { path: '/terminals/:id', view: terminalDetailView, nav: 'terminals', title: '终端详情' },
  { path: '/sessions', view: sessionsView, nav: 'sessions', title: '维护会话' },
  { path: '/sessions/:id', view: sessionView, nav: 'sessions', title: '维护会话' },
  { path: '/settings', view: settingsView, nav: 'settings', title: '默认设置' },
  { path: '/updates', view: updatesView, nav: 'updates', title: '更新与分发' },
  { path: '/licenses', view: licensesView, nav: 'licenses', title: '授权管理' },
  { path: '/audit', view: auditView, nav: 'audit', title: '操作记录' },
];

function matchRoute(pathname) {
  const segs = pathname.replace(/\/+$/, '').split('/');
  for (const r of routes) {
    const rs = r.path.split('/');
    if (rs.length !== segs.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < rs.length; i++) {
      if (rs[i].startsWith(':')) params[rs[i].slice(1)] = decodeURIComponent(segs[i]);
      else if (rs[i] !== segs[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

/* ── 全局状态 ───────────────────────────────────────────────── */
export const state = {
  authed: false,
  admin: null,            // { username, role }
  serverMeta: null,       // overview 快照，供顶栏条使用
  checkIntervalMin: null, // 从最近上报的终端推导
  sessionCache: new Map(),// sessionId -> deviceId（本会话里见过就记住）
  sessionMeta: new Map(), // sessionId -> { state, requestedAt, endsAt }
  postLogin: null,        // 登录后要去的路径
};

/* ── 主题 ───────────────────────────────────────────────────── */
const THEME_KEY = 'iflow-console-theme';
export function applyTheme(t, persist = true) {
  document.documentElement.dataset.theme = t === 'dark' ? 'dark' : '';
  if (persist) localStorage.setItem(THEME_KEY, t);
  const btn = document.querySelector('.theme-toggle');
  if (btn) {
    btn.innerHTML = '';
    btn.append(icon(t === 'dark' ? 'i-sun' : 'i-moon', 'ic'));
    const lbl = btn.querySelector('.btn-label');
    const text = t === 'dark' ? '浅色模式' : '深色模式';
    if (lbl) lbl.textContent = text; else btn.append(text);
  }
}
export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

/* ── 骨架 ───────────────────────────────────────────────────── */
const NAV = [
  { id: 'overview', href: '/', ic: 'i-grid', label: '总览' },
  { cap: '运行' },
  { id: 'terminals', href: '/terminals', ic: 'i-screen', label: '终端列表' },
  { id: 'sessions', href: '/sessions', ic: 'i-bolt', label: '维护会话', badge: true },
  { cap: '配置' },
  { id: 'settings', href: '/settings', ic: 'i-sliders', label: '默认设置' },
  { id: 'updates', href: '/updates', ic: 'i-box', label: '更新与分发' },
  { cap: '合规' },
  { id: 'licenses', href: '/licenses', ic: 'i-shield', label: '授权管理' },
  { id: 'audit', href: '/audit', ic: 'i-list', label: '操作记录' },
];

const appRoot = () => document.getElementById('app');
let chromeEl = null;      // { root, content, topTitle, topCrumb, ... }
let cleanup = null;       // 当前视图的清理函数
const ctxTimers = [];

function buildChrome() {
  const side = h('aside', { class: 'side' },
    h('div', { class: 'brand' }),
    h('nav', { class: 'nav', 'aria-label': '主导航' }),
    h('div', { class: 'side-foot' }));

  // 品牌
  const brand = side.querySelector('.brand');
  const mark = document.createElement('span');
  mark.style.display = 'contents';
  mark.innerHTML = '<svg class="mark" viewBox="0 0 40 40" style="color:var(--ink)" aria-hidden="true"><path d="M20 2.6 35 11.3v17.4L20 37.4 5 28.7V11.3Z" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M20 12.2l7 4v8l-7 4-7-4v-8Z" fill="var(--gold)"/></svg>';
  brand.append(mark, h('div', { class: 'bt' },
    h('b', {}, 'iFlow ', h('em', {}, '智流平台')),
    h('span', {}, '云 控 中 心')));

  const nav = side.querySelector('.nav');
  for (const item of NAV) {
    if (item.cap) { nav.append(h('div', { class: 'cap' }, item.cap)); continue; }
    const a = h('a', { href: item.href, dataset: { nav: item.id } }, icon(item.ic), h('span', {}, item.label));
    if (item.badge) a.append(h('i', { class: 'n-badge', dataset: { badge: item.id }, hidden: true }));
    nav.append(a);
  }

  const foot = side.querySelector('.side-foot');
  const themeBtn = h('button', { class: 'btn btn-quiet btn-sm theme-toggle', style: 'width:100%;justify-content:flex-start;margin-bottom:8px' }, h('span', { class: 'btn-label' }));
  const addr = h('div', { class: 'server-mini' }, icon('i-shield', 'ic ic-s'), h('span', { class: 'addr' }, location.host || '127.0.0.1'));
  const pwdBtn = h('button', { class: 'btn btn-quiet btn-sm', style: 'width:100%;justify-content:flex-start;margin-bottom:8px', title: '修改登录密码' },
    icon('i-lock', 'ic ic-s'), h('span', { class: 'btn-label' }, '修改密码'));
  pwdBtn.addEventListener('click', () => openPasswordDrawer(false));
  const logoutBtn = h('button', { class: 'btn btn-ghost btn-sm', style: 'width:100%' }, icon('i-logout', 'ic ic-s'), h('span', { class: 'btn-label' }, '退出登录'));
  logoutBtn.addEventListener('click', async () => {
    try { await api.post('/api/admin/logout'); } catch { /* 忽略 */ }
    state.authed = false; state.admin = null;
    navigate('/login');
  });
  foot.append(themeBtn, addr, pwdBtn, h('div', { class: 'admin-chip' },
    h('span', { class: 'avatar', dataset: { avatar: '' } }, '管'),
    h('div', { class: 'who' }, h('b', { dataset: { adminName: '' } }, state.admin?.username || '—'),
      h('span', { dataset: { adminRole: '' } }, state.admin?.role === 'owner' ? '系统管理员' : '管理员')),
    logoutBtn));
  themeBtn.addEventListener('click', () => applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'));

  const topTitle = h('h1', {}, '');
  const topCrumb = h('span', { class: 'crumb' }, '');
  const strip = h('div', { class: 'srv-strip', dataset: { strip: '' } });
  const topbar = h('header', { class: 'topbar' }, topTitle, topCrumb, h('span', { class: 'sp' }), strip,
    h('span', { class: 'env-badge' }, '内网'),
    h('span', { class: 'srv-clock hide-narrow', dataset: { clock: '' } }, '--:--:--'));

  const content = h('main', { class: 'content', id: 'view' });
  const main = h('div', { class: 'main' }, topbar, content);
  const root = h('div', { class: 'app' }, side, main);
  chromeEl = { root, content, topTitle, topCrumb, strip, clock: topbar.querySelector('[data-clock]'), nav, badges: {} };
  return root;
}

/* ── 顶栏状态条 ─────────────────────────────────────────────── */
function renderStrip() {
  if (!chromeEl) return;
  const strip = chromeEl.strip;
  strip.innerHTML = '';
  const meta = state.serverMeta;
  // 授权服务：由 overview 拉取成功与否推导
  if (meta) {
    strip.append(h('span', { class: 'srv-chip' }, h('span', { class: 'dot ok' }), '授权服务 ', h('b', {}, '运行中')));
  } else if (state.serverMeta === false) {
    strip.append(h('span', { class: 'srv-chip' }, h('span', { class: 'dot err' }), '授权服务 ', h('b', {}, '无响应')));
  }
  // 加密传输：来自 location.protocol
  const tls = location.protocol === 'https:';
  strip.append(h('span', { class: 'srv-chip' }, icon('i-shield'), '加密传输 ',
    h('b', {}, tls ? '已启用' : '未加密'),
    !tls ? h('span', { class: 'dot warn', title: '当前为 HTTP，生产环境应启用 TLS' }) : null));
  // 检查间隔：从最近上报终端的 lastSeenAt→nextExpectedAt 推导
  if (state.checkIntervalMin) {
    strip.append(h('span', { class: 'srv-chip hide-narrow' }, icon('i-clock'), '检查间隔 ',
      h('b', {}, `${state.checkIntervalMin} 分钟`)));
  }
  // 待下发指令：契约仅有 totals.pendingActions（含待处理事项），见交付报告的契约缺口
  if (meta && meta.totals) {
    strip.append(h('span', { class: 'srv-chip' }, icon('i-link'), '待下发指令 ',
      h('b', { class: 'cnt num' }, fmtNum(meta.totals.pendingActions ?? 0))));
    const sess = meta.totals.activeSessions ?? 0;
    const badge = chromeEl.root.querySelector('[data-badge="sessions"]');
    if (badge) {
      badge.hidden = !(sess > 0);
      badge.textContent = String(sess);
    }
  }
}
async function refreshStrip() {
  try {
    const ov = await api.get('/api/admin/overview', { calibrate: true });
    state.serverMeta = ov;
    try {
      const tp = await api.get('/api/admin/terminals?page=1&pageSize=25');
      let best = 0;
      for (const t of tp.items || []) {
        if (t.lastSeenAt && t.nextExpectedAt && t.nextExpectedAt > t.lastSeenAt) {
          const iv = Math.round((t.nextExpectedAt - t.lastSeenAt) / 60000);
          if (iv > 0 && (!best || t.lastSeenAt > best.lastSeenAt)) best = { lastSeenAt: t.lastSeenAt, iv };
        }
      }
      state.checkIntervalMin = best && best.iv ? best.iv : state.checkIntervalMin;
      for (const t of tp.items || []) if (t.sessionId) state.sessionCache.set(t.sessionId, t.deviceId);
    } catch { /* 列表失败不影响其它芯片 */ }
  } catch (e) {
    if (e.status === 401) return;
    state.serverMeta = false;
  }
  renderStrip();
  const who = state.admin;
  if (who) {
    const nm = chromeEl.root.querySelector('[data-admin-name]');
    const role = chromeEl.root.querySelector('[data-admin-role]');
    const av = chromeEl.root.querySelector('[data-avatar]');
    if (nm) nm.textContent = who.username;
    if (role) role.textContent = who.role === 'owner' ? '系统管理员' : (who.role || '管理员');
    if (av) av.textContent = who.username.slice(0, 1).toUpperCase();
  }
}

/* ── 路由渲染 ───────────────────────────────────────────────── */
export function navigate(url, { replace = false } = {}) {
  history[replace ? 'replaceState' : 'pushState'].call(history, {}, '', url);
  render();
}
export function rerender() { render(); }

async function render() {
  const m = matchRoute(location.pathname);
  const route = m?.route || routes.find((r) => r.path === '/');
  const params = m?.params || {};
  const query = new URLSearchParams(location.search);

  // URL ?theme=dark 覆盖并持久化（与设计稿一致）
  const tq = query.get('theme');
  if (tq === 'dark' || tq === 'light') applyTheme(tq);

  // 登录视图或未认证 → 无骨架
  if (route.bare || (!state.authed && route.path !== '/login')) {
    if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
    // 骨架已被 replaceChildren 摘出 DOM：必须丢弃缓存并停掉它的定时器，
    // 否则再次登录后 render 会把内容写进已脱离 DOM 的旧骨架，页面卡在登录卡片。
    if (state._clockTimer) { clearInterval(state._clockTimer); state._clockTimer = null; }
    if (state._stripTimer) { clearInterval(state._stripTimer); state._stripTimer = null; }
    chromeEl = null;
    if (!state.authed && !route.bare) {
      state.postLogin = location.pathname + location.search;
      history.replaceState({}, '', '/login');
      const loginRoute = routes.find((r) => r.path === '/login');
      appRoot().replaceChildren(await renderBare(loginRoute, {}));
      return;
    }
    appRoot().replaceChildren(await renderBare(route, params));
    return;
  }

  // 有骨架
  if (!chromeEl) appRoot().replaceChildren(buildChrome());
  chromeEl.root.querySelector('.server-mini .addr').textContent = location.host || '127.0.0.1';

  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  ctxTimers.length = 0;

  chromeEl.topTitle.textContent = '';
  chromeEl.topTitle.append(route.title || '');
  chromeEl.topCrumb.textContent = '';

  const ctx = makeCtx(params, query);
  const viewEl = h('div', { class: 'view enter' });
  chromeEl.content.replaceChildren(viewEl);
  try {
    const ret = await route.view.render(viewEl, ctx);
    if (typeof ret === 'function') cleanup = ret;
  } catch (e) {
    if (e && e.status === 401) return; // api.js 已触发登录切换
    chromeEl.content.replaceChildren(h('div', { class: 'panel state-block' },
      h('span', { class: 'sp-ic' }, icon('i-warn')),
      h('div', { class: 't' }, '视图加载失败'), h('div', { class: 'd' }, e?.message || String(e))));
  }
  // 导航高亮
  for (const a of chromeEl.nav.querySelectorAll('a')) {
    a.classList.toggle('on', a.dataset.nav === route.nav);
  }
  // 时钟
  startClock();
  // 首次或每 60 秒刷新状态条
  if (!state._stripTimer) {
    state._stripTimer = setInterval(() => { refreshStrip(); }, 60000);
    refreshStrip();
  } else {
    renderStrip();
  }
}

function makeCtx(params, query) {
  const cleanups = [];
  const ctx = {
    params,
    query,
    navigate,
    rerender: () => render(),
    setTitle: (t, crumb) => {
      if (chromeEl) { chromeEl.topTitle.textContent = t; if (crumb !== undefined) chromeEl.topCrumb.textContent = crumb; }
    },
    interval(fn, ms) { const id = setInterval(fn, ms); ctxTimers.push(id); cleanups.push(() => clearInterval(id)); return id; },
    timeout(fn, ms) { const id = setTimeout(fn, ms); cleanups.push(() => clearTimeout(id)); return id; },
    onCleanup(fn) { cleanups.push(fn); },
  };
  ctx.cleanup = () => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* ignore */ } } };
  const oldCleanup = cleanup;
  cleanup = () => { ctx.cleanup(); oldCleanup && oldCleanup(); };
  return ctx;
}

function startClock() {
  if (!chromeEl || state._clockTimer) return;
  const tick = () => { if (chromeEl) chromeEl.clock.textContent = `${fmtClockSec(now())}`; };
  tick();
  state._clockTimer = setInterval(tick, 1000);
}

async function renderBare(route, params) {
  const el = h('div', { class: 'view' });
  const query = new URLSearchParams(location.search);
  const ctx = makeCtx(params, query);
  // 裸视图也要顶部主题可用：登录页脚内置
  try {
    await route.view.render(el, ctx);
  } catch (e) {
    el.replaceChildren(h('div', { class: 'panel state-block' }, h('div', { class: 't' }, '加载失败'), h('div', { class: 'd' }, e?.message || '')));
  }
  return el;
}

/* ── 全局链接拦截 ───────────────────────────────────────────── */
document.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  const href = a.getAttribute('href');
  if (!href || href.startsWith('#') || a.target === '_blank') return;
  if (a.dataset.external === '1') return;
  const u = new URL(href, location.href);
  if (u.origin !== location.origin) return;
  e.preventDefault();
  navigate(u.pathname + u.search + u.hash);
});
window.addEventListener('popstate', () => render());

/* ── 401 → 登录 ─────────────────────────────────────────────── */
onUnauthorized(() => {
  state.authed = false; state.admin = null; state.serverMeta = null;
  if (state._stripTimer) { clearInterval(state._stripTimer); state._stripTimer = null; }
  if (state._clockTimer) { clearInterval(state._clockTimer); state._clockTimer = null; }
  if (!location.pathname.startsWith('/login')) {
    state.postLogin = location.pathname + location.search;
    history.replaceState({}, '', '/login');
  }
  render();
});

/* ── 首次运行密码门 / 主动改密 ──────────────────────────────────
   契约 §3：引导管理员未改密前，除 POST /api/admin/password 与 health 外
   全部管理端点 403 password-change-required。强制（firstRun=true）时
   抽屉不可关闭（Esc/遮罩点击均无效），改密成功后回到登录页重新认证。
   onClose 必须复位 pwdDrawerOpen：否则抽屉被关闭一次后，侧栏"修改密码"
   按钮会因为打开标记未复位而永远无响应（真实部署踩过的坑）。 */
let pwdDrawerOpen = false;
function openPasswordDrawer(firstRun) {
  if (pwdDrawerOpen) return;
  pwdDrawerOpen = true;
  const curInp = h('input', { class: 'inp', type: 'password', autocomplete: 'current-password', 'aria-label': '当前密码' });
  const newInp = h('input', { class: 'inp', type: 'password', autocomplete: 'new-password', 'aria-label': '新密码（至少 10 位）' });
  const new2Inp = h('input', { class: 'inp', type: 'password', autocomplete: 'new-password', 'aria-label': '再次输入新密码' });
  // 客户端强度提示：长度 + 字符类别；不阻断提交（服务端契约只要求 ≥10 位）。
  const meterBar = h('i');
  const meterTxt = h('span', {});
  const meter = h('div', { class: 'pw-strength', 'aria-live': 'polite' }, h('span', { class: 'bar' }, meterBar), meterTxt);
  const pwScore = (v) => {
    if (!v) return 0;
    let s = 0;
    if (v.length >= 10) s++;
    if (v.length >= 14) s++;
    if ([/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(v)).length >= 3) s++;
    return Math.min(3, s);
  };
  newInp.addEventListener('input', () => {
    const s = pwScore(newInp.value);
    meter.className = `pw-strength${s ? ` s${s}` : ''}`;
    meterTxt.textContent = !newInp.value ? '至少 10 位'
      : s <= 1 ? '强度：弱 · 建议混合大小写、数字或符号，加长到 12 位以上'
        : s === 2 ? '强度：中' : '强度：强';
  });
  const errBox = h('div', { class: 'note-strip red', style: 'margin-top:8px', hidden: true }, h('span', {}));
  const body = h('div', {},
    firstRun ? h('div', { class: 'note-strip gold', style: 'margin-bottom:10px' },
      icon('i-warn'), h('span', {}, '首次登录请设置新的管理员密码，至少 10 位。修改成功后将退出登录，请用新密码重新登录。')) : null,
    h('div', { class: 'field' }, h('label', {}, '当前密码'), curInp),
    h('div', { class: 'field' }, h('label', {}, '新密码（至少 10 位）'), newInp, meter),
    h('div', { class: 'field' }, h('label', {}, '再次输入新密码'), new2Inp),
    errBox);
  let drawer = null;
  const done = () => { pwdDrawerOpen = false; drawer?.close(); };
  drawer = openDrawer({
    title: '修改密码',
    sub: firstRun ? '首次登录请设置新的管理员密码，至少 10 位' : 'POST /api/admin/password · 最少 10 位，最多 128 位',
    body,
    forced: firstRun,
    onClose: () => { pwdDrawerOpen = false; },
    footer: [
      firstRun ? null : h('button', { class: 'btn btn-ghost', onclick: done }, '取消'),
      h('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          errBox.hidden = true;
          const fail = (msg) => { errBox.querySelector('span').textContent = msg; errBox.hidden = false; };
          if (!curInp.value || !newInp.value) { fail('请输入当前密码与新密码。'); return; }
          if (newInp.value.length < 10) { fail('新密码至少 10 位。'); return; }
          if (newInp.value !== new2Inp.value) { fail('两次输入的新密码不一致。'); return; }
          try {
            await api.post('/api/admin/password', {
              currentPassword: curInp.value,
              newPassword: newInp.value,
            });
            toast('密码已更新，请重新登录', 'ok');
            done();
            try { await api.post('/api/admin/logout'); } catch { /* 忽略 */ }
            state.authed = false; state.admin = null; state.serverMeta = null;
            navigate('/login');
          } catch (e) {
            // 防御：改密接口的常见失败也映射为中文，不让英文原文冒出来。
            if (e?.code === 'invalid-credentials') fail('当前密码不正确，请重试。');
            else if (e?.code === 'bad-request') fail('新密码至少 10 位，最多 128 位。');
            else fail(e?.message || '修改失败，请稍后再试。');
          }
        },
      }, icon('i-check'), '确认修改'),
    ].filter(Boolean),
  });
  curInp.focus();
}
onPasswordChangeRequired(() => openPasswordDrawer(true));

/* ── 启动 ───────────────────────────────────────────────────── */
async function boot() {
  mountIcons();
  mountLive();
  const saved = localStorage.getItem(THEME_KEY) || 'light';
  applyTheme(saved, false);
  // 认证探测：用 overview（401 → 登录；403 首改门 → 会话有效，按已登录渲染，
  // 强制改密抽屉由 api.js 的监听器在这次探测上弹出）
  try {
    const ov = await api.get('/api/admin/overview', { calibrate: true });
    state.authed = true;
    state.serverMeta = ov;
    if (!state.admin) state.admin = { username: 'admin', role: 'owner' };
  } catch (e) {
    if (e?.code === 'password-change-required') {
      state.authed = true;
      state.serverMeta = false;
      if (!state.admin) state.admin = { username: 'admin', role: 'owner' };
    } else {
      state.authed = false;
    }
  }
  render();
}
boot();
