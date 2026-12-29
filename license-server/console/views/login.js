// 登录视图 — POST /api/admin/login。
// 契约错误码即渲染什么；无 password-change-required 之类的首改码（契约未定义，
// 若未来出现，错误消息会原文展示），故仅展示错误信息。
import { h, icon } from '../util.js';
import { api } from '../api.js';
import { state, navigate, applyTheme, currentTheme } from '../app.js';

export const title = '登录';

export async function render(el, ctx) {
  document.title = '登录 · iFlow 智流平台 云控中心';

  const brand = document.createElement('div');
  brand.innerHTML = '<svg class="mark" viewBox="0 0 40 40" style="color:var(--ink)" aria-hidden="true"><path d="M20 2.6 35 11.3v17.4L20 37.4 5 28.7V11.3Z" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M20 12.2l7 4v8l-7 4-7-4v-8Z" fill="var(--gold)"/></svg>';
  brand.style.display = 'contents';

  const errBox = h('div', { class: 'login-err', 'aria-live': 'assertive' });
  const acc = h('input', { class: 'inp', id: 'acc', autocomplete: 'username', placeholder: '管理员账号' });
  const pwd = h('input', { class: 'inp', id: 'pwd', type: 'password', autocomplete: 'current-password', placeholder: '密码' });
  const btn = h('button', { class: 'btn btn-primary btn-lg', style: 'width:100%;margin-top:18px' }, '登 录');
  const lockNote = h('div', { class: 'note-strip', style: 'margin-top:12px', hidden: true },
    icon('i-clock'), h('span', {}));

  async function doLogin(e) {
    e.preventDefault();
    errBox.replaceChildren();
    lockNote.hidden = true;
    if (!acc.value.trim() || !pwd.value) {
      errBox.append(h('div', { class: 'note-strip red' }, icon('i-warn'), h('span', {}, '请输入账号与密码。')));
      return;
    }
    btn.disabled = true;
    btn.textContent = '正在登录…';
    try {
      const res = await api.post('/api/admin/login', { username: acc.value.trim(), password: pwd.value });
      state.authed = true;
      state.admin = res?.admin || { username: acc.value.trim(), role: 'owner' };
      const target = state.postLogin && !state.postLogin.startsWith('/login') ? state.postLogin : '/';
      state.postLogin = null;
      navigate(target, { replace: true });
    } catch (err2) {
      btn.disabled = false;
      btn.textContent = '登 录';
      // 面向操作者的文案必须是中文：契约内常见的登录失败码映射为固定中文，
      // 绝不让服务器的英文 message 直接冒到页面上（未知码兜底为通用提示）。
      const CN = {
        'invalid-credentials': '账号或密码不正确，请重试。',
        'rate-limited': '尝试次数过多，账号已临时锁定，请稍后再试。',
        'network': '无法连接云控服务器，请检查网络与服务器地址。',
      };
      const msg = err2.status === 429
        ? `${CN['rate-limited']} 连续 5 次登录失败将锁定账号 15 分钟。`
        : (CN[err2.code] || '登录失败，请稍后再试。');
      errBox.append(h('div', { class: 'note-strip red' }, icon('i-warn'), h('span', {}, msg)));
      if (err2.status === 429) {
        lockNote.hidden = false;
        lockNote.querySelector('span').textContent = '账号已临时锁定：稍后重试，或联系系统管理员（owner）重置。';
      }
      pwd.value = '';
      pwd.focus();
    }
  }
  btn.addEventListener('click', doLogin);
  el.addEventListener('submit', doLogin);

  const themeBtn = h('button', {
    class: 'btn btn-quiet btn-sm', style: 'position:absolute;top:16px;right:16px',
    onclick: () => applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'),
  }, icon(currentTheme() === 'dark' ? 'i-sun' : 'i-moon', 'ic ic-s'), currentTheme() === 'dark' ? '浅色' : '深色');

  const card = h('section', { class: 'login-card' },
    h('form', { method: 'post', action: 'javascript:' },
      h('div', { class: 'lg-brand' },
        brand,
        h('h1', {}, 'iFlow ', h('em', {}, '智流平台')),
        h('p', {}, '云 控 中 心')),
      h('div', { class: 'field' }, h('label', { for: 'acc' }, '管理员账号'), acc),
      h('div', { class: 'field' }, h('label', { for: 'pwd' }, '密码'), pwd),
      h('div', { style: 'display:flex;align-items:center;justify-content:space-between;margin-top:16px' },
        h('label', { style: 'display:inline-flex;align-items:center;gap:7px;font-size:12.5px;color:var(--muted)' },
          h('span', { class: 'ck on' }, icon('i-check', 'ic')), '记住此服务器'),
        themeBtn),
      btn),
    errBox,
    lockNote,
    h('div', { class: 'login-foot' },
      '授权服务器 ', h('span', { class: 'mono' }, location.host || '127.0.0.1'),
      ' · 环境 ', h('b', { style: 'color:var(--ink-2)' }, '内网'), h('br'),
      '会话全程加密传输；连续 5 次登录失败将锁定账号 15 分钟。'));

  const hexBg = document.createElement('div');
  hexBg.style.display = 'contents';
  hexBg.innerHTML = `<svg class="login-hex-bg" width="520" height="520" viewBox="0 0 520 520" aria-hidden="true">
    <g fill="none" stroke="var(--hairline)" stroke-width="1.5">
      <path d="M260 20 404 103v166L260 352 116 269V103Z"/>
      <path d="M404 103l144 83v166l-144 83-144-83V186Z"/>
      <path d="M116 269v166l144 83V352Z"/>
    </g>
    <path d="M260 120 350 172v104l-90 52-90-52V172Z" fill="var(--gold-tint)" stroke="var(--gold-line)"/>
    <path d="M260 168l43 25v50l-43 25-43-25v-50Z" fill="var(--gold)" opacity=".9"/>
  </svg>`;

  el.classList.add('login-stage');
  el.replaceChildren(hexBg, card);
  ctx.onCleanup(() => { el.classList.remove('login-stage'); });
  setTimeout(() => { if (document.getElementById('acc')) document.getElementById('acc').focus(); }, 50);
}
