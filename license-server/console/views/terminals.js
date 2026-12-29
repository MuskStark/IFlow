// 终端列表 — GET /api/admin/terminals?group=&q=&state=&module=&page=&pageSize=
// 分组栏 GET /api/admin/groups；行内重命名 PATCH；批量操作逐台下发指令。
import { h, icon, pill, stamp, modchip, displayName, relPast, relFuture, overdueFor, fmtAbs, fmtClock, fmtNum, now, debounce, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, emptyBlock, panelH, noteStrip, toast, searchBox } from '../components.js';
import { state, navigate } from '../app.js';

export const title = '终端列表';

const PAGE_SIZE = 20;
const STATE_SEGS = [
  { value: '', label: '全部' },
  { value: 'overdue', label: '失联' },
  { value: 'degraded', label: '应用异常' },
  { value: 'upgrading', label: '升级中' },
  { value: 'stopped', label: '未启动' },
];
const KNOWN_MODULES = [
  { id: 'fan.summer.markdown', name: 'Markdown' },
  { id: 'fan.summer.excel', name: 'Excel 拆分器' },
  { id: 'fan.summer.email', name: '邮件中心' },
  { id: 'fan.summer.offlinepython', name: '离线 Python' },
  { id: 'fan.summer.webkiosk', name: '网页大屏' },
];

export async function render(el, ctx) {
  document.title = '终端列表 · iFlow 智流平台 云控中心';
  const query = ctx.query;
  const filters = {
    group: query.get('group') || '',
    q: query.get('q') || '',
    state: query.get('state') || '',
    module: query.get('module') || '',
    page: parseInt(query.get('page') || '1', 10) || 1,
    pageSize: parseInt(query.get('pageSize') || String(PAGE_SIZE), 10),
  };
  const selection = new Set();

  ctx.setTitle('终端列表');
  el.replaceChildren(loadingBlock('正在加载终端…'));

  /* 数据 */
  let data, groups, modList = KNOWN_MODULES;
  const load = async () => {
    const [d, g] = await Promise.all([
      api.get(`/api/admin/terminals${qs({ group: filters.group, q: filters.q, state: filters.state, module: filters.module, page: filters.page, pageSize: filters.pageSize })}`, { calibrate: true }),
      api.get('/api/admin/groups').catch(() => ({ items: [] })),
    ]);
    return [d, g];
  };
  try {
    [data, groups] = await load();
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  if (state.serverMeta?.modules?.length) modList = state.serverMeta.modules;

  const total = data.total ?? (data.items || []).length;
  const items = data.items || [];
  const n = now();
  ctx.setTitle('终端列表', `${fmtNum(total)} 台运行 iFlow · 按最近联系排序`);

  /* ── URL 同步 ── */
  const pushUrl = (replace = true) => {
    const url = `/terminals${qs({ group: filters.group, q: filters.q, state: filters.state, module: filters.module, page: filters.page > 1 ? filters.page : '', pageSize: filters.pageSize !== PAGE_SIZE ? filters.pageSize : '' })}`;
    if (replace) history.replaceState({}, '', url); else navigate(url);
  };

  /* ── 选择与批量 ── */
  let bulkWrap = null;
  const announce = (msg, kind = 'ink') => toast(msg, kind);
  const renderBulk = () => {
    if (bulkWrap) bulkWrap.remove();
    if (!selection.size) { bulkWrap = null; return; }
    const mk = (label, ic, fn, cls = 'btn-ghost') =>
      h('button', { class: `btn ${cls}`, onclick: () => fn() }, ic ? icon(ic) : null, label);
    bulkWrap = h('div', { class: 'bulkbar', role: 'toolbar', 'aria-label': '批量操作' },
      h('span', { class: 'n' }, '已选 ', h('b', {}, String(selection.size)), ' 台'),
      mk('连接', 'i-bolt', bulkConnect, 'btn-gold'),
      mk('下发默认设置', '', bulkApplyDefaults),
      mk('安排更新', '', bulkScheduleUpdate),
      mk('重启应用', 'i-power', bulkRestart),
      mk('加入分组', '', bulkJoinGroup),
      h('button', { class: 'x', title: '清除选择', 'aria-label': '清除选择', onclick: () => { selection.clear(); paintRows(); renderBulk(); } }, icon('i-x')));
    root.insertBefore(bulkWrap, tblPanel);
  };

  const forSelected = async (verb, fn) => {
    const ids = [...selection];
    let okN = 0, failN = 0;
    for (const id of ids) {
      try { await fn(id); okN++; }
      catch (e) { failN++; if (e.status !== 401) announce(`${verb} ${id} 失败：${e.message}`, 'err'); }
    }
    announce(`${verb}：成功 ${okN} 台${failN ? `，失败 ${failN} 台` : ''}`, failN ? 'err' : 'ok');
    return { okN, failN };
  };

  async function bulkConnect() {
    const r = await forSelected('连接', async (id) => {
      await api.post(`/api/admin/terminals/${encodeURIComponent(id)}/session`, undefined, { calibrate: true });
    });
    if (r.okN) announce('已在终端上点「立即连接云端」可立即接入；否则最长等待至下次预计联系。', 'ink', 8000);
  }
  async function bulkRestart() {
    await forSelected('重启应用', (id) =>
      api.post(`/api/admin/terminals/${encodeURIComponent(id)}/commands`, { type: 'app.restart', params: {} }, { calibrate: true }));
  }
  async function bulkApplyDefaults() {
    let doc;
    try { doc = await api.get('/api/admin/settings/defaults'); } catch (e) { announce(`读取默认设置失败：${e.message}`, 'err'); return; }
    const cmds = [];
    // Only the terminal-applied platform vocabulary; anything else acks unknown-key.
    const APPLIED_PLATFORM_KEYS = new Set(['logLevel', 'checkIntervalSeconds', 'autoStart']);
    for (const [k, v] of Object.entries(doc.platform || {})) {
      if (!APPLIED_PLATFORM_KEYS.has(k)) continue;
      cmds.push({ type: 'settings.apply', params: { scope: 'platform', key: k, value: v } });
    }
    for (const [pid, kv] of Object.entries(doc.plugins || {})) {
      for (const [k, v] of Object.entries(kv || {})) cmds.push({ type: 'settings.apply', params: { scope: 'plugins', pluginId: pid, key: k, value: v } });
    }
    if (!cmds.length) { announce('默认设置为空，无需下发。', 'ink'); return; }
    await forSelected('下发默认设置', async (id) => {
      for (const c of cmds) {
        await api.post(`/api/admin/terminals/${encodeURIComponent(id)}/commands`, c, { calibrate: true });
      }
    });
  }
  function bulkScheduleUpdate() {
    navigate(`/updates${qs({ new: '1', deviceIds: [...selection].join(','), group: filters.group })}`);
  }
  async function bulkJoinGroup() {
    const groupsAll = (groups.items || []);
    if (!groupsAll.length) { announce('尚无分组，可先在服务器端创建。', 'err'); return; }
    const { openDrawer } = await import('../components.js');
    let chosen = groupsAll[0].name;
    const sel = h('select', { class: 'inp', 'aria-label': '目标分组' },
      groupsAll.map((g) => h('option', { value: String(g.name), selected: String(g.name) === filters.group ? true : null }, String(g.name))));
    sel.addEventListener('change', () => { chosen = sel.value; });
    const d = openDrawer({
      title: `加入分组（${selection.size} 台）`,
      sub: '移动分组立即生效并计入审计；终端下次联系时按新分组取策略。',
      body: h('div', { class: 'field' }, h('label', {}, '目标分组'), sel),
      footer: [
        h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
        h('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            d.close();
            await forSelected('加入分组', (id) =>
              api.patch(`/api/admin/terminals/${encodeURIComponent(id)}`, { group: chosen }, { calibrate: true }));
            ctx.rerender();
          },
        }, '确认移动'),
      ],
    });
  }

  /* ── 表格 ── */
  const tbody = h('tbody');
  const paintRows = () => {
    tbody.replaceChildren(...items.map((t) => rowEl(t)));
    bindRowEvents();
  };
  const ckCell = (t) => {
    const on = selection.has(t.deviceId);
    return h('td', { class: 'cbx' },
      h('button', {
        class: `ck${on ? ' on' : ''}`, dataset: { sel: t.deviceId },
        role: 'checkbox', 'aria-checked': String(on), 'aria-label': `选择 ${t.name || t.deviceId}`,
        onclick: (e) => {
          e.stopPropagation();
          if (selection.has(t.deviceId)) selection.delete(t.deviceId); else selection.add(t.deviceId);
          paintRows(); renderBulk();
        },
      }, on ? icon('i-check') : null));
  };

  const appStatePill = (t) => {
    switch (t.appState) {
      case 'running': return pill('ok', '运行中');
      case 'stopped': return pill('neutral', '未启动');
      case 'degraded': return pill('err', '异常', 'i-warn');
      case 'upgrading': return pill('warn', '升级中', 'i-refresh');
      default: return pill('neutral', String(t.appState || '未知'));
    }
  };
  const statusPill = (t) => {
    if (t.overdue) return pill('err', '失联', 'i-warn');
    if (t.appState === 'degraded' || t.appState === 'stopped') return pill('warn', '待处理');
    return pill('ok', '正常');
  };

  const rowEl = (t) => {
    const mods = t.modules || [];
    // 大屏芯片只在已激活终端上出现一次（模块列表已含 webkiosk 时不再重复）
    const hasKioskMod = mods.some((m) => m.id === 'fan.summer.webkiosk');
    const kioskChip = t.kioskActivated && !hasKioskMod ? modchip({ id: 'fan.summer.webkiosk', state: 'ok' }, { gold: true }) : null;
    return h('tr', { class: 'rowlink', dataset: { dev: t.deviceId } },
      ckCell(t),
      h('td', { class: 'cell-main' },
        h('span', { class: 'inline-name' },
          h('b', {}, String(t.name || t.deviceId)),
          h('button', { class: 'rn', title: '重命名', 'aria-label': `重命名 ${t.name || t.deviceId}`, dataset: { rn: t.deviceId } }, icon('i-doc', 'ic'))),
        h('div', { class: 'sub' },
          (t.tags || []).slice(0, 2).map((tg) => h('span', { class: 'tag' }, String(tg))),
          h('span', { class: 'cell-id' }, String(t.deviceId)))),
      h('td', {}, String(t.group || '未分组')),
      h('td', { class: 'sysinst hide-narrow' }, h('b', {}, osShort(t.os)), h('div', { class: 'cell-id' }, t.installType === 'system' ? '系统级' : '用户目录')),
      h('td', { class: 't-num mono' }, String(t.appVersion || '—')),
      h('td', {}, appStatePill(t)),
      h('td', {},
        mods.map((m) => modchip(m, { gold: t.kioskActivated && m.id === 'fan.summer.webkiosk' })),
        kioskChip),
      h('td', { class: 'contact' },
        h('div', { class: `rel num${t.overdue ? ' late' : ''}` }, t.overdue ? overdueFor(t.nextExpectedAt, n) : relPast(t.lastSeenAt, n)),
        h('div', { class: 'abs' }, t.lastSeenAt ? fmtAbs(t.lastSeenAt, n) : '—')),
      h('td', { class: 'contact next hide-narrow' },
        t.overdue
          ? [h('div', { class: 'rel num late' }, '已逾期'), h('div', { class: 'abs' }, t.nextExpectedAt ? fmtAbs(t.nextExpectedAt, n) : '—')]
          : [h('div', { class: 'rel num' }, relFuture(t.nextExpectedAt, n)), h('div', { class: 'abs' }, t.nextExpectedAt ? fmtClock(t.nextExpectedAt) : '—')]),
      h('td', {}, statusPill(t)));
  };

  function bindRowEvents() {
    for (const tr of tbody.querySelectorAll('tr')) {
      const dev = tr.dataset.dev;
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        navigate(`/terminals/${encodeURIComponent(dev)}`);
      });
    }
    for (const btn of tbody.querySelectorAll('[data-rn]')) {
      btn.addEventListener('click', (e) => { e.stopPropagation(); startRename(btn.dataset.rn, btn); });
    }
  }
  async function startRename(dev, btn) {
    const t = items.find((x) => x.deviceId === dev);
    if (!t) return;
    const tr = btn.closest('tr');
    const bEl = tr.querySelector('.inline-name b');
    const inp = h('input', { class: 'inp', value: String(t.name || ''), 'aria-label': '新名称' });
    const save = async () => {
      const name = inp.value.trim();
      if (name && name !== t.name) {
        try {
          await api.patch(`/api/admin/terminals/${encodeURIComponent(dev)}`, { name }, { calibrate: true });
          t.name = name;
          announce(`已重命名为「${name}」`, 'ok');
        } catch (e) { announce(`重命名失败：${e.message}`, 'err'); }
      }
      paintRows();
    };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') paintRows(); });
    inp.addEventListener('blur', save);
    bEl.replaceWith(inp);
    inp.focus(); inp.select();
  }

  const thead = h('thead', {}, h('tr', {},
    h('th', { class: 'cbx' },
      (() => {
        const allOn = items.length && items.every((t) => selection.has(t.deviceId));
        const b = h('button', {
          class: `ck${allOn ? ' on' : ''}`, role: 'checkbox', 'aria-checked': String(allOn), 'aria-label': '全选本页',
          onclick: () => {
            if (allOn) items.forEach((t) => selection.delete(t.deviceId));
            else items.forEach((t) => selection.add(t.deviceId));
            paintRows(); renderBulk();
          },
        }, allOn ? icon('i-check') : null);
        return b;
      })()),
    h('th', {}, '名称'), h('th', {}, '分组'),
    h('th', { class: 'hide-narrow' }, '系统 · 安装'),
    h('th', {}, '版本'), h('th', {}, '应用状态'), h('th', {}, '模块'),
    h('th', {}, '最近联系'), h('th', { class: 'hide-narrow' }, '下次预计联系'), h('th', {}, '状态')));

  /* 分页 */
  const pagesTotal = Math.max(1, Math.ceil(total / filters.pageSize));
  const pg = h('span', { class: 'pg' });
  const pageBtn = (p, label, cur = false, disabled = false) =>
    h('button', {
      class: cur ? 'on' : '', disabled: disabled ? true : null,
      onclick: () => { if (!cur && !disabled) { filters.page = p; pushUrl(false); ctx.rerender(); } },
    }, label);
  pg.append(pageBtn(filters.page - 1, '‹', false, filters.page <= 1));
  const win = [];
  for (let p = 1; p <= pagesTotal; p++) {
    if (p === 1 || p === pagesTotal || Math.abs(p - filters.page) <= 1) win.push(p);
  }
  let last = 0;
  for (const p of win) {
    if (p - last > 1) pg.append(pageBtn(0, '…', true));
    pg.append(pageBtn(p, String(p), p === filters.page));
    last = p;
  }
  pg.append(pageBtn(filters.page + 1, '›', false, filters.page >= pagesTotal));

  const tblPanel = h('section', { class: 'panel tbl-wrap' },
    h('table', { class: 'tbl' }, thead, tbody),
    h('div', { class: 'tbl-foot' },
      h('span', {}, '共 ', h('b', { class: 'num', style: 'color:var(--ink)' }, fmtNum(total)), ` 台 · 本页 ${items.length} 台`),
      h('button', { class: 'btn btn-quiet btn-sm', onclick: () => { items.forEach((t) => selection.add(t.deviceId)); paintRows(); renderBulk(); } }, '全选本页'),
      h('button', { class: 'btn btn-quiet btn-sm', onclick: () => { items.filter((t) => t.overdue).forEach((t) => selection.add(t.deviceId)); paintRows(); renderBulk(); } }, '仅选失联'),
      h('span', { class: 'sp' }),
      pg));

  /* ── 工具行 ── */
  const segState = h('div', { class: 'seg', role: 'tablist' });
  for (const s of STATE_SEGS) {
    segState.append(h('button', {
      class: filters.state === s.value ? 'on' : '', 'aria-selected': String(filters.state === s.value),
      onclick: () => { filters.state = s.value; filters.page = 1; pushUrl(false); ctx.rerender(); },
    }, s.value === '' ? `全部 ${fmtNum(state.serverMeta?.totals?.terminals ?? total)}` : s.label));
  }
  const search = searchBox('搜索名称或设备号，如 FY-A3107', filters.q, debounce((v) => { filters.q = v; filters.page = 1; pushUrl(true); ctx.rerender(); }, 400), { min: '220px' });
  const modSel = h('select', { class: 'inp', style: 'height:32px;width:130px;font-size:12.5px', 'aria-label': '按模块筛选' },
    h('option', { value: '' }, '全部模块'),
    modList.map((m) => h('option', { value: m.id, selected: filters.module === m.id ? true : null }, displayName(m.id, m.name))));
  modSel.addEventListener('change', () => { filters.module = modSel.value; filters.page = 1; pushUrl(true); ctx.rerender(); });

  /* ── 分组栏 ── */
  const rail = h('div', { class: 'grp-rail' });
  const railLink = (name, count) => h('a', {
    href: '/terminals', class: filters.group === name ? 'on' : '',
    onclick: (e) => { e.preventDefault(); filters.group = name; filters.page = 1; pushUrl(false); ctx.rerender(); },
  }, name === '' ? '全部终端' : String(name), h('span', { class: 'n' }, fmtNum(count)));
  rail.append(railLink('', total));
  for (const g of groups.items || []) rail.append(railLink(String(g.name), g.total ?? g.count ?? 0));

  const railCol = h('aside', { class: 'rail-col' },
    h('div', { class: 'panel', style: 'padding:10px;position:sticky;top:0' }, rail,
      h('div', { style: 'border-top:1px solid var(--hairline-2);margin-top:8px;padding:10px 8px 0' },
        noteStrip('分组默认值将在后续版本提供；当前仅支持平台级默认设置。'))));

  /* ── 组装 ── */
  const root = h('div', { class: 'term-layout' },
    railCol,
    h('section', { class: 'col' },
      h('div', { class: 'toolbar' }, search, segState, h('span', { class: 'sp' }), modSel),
      tblPanel,
      h('p', { style: 'margin-top:10px;font-size:11.5px;color:var(--faint)' },
        '模块图标行为该终端已安装的 iFlow 插件（绿点=正常，红点=异常，灰点=已停用）；网页大屏芯片仅在已激活大屏的终端上显示。',
        ' 终端按需联系云端：「最近联系」「下次预计联系」为每台终端的独立周期，逾期超过 30 分钟自动标记为失联。')));

  el.replaceChildren(root);
  paintRows();
  ctx.setTitle('终端列表', `${fmtNum(total)} 台运行 iFlow${filters.group ? ` · ${filters.group}` : ''}`);

  /* 60 秒自动刷新（无选择时） */
  ctx.interval(async () => {
    if (selection.size) return;
    try {
      const [d] = await load();
      if (selection.size) return;
      items.length = 0; items.push(...(d.items || []));
      paintRows();
    } catch { /* 静默 */ }
  }, 60000);
}

function osShort(os) {
  const s = String(os || '');
  if (/win/i.test(s)) return 'Windows';
  if (/uos/i.test(s)) return 'UOS';
  if (/mac/i.test(s)) return 'macOS';
  if (/linux|debian|ubuntu|kylin/i.test(s)) return 'Linux';
  return s.split(/\s+/)[0] || '—';
}
