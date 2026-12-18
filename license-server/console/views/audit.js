// 操作记录 — GET /api/admin/audit?actor=&action=&page=；管理员: GET/POST/DELETE /api/admin/admins
// 审计条目形状（契约「Audit」段）: { ts, actor, action, object, params(已脱敏), result }
import { h, icon, pill, fmtAbs, fmtDateTime, fmtNum, now, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, panelH, noteStrip, toast, openDrawer, confirmDialog, seg, searchBox } from '../components.js';

export const title = '操作记录';

export async function render(el, ctx) {
  document.title = '操作记录 · iFlow 智流平台 云控中心';
  ctx.setTitle('操作记录', '全部管理动作留痕 · 含指令回执');
  let subTab = ctx.query.get('sub') === 'admins' ? 'admins' : 'audit';
  let page = parseInt(ctx.query.get('page') || '1', 10) || 1;
  let actor = ctx.query.get('actor') || '';
  let action = ctx.query.get('action') || '';
  el.replaceChildren(loadingBlock('正在加载操作记录…'));

  const n = now();

  const resultPill = (r) => {
    const s = typeof r === 'string' ? r : (r?.ok === false ? '失败' : (r?.state || r?.result || '成功'));
    if (s === '失败' || s === 'failed' || s === false) return pill('err', '失败');
    if (s === '等待接入' || s === 'requested') return pill('warn', '等待接入');
    if (s === '已执行') return pill('ok', '已执行');
    if (s === '已封禁') return pill('err', '已封禁');
    return pill('ok', '成功');
  };

  async function loadAudit() {
    return api.get(`/api/admin/audit${qs({ actor, action, page })}`, { calibrate: true });
  }

  /* ── 审计面板 ── */
  const aBody = h('tbody');
  const auditTable = h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {},
      h('th', {}, '时间'), h('th', {}, '管理员'), h('th', {}, '对象'), h('th', {}, '操作'), h('th', {}, '结果'), h('th', { class: 'hide-narrow' }, '参数 / 备注'))),
    aBody);
  const footInfo = h('span', {});
  const pg = h('span', { class: 'pg' });

  function paintAudit(data) {
    const items = data.items || [];
    aBody.replaceChildren(...(items.length ? items.map((a) => h('tr', {},
      h('td', { class: 't-num mono' }, fmtAbs(a.ts, n)),
      h('td', {}, String(a.actor || '—')),
      h('td', {}, String(a.object || '—')),
      h('td', {}, h('b', {}, String(a.action || '—'))),
      h('td', {}, resultPill(a.result ?? a.state)),
      h('td', { class: 'hide-narrow', style: 'max-width:280px;overflow:hidden;text-overflow:ellipsis' },
        a.params ? h('span', { class: 'mono', style: 'font-size:11.5px;color:var(--muted)' }, JSON.stringify(a.params)) : '')))
      : [h('tr', {}, h('td', { colspan: '6' }, h('div', { class: 'd', style: 'padding:24px;text-align:center;color:var(--faint)' }, '没有匹配的操作记录')))]));
    const total = data.total ?? items.length;
    const pages = Math.max(1, Math.ceil(total / (data.pageSize || 20)));
    footInfo.replaceChildren('共 ', h('b', { class: 'num', style: 'color:var(--ink)' }, fmtNum(total)), ` 条记录 · 第 ${data.page || page} / ${pages} 页`);
    pg.replaceChildren();
    const pageBtn = (p, label, cur, disabled) => h('button', {
      class: cur ? 'on' : '', disabled: disabled ? true : null,
      onclick: () => { if (!cur && !disabled) { page = p; refresh(); } },
    }, label);
    pg.append(pageBtn(page - 1, '‹', false, page <= 1));
    const win = [];
    for (let p = 1; p <= pages; p++) if (p === 1 || p === pages || Math.abs(p - page) <= 1) win.push(p);
    let last = 0;
    for (const p of win) {
      if (p - last > 1) pg.append(pageBtn(0, '…', true));
      pg.append(pageBtn(p, String(p), p === page));
      last = p;
    }
    pg.append(pageBtn(page + 1, '›', false, page >= pages));
  }

  async function refresh() {
    try {
      paintAudit(await loadAudit());
    } catch (e) {
      if (e.status === 401) return;
      aBody.replaceChildren(h('tr', {}, h('td', { colspan: '6' }, h('div', { class: 'd', style: 'padding:24px;text-align:center;color:var(--red)' }, `加载失败：${e.message}`))));
    }
  }

  /* ── 管理员面板 ── */
  const admBody = h('tbody');
  const adminsPanel = h('section', { class: 'panel' },
    panelH('管理员', h('span', { class: 'sub' }, '密码加密存储，不在此显示'), 'SP',
      h('button', { class: 'btn btn-primary btn-sm', onclick: addAdmin }, icon('i-plus'), '新增管理员')),
    h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {},
        h('th', {}, '账号'), h('th', {}, '角色'), h('th', {}, '状态'), h('th', {}, '最近登录'), h('th', {}, ''))),
      admBody));

  async function loadAdmins() {
    try {
      const r = await api.get('/api/admin/admins', { calibrate: true });
      const items = r.items || r.admins || [];
      admBody.replaceChildren(...(items.length ? items.map((a) => h('tr', {},
        h('td', { class: 'mono' }, String(a.username)),
        h('td', {}, String(a.displayName ? `${a.displayName} · ` : '') + roleText(a.role)),
        h('td', {}, a.state === 'disabled' ? pill('neutral', '已停用') : pill('ok', '启用')),
        h('td', { class: 't-num mono' }, a.lastLoginAt ? fmtAbs(a.lastLoginAt, n) : '—'),
        h('td', { style: 'text-align:right' },
          a.username === 'admin' || a.role === 'owner'
            ? h('span', { class: 'stamp' }, '内置账号')
            : h('button', {
              class: 'btn btn-quiet btn-sm', style: 'color:var(--red)',
              onclick: async () => {
                const ok = await confirmDialog({
                  title: `删除管理员 ${a.username}`,
                  message: '删除后该账号立即无法登录。此操作计入审计。',
                  confirmText: '删除', danger: true,
                });
                if (!ok) return;
                try {
                  await api.del(`/api/admin/admins/${encodeURIComponent(a.username)}`, { calibrate: true });
                  toast('已删除', 'ok');
                  loadAdmins();
                } catch (e) { toast(`删除失败：${e.message}`, 'err'); }
              },
            }, '删除'))))
        : [h('tr', {}, h('td', { colspan: '5' }, h('div', { class: 'd', style: 'padding:24px;text-align:center;color:var(--faint)' }, '暂无管理员账号')))]));
    } catch (e) {
      if (e.status === 401) return;
      admBody.replaceChildren(h('tr', {}, h('td', { colspan: '5' }, h('div', { class: 'd', style: 'padding:20px;text-align:center;color:var(--faint)' }, `加载失败：${e.message}`))));
    }
  }
  function roleText(r) {
    // 服务器仅支持 owner | operator 两种角色。
    return { owner: '系统管理员（owner）', operator: '运维' }[r] || String(r || '管理员');
  }

  function addAdmin() {
    const uInp = h('input', { class: 'inp mono', placeholder: '账号，如 chen.xi', 'aria-label': '账号' });
    const nInp = h('input', { class: 'inp', placeholder: '显示名（可选）', 'aria-label': '显示名' });
    const rSel = h('select', { class: 'inp', 'aria-label': '角色' },
      h('option', { value: 'operator' }, '运维'),
      h('option', { value: 'owner' }, '系统管理员（owner）'));
    const pInp = h('input', { class: 'inp', type: 'password', placeholder: '初始密码', 'aria-label': '初始密码' });
    const d = openDrawer({
      title: '新增管理员',
      sub: 'POST /api/admin/admins · owner 专属操作',
      body: h('div', {},
        h('div', { class: 'field' }, h('label', {}, '账号'), uInp),
        h('div', { class: 'field' }, h('label', {}, '显示名'), nInp),
        h('div', { class: 'field' }, h('label', {}, '角色'), rSel),
        h('div', { class: 'field' }, h('label', {}, '初始密码'), pInp),
        noteStrip('密码加密存储；创建后请通知该管理员首次登录时修改密码。', '', 'i-info')),
      footer: [
        h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
        h('button', {
          class: 'btn btn-primary', onclick: async () => {
            if (!uInp.value.trim() || !pInp.value) { toast('账号与初始密码必填', 'err'); return; }
            try {
              await api.post('/api/admin/admins', {
                username: uInp.value.trim(),
                displayName: nInp.value.trim() || undefined,
                role: rSel.value,
                password: pInp.value,
              }, { calibrate: true });
              d.close(); toast('管理员已创建', 'ok'); loadAdmins();
            } catch (e) { toast(`创建失败：${e.message}`, 'err'); }
          },
        }, '创建'),
      ],
    });
  }

  /* ── 过滤器 ── */
  const actorInp = h('input', { class: 'inp', placeholder: '操作人，如 admin', value: actor, style: 'height:32px;width:150px;font-size:12.5px', 'aria-label': '按操作人过滤' });
  actorInp.addEventListener('change', () => { actor = actorInp.value.trim(); page = 1; refresh(); });
  const actionInp = h('input', { class: 'inp', placeholder: '动作，如 settings.apply', value: action, style: 'height:32px;width:180px;font-size:12.5px', 'aria-label': '按动作过滤' });
  actionInp.addEventListener('change', () => { action = actionInp.value.trim(); page = 1; refresh(); });

  const subSeg = seg([
    { value: 'audit', label: '操作审计' },
    { value: 'admins', label: '管理员' },
  ], subTab, (v) => {
    subTab = v;
    history.replaceState({}, '', `/audit${qs({ sub: v === 'admins' ? v : '', page: page > 1 ? page : '' })}`);
    paintSub();
  });

  const auditPanel = h('section', { class: 'panel tbl-wrap', style: 'margin-top:0' },
    h('div', { class: 'toolbar', style: 'padding:12px 18px 2px;margin-bottom:0' },
      h('span', { class: 'stamp' }, icon('i-filter', 'ic ic-s'), '过滤'),
      actorInp, actionInp, h('span', { class: 'sp' })),
    auditTable,
    h('div', { class: 'tbl-foot' }, footInfo, h('span', { class: 'sp' }), pg));

  const wrap = h('div', {},
    h('div', { class: 'toolbar' }, h('span', { class: 'stamp' }, '登录、设置下发、指令与封禁均留痕'), h('span', { class: 'sp' }), subSeg));
  const auditWrap = h('div', {}, auditPanel);
  const adminsWrap = h('div', {}, adminsPanel, noteStrip('管理员账号用于登录云控中心；密码不显示、不导出。删除账号立即生效。'));

  function paintSub() {
    auditWrap.hidden = subTab !== 'audit';
    adminsWrap.hidden = subTab !== 'admins';
    if (subTab === 'admins') loadAdmins();
  }

  el.replaceChildren(wrap, auditWrap, adminsWrap);
  paintSub();
  refresh();

  ctx.interval(refresh, 30000);
}
