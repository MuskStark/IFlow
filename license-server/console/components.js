// 跨视图共享组件: 抽屉 / 确认对话框 / 状态块 / aria-live 通知 / 通用下拉段选择器。
import { h, icon } from './util.js';

/* ── aria-live 通知（指令结果 / 操作反馈） ──────────────────── */
let liveRegion = null;
export function mountLive() {
  liveRegion = h('div', { class: 'live-region', role: 'status', 'aria-live': 'polite' });
  document.body.append(liveRegion);
}
export function toast(msg, kind = 'ink', ms = 4200) {
  if (!liveRegion) return;
  const t = h('div', { class: `toast ${kind}` },
    icon(kind === 'ok' ? 'i-check' : kind === 'err' ? 'i-warn' : 'i-info', 'ic'),
    h('span', {}, msg));
  liveRegion.append(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 320); }, ms);
}

/* ── 抽屉（右侧滑出） ───────────────────────────────────────── */
// forced: 强制抽屉（首改密码门）不允许 Escape / 点击遮罩关闭——只能完成抽屉
// 内的动作。点遮罩仅把焦点拉回抽屉，避免"关不掉又不知道怎么办"。
export function openDrawer({ title, sub, body, footer, onClose, forced = false }) {
  const veil = h('div', { class: 'drawer-veil' });
  const root = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'd-h' }, h('h2', {}, title), sub ? h('p', {}, sub) : null),
    h('div', { class: 'd-b' }, body),
    footer ? h('div', { class: 'd-f' }, footer) : null);
  const close = () => { veil.remove(); root.remove(); document.removeEventListener('keydown', esc); onClose && onClose(); };
  const esc = (e) => { if (!forced && e.key === 'Escape') close(); };
  veil.addEventListener('click', () => {
    if (forced) { root.querySelector('input, .btn')?.focus(); return; }
    close();
  });
  document.addEventListener('keydown', esc);
  document.body.append(veil, root);
  const btn = root.querySelector('.d-f .btn, .d-h .btn');
  (btn || root).focus?.();
  return { close, root };
}

/* ── 确认对话框（危险动作一律走这里） ───────────────────────── */
export function confirmDialog({ title, message, confirmText = '确认', danger = false }) {
  return new Promise((resolve) => {
    const veil = h('div', { class: 'dlg-veil' });
    let done = false;
    const finish = (v) => { if (done) return; done = true; veil.remove(); document.removeEventListener('keydown', esc); resolve(v); };
    const esc = (e) => { if (e.key === 'Escape') finish(false); };
    document.addEventListener('keydown', esc);
    const dlg = h('div', { class: 'dlg', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
      h('h3', {}, title),
      h('p', {}, message),
      h('div', { class: 'dlg-f' },
        h('button', { class: 'btn btn-ghost', onclick: () => finish(false) }, '取消'),
        h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, onclick: () => finish(true) }, confirmText)));
    veil.append(dlg);
    veil.addEventListener('click', (e) => { if (e.target === veil) finish(false); });
    document.body.append(veil);
    dlg.querySelector('.btn-danger, .btn-primary').focus();
  });
}

/* ── 数据状态块（加载 / 错误 / 空） ─────────────────────────── */
export function loadingBlock(text = '正在加载…') {
  return h('div', { class: 'panel state-block' },
    h('span', { class: 'sp-ic' }, icon('i-refresh')),
    h('div', { class: 't' }, text));
}
export function errorBlock(err, { retry } = {}) {
  return h('div', { class: 'panel state-block' },
    h('span', { class: 'sp-ic' }, icon('i-warn')),
    h('div', { class: 't' }, '加载失败'),
    h('div', { class: 'd' }, `${err?.message || err || '网络异常'}`, retry ? null : null),
    retry ? h('button', { class: 'btn btn-ghost btn-sm', onclick: retry }, '重试') : null);
}
export function emptyBlock(title, desc, action) {
  return h('div', { class: 'panel state-block' },
    h('span', { class: 'sp-ic' }, icon('i-info')),
    h('div', { class: 't' }, title),
    desc ? h('div', { class: 'd' }, desc) : null,
    action || null);
}

/* ── 段选择器（seg） ────────────────────────────────────────── */
export function seg(options, current, onChange) {
  const root = h('div', { class: 'seg', role: 'tablist' });
  options.forEach((opt) => {
    const b = h('button', {
      class: opt.value === current ? 'on' : '',
      role: 'tab', 'aria-selected': String(opt.value === current),
      onclick: () => { if (opt.value !== current) onChange(opt.value); },
    }, opt.label);
    root.append(b);
  });
  return root;
}

/* ── 通用面板头 ─────────────────────────────────────────────── */
export function panelH(title, ...rest) {
  const head = h('div', { class: 'panel-h' }, h('h2', {}, title));
  for (const r of rest) {
    if (r === 'SP') head.append(h('span', { class: 'sp' }));
    else if (r !== null && r !== undefined && r !== false) head.append(r);
  }
  return head;
}

/* ── 说明条 ─────────────────────────────────────────────────── */
export function noteStrip(text, kind = '', iconName = 'i-info') {
  return h('div', { class: `note-strip ${kind}` }, icon(iconName), h('span', {}, text));
}

/* ── 搜索框 ─────────────────────────────────────────────────── */
export function searchBox(placeholder, value, onInput, { min = '210px' } = {}) {
  const inp = h('input', { placeholder, value: value || '', 'aria-label': placeholder });
  const root = h('div', { class: 'search', style: `min-width:${min}` }, icon('i-search'), inp);
  inp.addEventListener('input', () => onInput(inp.value.trim()));
  root.getValue = () => inp.value.trim();
  return root;
}
