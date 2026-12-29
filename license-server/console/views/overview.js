// 总览 — GET /api/admin/overview（+ 终端首页用于联系新鲜度桶、维护会话卡）。
import { h, icon, pill, stamp, modchip, modIcon, modName, displayName, gauge, relPast, fmtAbs, now, fmtNum, fmtDateTime } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, panelH, noteStrip } from '../components.js';
import { state } from '../app.js';

export const title = '总览';

const BUCKETS = [
  { label: '30 分钟内', maxMin: 30, color: 'var(--green)' },
  { label: '30–60 分钟', maxMin: 60, color: 'var(--ink-2)' },
  { label: '1–2 小时', maxMin: 120, color: 'var(--gold-strong)' },
  { label: '2–6 小时', maxMin: 360, color: 'var(--gold-deep)' },
  { label: '6–24 小时', maxMin: 1440, color: 'var(--muted)' },
  { label: '超过 24 小时', maxMin: Infinity, color: 'var(--red)' },
];

export async function render(el, ctx) {
  document.title = '总览 · iFlow 智流平台 云控中心';
  ctx.setTitle('总览');
  el.replaceChildren(loadingBlock('正在加载平台总览…'));

  let ov, termPage, bans;
  try {
    [ov, termPage] = await Promise.all([
      api.get('/api/admin/overview', { calibrate: true }),
      api.get('/api/admin/terminals?page=1&pageSize=200'),
    ]);
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  try { bans = await api.get('/api/admin/bans'); } catch { bans = { items: [] }; }

  for (const t of termPage.items || []) if (t.sessionId) state.sessionCache.set(t.sessionId, t.deviceId);

  const t0 = ov.totals || {};
  const n = now();

  /* KPI 行 */
  const kpi = (label, value, { alert = false, gold = false, foot } = {}) =>
    h('div', { class: 'kpi' },
      h('div', { class: 'k-label' }, label),
      h('div', { class: `k-value num${alert ? ' alert' : ''}${gold ? ' session' : ''}` }, fmtNum(value)),
      foot ? h('div', { class: 'k-foot' }, h('span', { class: 'stamp' }, foot)) : null);

  const kpiRow = h('div', { class: 'kpi-row', style: 'padding:6px 0 14px' },
    kpi('终端总数', t0.terminals ?? 0, { foot: `${(ov.groups || []).length} 个分组` }),
    kpi('最近联系正常', t0.healthy ?? 0, { foot: '按各自周期如期上报' }),
    kpi('失联', t0.overdue ?? 0, { alert: true, foot: '逾期未上报' }),
    kpi('应用异常', t0.appErrors ?? 0, { alert: true, foot: '未启动或后端未响应' }),
    kpi('待处理', t0.pendingActions ?? 0, { gold: true, foot: '需要管理员跟进' }),
    kpi('维护会话进行中', t0.activeSessions ?? 0, { gold: true, foot: '10 秒轮询通道' }));

  /* 联系新鲜度（契约 overview 无分布字段 → 由终端首页推导并标注） */
  const items = termPage.items || [];
  const buckets = BUCKETS.map(() => 0);
  for (const t of items) {
    if (!t.lastSeenAt) continue;
    const min = (n - t.lastSeenAt) / 60000;
    const idx = BUCKETS.findIndex((b) => min < b.maxMin);
    buckets[idx === -1 ? BUCKETS.length - 1 : idx] += 1;
  }
  const totalSeen = buckets.reduce((a, b) => a + b, 0) || 1;
  const sampled = (termPage.total ?? items.length) > items.length;

  const stack = h('div', { class: 'stackbar', role: 'img', 'aria-label': '联系新鲜度分布条' });
  const legend = h('div', { class: 'legend', style: 'margin-top:9px' });
  BUCKETS.forEach((b, i) => {
    if (!buckets[i]) return;
    stack.append(h('i', { style: `width:${(buckets[i] / totalSeen * 100).toFixed(1)}%;background:${b.color}` }));
    legend.append(h('span', {},
      h('i', { class: 'sw2', style: `background:${b.color}` }),
      `${b.label} `, h('b', { class: 'num', style: 'color:var(--ink)' }, String(buckets[i])), ' 台'));
  });
  if (!legend.children.length) legend.append(h('span', {}, '暂无上报数据'));

  const rhythmPanel = h('section', { class: 'panel', style: 'margin-top:0' },
    panelH('联系节奏', h('span', { class: 'sub' }, '终端按需联系云端，逾期超过 30 分钟标记失联'), 'SP'));
  // 面板头附上最新一次上报时间戳
  const head = rhythmPanel.querySelector('.panel-h');
  const latest = latestSeen(items);
  if (latest) head.append(stamp(relPast(latest, n), fmtAbs(latest, n), { label: '最近一次上报 ' }));

  rhythmPanel.append(kpiRow,
    h('div', { class: 'hairline-t', style: 'padding:13px 18px 16px' },
      h('div', { style: 'display:flex;align-items:baseline;gap:10px;margin-bottom:9px' },
        h('b', { style: 'font-size:12.5px;font-weight:620' }, '联系新鲜度'),
        h('span', { class: 'sub', style: 'font-size:12px;color:var(--faint)' },
          sampled ? `距上次上报的时间分布 · 由终端列表前 ${items.length} 台推导（非服务端统计）` : '距上次上报的时间分布')),
      stack, legend));

  /* 版本分布 */
  const versions = [...(ov.versions || [])].sort((a, b) => String(b.version).localeCompare(String(a.version)));
  const verTotal = versions.reduce((a, v) => a + v.count, 0) || 1;
  const verPanel = h('section', { class: 'panel' },
    panelH('版本分布', h('span', { class: 'sub' }, '应用版本'), 'SP',
      versions.length ? h('span', { class: 'sub' }, '最新版本 ', h('b', { class: 'mono', style: 'color:var(--ink)' }, String(versions[0].version))) : null),
    h('div', { class: 'panel-b' }, versions.length
      ? versions.map((v, i) => h('div', { class: 'dist-row' },
        h('span', { class: 'dl mono' }, String(v.version)),
        h('div', { class: 'dist-bar' }, h('i', { style: `width:${(v.count / verTotal * 100).toFixed(1)}%;${i > 0 ? 'background:var(--muted)' : ''}` })),
        h('span', { class: 'dv num' }, `${fmtNum(v.count)} 台`)))
      : h('div', { class: 'state-block', style: 'padding:24px' }, h('div', { class: 'd' }, '暂无版本数据'))));

  /* 分组健康 */
  const grpRows = (ov.groups || []).map((g) => {
    const okRatio = g.total ? g.running / g.total : 0;
    const extra = [];
    if (g.overdue) extra.push(h('span', { class: 'd num', style: 'color:var(--red)' }, `失联 ${g.overdue}`));
    if (g.errors) extra.push(h('span', { class: 'd num', style: 'color:var(--red)' }, `异常 ${g.errors}`));
    if (g.stopped) extra.push(h('span', { class: 'd num', style: 'color:var(--gold-deep)' }, `未启动 ${g.stopped}`));
    return h('div', { class: 'row-line' },
      h('span', { class: 't', style: 'width:118px;font-weight:590' }, String(g.name)),
      h('span', { class: 'd num', style: 'width:52px' }, `${fmtNum(g.total)} 台`),
      h('div', { class: 'meter', style: 'flex:1' }, h('i', { style: `width:${Math.round(okRatio * 100)}%` })),
      h('span', { class: 'd num' }, `运行 ${fmtNum(g.running)}`),
      extra.length ? extra : h('span', { class: 'd', style: 'color:var(--faint)' }, '—'));
  });
  const grpPanel = h('section', { class: 'panel' },
    panelH('分组健康', h('span', { class: 'sub' }, '按应用状态统计'), 'SP',
      h('a', { class: 'link', href: '/terminals' }, '查看终端列表', icon('i-arrow-r', 'ic ic-s'))),
    h('div', { class: 'rows' }, grpRows.length ? grpRows : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '暂无分组'))));

  /* 需要你处理 */
  const sevIcon = (s) => (s === 'error' ? ['err', 'i-power'] : s === 'module' ? ['warn', 'i-mail'] : ['warn', 'i-warn']);
  const actRows = (ov.attention || []).map((a) => {
    const [cls, ic] = sevIcon(a.severity || a.kind);
    const target = (a.terminalIds && a.terminalIds.length === 1)
      ? `/terminals/${encodeURIComponent(a.terminalIds[0])}`
      : '/terminals';
    return h('div', { class: 'act' },
      h('span', { class: `badge-ic ${cls}` }, icon(ic)),
      h('div', { class: 'txt' },
        h('div', { class: 't' }, String(a.text || a.kind)),
        h('div', { class: 'd' }, a.terminalIds && a.terminalIds.length
          ? `${a.terminalIds.length} 台终端受影响` : '平台级事项')),
      h('a', { class: 'go btn btn-quiet btn-sm', href: target }, '查看'));
  });
  const actPanel = h('section', { class: 'panel', style: 'margin-top:0' },
    panelH('需要你处理', 'SP', h('span', { class: 'pill warn' }, `${fmtNum((ov.attention || []).length)} 项待办`)),
    actRows.length ? actRows : h('div', { class: 'locked' }, h('div', { class: 'd' }, '当前没有需要处理的事项')));

  /* 维护会话卡（由终端列表推导 sessionId） */
  const sessPanels = [];
  const sessTerms = items.filter((t) => t.sessionId);
  if ((t0.activeSessions ?? 0) > 0 || sessTerms.length) {
    const first = sessTerms[0];
    sessPanels.push(h('section', { class: 'panel session' },
      panelH('维护会话', 'SP',
        h('span', { class: 'pill warn' }, `${fmtNum(t0.activeSessions ?? sessTerms.length)} 个进行中`)),
      h('div', { class: 'panel-b', style: 'padding-top:0' },
        first
          ? [
            h('div', { class: 'kv' }, h('span', { class: 'k' }, '终端'),
              h('span', { class: 'v' }, h('b', { style: 'color:var(--ink)' }, String(first.name || first.deviceId)), ' ', h('span', { class: 'mono cell-id' }, String(first.deviceId)))),
            sessTerms.length > 1 ? h('div', { class: 'kv' }, h('span', { class: 'k' }, '其它'),
              h('span', { class: 'v num' }, `另有 ${sessTerms.length - 1} 台处于会话中`)) : null,
            h('div', { style: 'display:flex;gap:8px;margin-top:10px' },
              h('a', { class: 'btn btn-gold btn-sm', href: `/sessions/${encodeURIComponent(first.sessionId)}`, style: 'flex:1' }, '打开会话')),
          ]
          : [h('div', { class: 'kv' }, h('span', { class: 'k' }, '会话'),
            h('span', { class: 'v' }, '有会话进行中 · 打开终端列表查看详情')),
          h('a', { class: 'btn btn-gold btn-sm', href: '/terminals', style: 'margin-top:10px' }, '前往终端列表')])));
  }
  // 会话面板头部前置金色闪电图标
  if (sessPanels[0]) {
    const headEl = sessPanels[0].querySelector('.panel-h');
    const ic = icon('i-bolt');
    ic.style.color = 'var(--gold-strong)';
    headEl.querySelector('h2').before(ic);
  }

  /* 模块覆盖 */
  const modRows = (ov.modules || []).map((m) => {
    const isKiosk = m.id === 'fan.summer.webkiosk';
    return h('div', { class: 'modrow' },
      modchip({ id: m.id, name: m.name, state: m.errors > 0 ? 'error' : 'ok' }, { gold: isKiosk }),
      h('span', { class: 'mn' }, displayName(m.id, m.name)),
      h('span', { class: 'ms' }, String(m.id).split('.').pop()),
      h('span', { class: 'mv num' },
        `${fmtNum(m.installed)} 台`,
        m.errors > 0 ? h('span', { style: 'color:var(--red)' }, ` · ${m.errors} 异常`) : ' · 全部正常',
        isKiosk && m.activatedKiosk ? h('span', { style: 'color:var(--gold-deep)' }, ` · 激活 ${fmtNum(m.activatedKiosk)}`) : null));
  });
  const modPanel = h('section', { class: 'panel' },
    panelH('模块覆盖', h('span', { class: 'sub' }, '已安装插件的终端数'), 'SP',
      h('a', { class: 'link', href: '/updates' }, '更新与分发', icon('i-arrow-r', 'ic ic-s'))),
    h('div', { class: 'rows' }, modRows));

  /* 授权概况 */
  const expiring = ov.licenses?.expiring30d ?? 0;
  const banCount = bans.items?.length ?? 0;
  const licPanel = h('section', { class: 'panel' },
    panelH('授权概况', 'SP', h('a', { class: 'link', href: '/licenses' }, '授权管理', icon('i-arrow-r', 'ic ic-s'))),
    h('div', { class: 'panel-b', style: 'padding-top:2px' },
      h('div', { class: 'kv' }, h('span', { class: 'k' }, '30 天内到期'),
        h('span', { class: 'v num', style: expiring > 0 ? 'color:var(--gold-deep)' : '' }, `${fmtNum(expiring)} 台${expiring > 0 ? ' · 建议批量续期' : ''}`)),
      h('div', { class: 'kv' }, h('span', { class: 'k' }, '已封禁'),
        h('span', { class: 'v num' }, `${fmtNum(banCount)} 台 · 按机器码封禁`))));

  /* 维护窗口（契约 shapes 未定 — 渲染 name/startAt/endAt） */
  const wins = ov.windows || [];
  const winPanel = wins.length ? h('section', { class: 'panel' },
    panelH('维护窗口', h('span', { class: 'sub' }, '已排期的变更窗口'), 'SP'),
    h('div', { class: 'rows' }, wins.map((w) => h('div', { class: 'row-line' },
      h('span', { class: 'stamp mono', style: 'width:104px;flex:none' }, fmtDateTime(w.startAt ?? w.start)),
      h('div', { class: 'grow' },
        h('div', { class: 't' }, String(w.name || w.id || '维护窗口')),
        w.note ? h('div', { class: 'd' }, String(w.note)) : null)))))
    : null;

  /* 最近操作 */
  const resultPill = (r) => {
    const s = typeof r === 'string' ? r : (r?.ok === false ? '失败' : r?.state || '成功');
    if (s === '失败' || s === 'failed') return pill('err', '失败');
    if (s === '等待接入' || s === 'requested') return pill('warn', '等待接入');
    if (s === '已执行') return pill('ok', '已执行');
    return pill('ok', '成功');
  };
  const auditRows = (ov.recentAudit || []).map((a) => h('div', { class: 'row-line' },
    h('span', { class: 'stamp mono', style: 'width:96px;flex:none' }, fmtAbs(a.ts, n)),
    h('div', { class: 'grow' },
      h('div', { class: 't' }, h('b', {}, String(a.action || a.object || '')), ' ',
        a.object ? h('span', { class: 'd', style: 'display:inline' }, String(a.object)) : null),
      h('div', { class: 'd' }, `操作人 ${a.actor || '—'}${a.params ? ` · ${JSON.stringify(a.params)}` : ''}`)),
    resultPill(a.result ?? a.state)));
  const auditPanel = h('section', { class: 'panel' },
    panelH('最近操作', h('span', { class: 'sub' }, '全部管理动作留痕'), 'SP',
      h('a', { class: 'link', href: '/audit' }, '操作记录', icon('i-arrow-r', 'ic ic-s'))),
    h('div', { class: 'rows' }, auditRows.length ? auditRows : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '暂无记录'))));

  const left = h('div', { class: 'col' }, rhythmPanel, verPanel, grpPanel);
  const right = h('div', { class: 'col' }, actPanel, ...sessPanels, modPanel, licPanel,
    winPanel, auditPanel);

  el.replaceChildren(h('div', { class: 'grid-main' }, left, right));
}

function latestSeen(items) {
  let best = 0;
  for (const t of items) if (t.lastSeenAt && t.lastSeenAt > best) best = t.lastSeenAt;
  return best;
}
