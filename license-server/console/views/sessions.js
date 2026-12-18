// 维护会话索引 — GET /api/admin/sessions（契约 §3）。条目:
// {id, deviceId, state: requested|active|ended, requestedAt, activatedAt, endsAt, pollSeconds}。
// 服务器若暂不可用（旧版本/开发 mock）则回退到终端列表的 sessionId 归纳。
import { h, icon, fmtNum, fmtClock, relPast, now } from '../util.js';
import { api } from '../api.js';
import { emptyBlock, loadingBlock, errorBlock, panelH, noteStrip } from '../components.js';
import { state } from '../app.js';

export const title = '维护会话';

export async function render(el, ctx) {
  document.title = '维护会话 · iFlow 智流平台 云控中心';
  ctx.setTitle('维护会话', '会话通道加密 · 全部操作计入审计');
  el.replaceChildren(loadingBlock('正在查找会话…'));

  /* 首选契约端点：GET /api/admin/sessions → { items: [<session>] } */
  let sessions = null;
  let viaFallback = false;
  try {
    const r = await api.get('/api/admin/sessions', { calibrate: true });
    sessions = (r.items || []).filter((s) => s.state === 'requested' || s.state === 'active');
  } catch (e) {
    if (e.status === 401) return;
    // 回退：从终端列表的 sessionId 字段归纳（仅进行中的会话）。
    try {
      const page = await api.get('/api/admin/terminals?page=1&pageSize=200');
      sessions = (page.items || [])
        .filter((t) => t.sessionId)
        .map((t) => ({ id: t.sessionId, deviceId: t.deviceId, state: 'active' }));
      viaFallback = true;
    } catch (e2) {
      if (e2.status === 401) return;
      el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
      return;
    }
  }

  /* 终端名称/分组/联系信息（会话条目本身不含这些展示字段） */
  const termById = new Map();
  try {
    const page = await api.get('/api/admin/terminals?page=1&pageSize=200');
    for (const t of page.items || []) {
      termById.set(t.deviceId, t);
      if (t.sessionId) state.sessionCache.set(t.sessionId, t.deviceId);
    }
    for (const s of sessions || []) {
      if (!termById.has(s.deviceId)) termById.set(s.deviceId, { deviceId: s.deviceId });
    }
  } catch { /* 名称缺失时按 deviceId 展示 */ }
  const n = now();

  if (!sessions.length) {
    el.replaceChildren(
      emptyBlock('当前没有进行中的维护会话',
        '从终端列表选择终端并点「连接」发起维护会话：终端在其下次预计联系时接入；如需立即接入，可在终端上点「立即连接云端」。',
        h('a', { class: 'btn btn-primary', href: '/terminals' }, '前往终端列表')),
      noteStrip(viaFallback
        ? '说明：服务器未提供独立会话列表接口，本页通过 GET /api/admin/terminals 的 sessionId 字段归纳。'
        : '说明：进行中的会话来自 GET /api/admin/sessions；已结束的会话不再展示。'));
    return;
  }

  const rows = sessions.map((s) => {
    const t = termById.get(s.deviceId) || { deviceId: s.deviceId };
    const waiting = s.state === 'requested';
    const endsIn = s.endsAt ? `${fmtNum(Math.max(1, Math.round((s.endsAt - n) / 60000)))} 分钟后自动结束` : '';
    return h('div', { class: 'row-line' },
      h('span', { class: 'badge-ic warn', style: 'width:26px;height:26px' }, icon('i-bolt', 'ic ic-s')),
      h('div', { class: 'grow' },
        h('div', { class: 't' }, h('b', {}, String(t.name || t.deviceId)), ' ',
          waiting ? h('span', { class: 'pill warn', style: 'height:20px;font-size:11px' }, '等待接入') : null),
        h('div', { class: 'd' },
          `${t.group || '未分组'} · ${s.id}`,
          t.lastSeenAt ? ` · 最近联系 ${relPast(t.lastSeenAt, n)}` : '',
          !waiting && endsIn ? ` · ${endsIn}` : waiting && t.nextExpectedAt ? ` · 下次预计联系 ${fmtClock(t.nextExpectedAt)}` : '')),
      h('a', { class: 'btn btn-gold btn-sm', href: `/sessions/${encodeURIComponent(s.id)}` }, '打开会话'));
  });

  el.replaceChildren(h('section', { class: 'panel', style: 'margin-top:0' },
    panelH('进行中的会话', h('span', { class: 'sub' }, `共 ${fmtNum(sessions.length)} 个`)),
    h('div', { class: 'rows' }, rows)),
    noteStrip(viaFallback
      ? '说明：服务器未提供独立会话列表接口，本页通过 GET /api/admin/terminals 的 sessionId 字段归纳进行中的会话。'
      : '说明：进行中的会话来自 GET /api/admin/sessions；等待接入的会话在终端下次联系时自动转为进行中。'));
}
