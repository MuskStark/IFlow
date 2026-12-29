// 维护会话 — /sessions/:id
// 契约: GET /api/admin/sessions/{id}（会话详情，含 deviceId/state/endsAt）；
// POST/DELETE /api/admin/terminals/{id}/session；指令经 POST /api/admin/terminals/{id}/commands。
// 会话端点不可用（开发 mock）时回退到终端对象的会话字段推导。
// 重试更新 / 立即连接云端 / 执行脚本：契约命令表中没有对应 type —— 不渲染，见报告。
import { h, icon, pill, stamp, modchip, modName, gauge, relPast, relFuture, fmtAbs, fmtClock, fmtClockSec, fmtCountdown, fmtMb, fmtUptime, fmtNum, now, isHttpUrl, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, emptyBlock, panelH, noteStrip, toast } from '../components.js';
import { state, navigate } from '../app.js';
import { cmdLabel } from './terminal-detail.js';

export const title = '维护会话';

// 会话元数据缓存（本浏览器会话内）：sessionId -> { state, requestedAt, endsAt }
// 由发起会话的视图写入（terminal-detail 的 CTA），本页消费。

export async function render(el, ctx) {
  const sessionId = ctx.params.id;
  document.title = '维护会话 · iFlow 智流平台 云控中心';
  ctx.setTitle('维护会话', '会话通道加密 · 全部操作计入审计');
  el.replaceChildren(loadingBlock('正在定位会话…'));

  /* 解析会话 → 终端。首选契约端点 GET /api/admin/sessions/{id}；失败则扫描终端列表。 */
  let sess = null; // { id, deviceId, state, requestedAt, endsAt }（契约端点结果）
  let deviceId = null;
  try {
    const r = await api.get(`/api/admin/sessions/${encodeURIComponent(sessionId)}`, { calibrate: true });
    if (r?.session?.id) {
      sess = r.session;
      deviceId = sess.deviceId;
    }
  } catch (e) {
    if (e.status === 401) return;
    // 回退：扫描终端列表的 sessionId 字段（旧版本服务器 / mock）。
  }
  if (!deviceId) {
    deviceId = state.sessionCache.get(sessionId);
    if (!deviceId) {
      try {
        const page = await api.get('/api/admin/terminals?page=1&pageSize=200');
        for (const t of page.items || []) {
          if (t.sessionId) state.sessionCache.set(t.sessionId, t.deviceId);
        }
        deviceId = state.sessionCache.get(sessionId);
      } catch (e) {
        if (e.status === 401) return;
        el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
        return;
      }
    }
  }
  if (!deviceId) {
    el.replaceChildren(emptyBlock('未找到该会话',
      `会话 ${sessionId} 已结束或不存在。进行中的会话见「维护会话」列表。`,
      h('a', { class: 'btn btn-ghost', href: '/sessions' }, '返回会话列表')));
    return;
  }

  let t;
  try {
    t = await api.get(`/api/admin/terminals/${encodeURIComponent(deviceId)}`, { calibrate: true });
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  const term = t.terminal || t;
  const status = t.status || {};
  const app = status.app || {};
  const plugins = status.plugins || [];
  const kiosk = (term.kioskActivated && status.kiosk) ? status.kiosk : null;
  // The kiosk-capable webkiosk module: open is queueable even while no kiosk block is
  // live (a stopped kiosk can never report one), the other kiosk ops still need it.
  const webkioskModule = plugins.find((p) => p.id === 'fan.summer.webkiosk');
  const kioskCapable = !!(webkioskModule && webkioskModule.enabled);
  const n = now();

  // 会话元数据：契约端点 → 终端内嵌 session 对象 → mock 的平铺字段 → 本页缓存
  const cached = state.sessionMeta?.get(sessionId) || null;
  const embedded = (term.session && term.session.id === sessionId) ? term.session : null;
  let sessState = (sess || embedded)?.state
    || term.sessionState || cached?.state
    || (term.sessionId ? 'active' : null);
  let sessEndsAt = (sess || embedded)?.endsAt || term.sessionEndsAt || cached?.endsAt || null;
  let sessRequestedAt = (sess || embedded)?.requestedAt || term.sessionRequestedAt || cached?.requestedAt || null;
  if (term.sessionId !== sessionId && !embedded && !sess) {
    // 终端当前会话已不是这个 id → 会话已结束
    el.replaceChildren(emptyBlock('会话已结束',
      '该终端当前没有此会话。结束后终端恢复周期联系。',
      h('a', { class: 'btn btn-primary', href: `/terminals/${encodeURIComponent(deviceId)}` }, '返回终端详情')));
    return;
  }

  ctx.setTitle('维护会话', `${term.name || term.deviceId} · ${term.deviceId} · 会话通道加密`);

  /* ── 骨架 ── */
  const headWrap = h('div', {});
  const grid = h('div', { class: 'sess-grid' });

  const leftCol = h('div', { class: 'col' });
  const midCol = h('div', { class: 'col' });
  const rightCol = h('div', { class: 'col' });
  grid.append(leftCol, midCol, rightCol);
  el.replaceChildren(headWrap, grid);

  // 面板容器挂到三栏（paint 函数只负责填充内容）
  const appStatusPanel = h('section', { class: 'panel', style: 'margin-top:0' });
  const kioskPanel = kiosk ? h('section', { class: 'panel' }) : null;
  const sessInfoPanel = h('section', { class: 'panel' });
  const midWrap = h('div', {});
  const logPanelWrap = h('div', {});
  for (const [col, panel] of [[leftCol, appStatusPanel], [leftCol, kioskPanel], [leftCol, sessInfoPanel], [midCol, midWrap], [rightCol, logPanelWrap]]) {
    if (panel) col.append(panel);
  }

  /* ── 头部（等待 / 进行中 两种形态） ── */
  function paintHead() {
    headWrap.replaceChildren();
    if (sessState === 'requested') {
      headWrap.append(h('section', { class: 'panel sess-head', style: 'margin-bottom:14px' },
        icon('i-clock'), h('div', { class: 'id' },
          h('b', {}, String(term.name || term.deviceId)),
          h('div', { class: 'm' },
            h('span', { class: 'mono' }, String(term.deviceId)), ' · ',
            String(term.group || '未分组'), ' · 会话请求已发出',
            sessRequestedAt ? ` ${fmtClock(sessRequestedAt)}` : '')),
        h('span', { class: 'pill warn' }, icon('i-clock'), '等待接入'),
        h('span', { class: 'stamp' }, `最近联系 ${relPast(term.lastSeenAt, n)} · 下次预计联系 ${term.nextExpectedAt ? fmtClock(term.nextExpectedAt) : '—'}`),
        h('button', { class: 'btn btn-ghost', onclick: endSession }, '取消请求')));
    } else {
      headWrap.append(h('section', { class: 'panel session sess-head', style: 'margin-bottom:14px' },
        icon('i-bolt'), h('div', { class: 'id' },
          h('b', {}, String(term.name || term.deviceId)),
          h('div', { class: 'm' },
            h('span', { class: 'mono' }, String(term.deviceId)), ' · ',
            String(term.group || '未分组'), ' · 会话通道每 10 秒轮询')),
        kiosk ? pill('ok', '大屏运行中 · 网页大屏') : pill('ok', '应用运行中'),
        h('span', { style: 'flex:1' }),
        h('span', { class: 'live-ind' }, h('span', { class: 'pulse' }), '会话通道每 10 秒轮询'),
        h('span', { class: 'sess-timer' },
          h('span', { class: 'lbl' }, '剩余', h('br'), sessEndsAt ? '至自动结束' : '30 分钟默认'),
          h('span', { class: 'tt', dataset: { timer: '' } }, sessEndsAt ? fmtCountdown(sessEndsAt - n) : '--:--')),
        h('button', { class: 'btn btn-primary', onclick: endSession }, '结束会话')));
    }
  }

  async function endSession() {
    try {
      await api.del(`/api/admin/terminals/${encodeURIComponent(deviceId)}/session`, { calibrate: true });
      toast('会话已结束，终端恢复周期联系', 'ok');
      state.sessionCache.delete(sessionId);
      navigate(`/terminals/${encodeURIComponent(deviceId)}`);
    } catch (e) { toast(`结束会话失败：${e.message}`, 'err'); }
  }

  /* ── 左栏：应用状态（每 5 秒刷新） ── */
  function paintLeft() {
    const a = app;
    appStatusPanel.replaceChildren(
      panelH('应用状态', pill(term.appState === 'running' ? 'ok' : term.appState === 'degraded' ? 'err' : 'neutral', term.appState === 'running' ? '运行中' : term.appState === 'degraded' ? '异常' : term.appState === 'stopped' ? '未启动' : '升级中'), 'SP',
        stamp(`${Math.max(1, Math.round((n - term.lastSeenAt) / 60000))} 分钟前`, '', { label: '上报 ' })),
      h('div', { class: 'panel-b', style: 'padding-top:2px' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:10px' },
          h('span', { class: 'stamp' }, '后端 ', h('span', { class: 'mono', style: 'color:var(--ink-2)' }, `${a.backendHealth || '—'}${a.backendHealthMs != null ? ` ${a.backendHealthMs}ms` : ''}`))),
        h('div', { style: 'display:flex;flex-direction:column;gap:12px' },
          gauge('内存', `${fmtMb(a.memoryUsedMb)} / ${fmtMb(a.memoryLimitMb)}`, (a.memoryUsedMb || 0) / (a.memoryLimitMb || 1)),
          gauge('磁盘', `${fmtMb(a.diskUsedMb)} / ${fmtMb(a.diskTotalMb)}`, (a.diskUsedMb || 0) / (a.diskTotalMb || 1)),
          gauge('数据库', fmtMb(a.dbSizeMb), Math.min(1, (a.dbSizeMb || 0) / 4096))),
        h('div', { class: 'hairline-t', style: 'margin-top:12px;padding-top:10px' },
          h('div', { style: 'font-size:11px;color:var(--faint);letter-spacing:.1em;margin-bottom:7px' }, '模块'),
          h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
            plugins.map((p) => modchip(p, { gold: term.kioskActivated && p.id === 'fan.summer.webkiosk' })))),
        h('div', { class: 'live-ind', style: 'margin-top:12px' },
          h('span', { class: 'pulse' }), `每 5 秒刷新 · 最近更新 ${fmtClockSecRel()}`)));
    if (kioskPanel) {
      kioskPanel.replaceChildren(
        panelH('大屏实时状态', h('span', { class: 'pill warn', style: 'height:20px;font-size:11px' }, '网页大屏'), 'SP'),
        h('div', { class: 'panel-b', style: 'padding-top:2px' },
          h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:10px' },
            pill(kiosk.state === 'running' ? 'ok' : 'neutral', kiosk.state === 'running' ? '运行中' : String(kiosk.state || '未知')),
            kiosk.url ? h('span', { class: 'stamp abs mono', style: 'font-size:11px' }, String(kiosk.url)) : null),
          h('div', { style: 'display:flex;flex-direction:column;gap:12px' },
            gauge('大屏内存', `${fmtMb(kiosk.heapUsedMb)} / ${fmtMb(kiosk.heapLimitMb)}`, (kiosk.heapUsedMb || 0) / (kiosk.heapLimitMb || 1)),
            gauge('DOM 节点', `${fmtNum(kiosk.nodes)} / ${fmtNum(kiosk.nodeLimit)}`, (kiosk.nodes || 0) / (kiosk.nodeLimit || 1), '',
              ((kiosk.nodes || 0) / (kiosk.nodeLimit || 1) > 0.9) ? 'warn' : ''),
            gauge('缩放', `${Math.round((kiosk.zoomFactor || 1) * 100)}%`, Math.min(1, (kiosk.zoomFactor || 1) / 1.2))),
          h('div', { class: 'hairline-t', style: 'margin-top:12px;padding-top:6px' },
            h('div', { class: 'kv' }, h('span', { class: 'k' }, '重载次数'),
              h('span', { class: 'v num' }, `${fmtNum(kiosk.reloadCount ?? 0)} 次${kiosk.lastReloadReason ? ` · ${reloadReason(kiosk.lastReloadReason)}` : ''}`)))));
    }
    sessInfoPanel.replaceChildren(
      panelH('会话信息'),
      h('div', { class: 'panel-b', style: 'padding-top:2px' },
        kv('会话编号', h('span', { class: 'mono' }, String(sessionId))),
        kv('状态', sessState === 'requested' ? '等待接入' : '进行中'),
        kv('剩余时间', sessEndsAt ? h('span', { class: 'num' }, `${fmtCountdown(sessEndsAt - n)} / 至 ${fmtClock(sessEndsAt)} 自动结束`) : '默认 30 分钟'),
        kv('已执行指令', h('span', { class: 'num' }, `${ackCount} 条已确认`)),
        kv('日志已采集', h('span', { class: 'num' }, `${fmtNum(collected)} 行 / 上限 500 行`))));
  }
  let ackCount = 0;
  let collected = 0;
  let lastRefreshAt = n;
  function fmtClockSecRel() {
    const s = Math.max(0, Math.round((n - lastRefreshAt) / 1000));
    return s < 3 ? '刚刚' : `${s} 秒前`;
  }
  function kv(k, v) { return h('div', { class: 'kv' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v)); }

  /* ── 中栏：指令卡 ── */
  const cmdTracker = new Map(); // commandId -> { pillEl, resultEl }

  function cmdCard({ title, ic, desc, hint, buildParams, extraCtl, danger = false, noMain = false }) {
    let resultEl, pillEl, btn;
    const card = h('div', { class: `cmd-card${danger ? ' adv' : ''}` },
      h('div', { class: 'c-h' }, h('span', { class: 'ci' }, icon(ic)), h('b', {}, title), h('span', { class: 'sp' })),
      desc ? h('div', { class: 'c-d' }, desc) : null,
      extraCtl || null,
      h('div', { class: 'c-f' },
        noMain ? null : (btn = h('button', {
          class: `btn ${danger ? 'btn-danger' : 'btn-primary'} btn-sm`,
          onclick: () => {
            // 确认步骤：原地出现确认行
            if (card.querySelector('.confirm-row')) return;
            const params = buildParams ? buildParams() : {};
            if (params === null) return; // 校验失败（如网址非法），buildParams 内已提示
            const row = h('div', { class: 'confirm-row', role: 'alert' },
              h('span', {}, `确认下发「${title}」？`),
              h('button', { class: 'btn btn-danger btn-sm', onclick: confirm }, '确认执行'),
              h('button', { class: 'btn btn-ghost btn-sm', onclick: () => row.remove() }, '取消'));
            card.append(row);
          },
        }, danger ? '执行' : '下发指令')),
        hint ? h('span', { class: 'c-hint' }, hint) : null),
      h('div', { class: 'cmd-result', 'aria-live': 'polite' },
        resultEl = h('span', {}, ''),
        pillEl = h('span', {})));
    pillEl.style.display = 'none';

    async function confirm() {
      card.querySelectorAll('.confirm-row').forEach((r) => r.remove());
      if (btn) btn.disabled = true;
      const params = buildParams ? buildParams() : {};
      if (params === null) { if (btn) btn.disabled = false; return; }
      try {
        const r = await api.post(`/api/admin/terminals/${encodeURIComponent(deviceId)}/commands`, { type: params.type, params: params.params }, { calibrate: true });
        const cmd = r?.command;
        if (cmd?.id) cmdTracker.set(cmd.id, { pillEl, resultEl });
        pillEl.style.display = '';
        pillEl.replaceChildren(pill('pending', '已排队 · 待送达'));
        resultEl.textContent = `下发于 ${fmtClock(now())} · 终端 10 秒轮询会话通道送达`;
        toast(`「${title}」指令已排队`, 'ok');
      } catch (e) {
        pillEl.style.display = '';
        pillEl.replaceChildren(pill('err', '下发失败'));
        resultEl.textContent = e.message;
        toast(`「${title}」下发失败：${e.message}`, 'err');
      } finally {
        if (btn) btn.disabled = false;
      }
    }
    // 供「大屏控制」等自带按钮的卡片直接调用
    card.queue = (label, type, params) => {
      pillEl.style.display = '';
      pillEl.replaceChildren(pill('pending', '已排队 · 待送达'));
      resultEl.textContent = `${label} · 下发于 ${fmtClock(now())}`;
      return api.post(`/api/admin/terminals/${encodeURIComponent(deviceId)}/commands`, { type, params }, { calibrate: true })
        .then((r) => {
          const cmd = r?.command;
          if (cmd?.id) cmdTracker.set(cmd.id, { pillEl, resultEl });
          toast(`「${label}」指令已排队`, 'ok');
        })
        .catch((e) => {
          pillEl.replaceChildren(pill('err', '下发失败'));
          resultEl.textContent = e.message;
          toast(`「${label}」下发失败：${e.message}`, 'err');
        });
    };
    return card;
  }

  function paintCmds() {
    midWrap.replaceChildren();
    if (sessState !== 'active') return;
    const generic = h('div', {},
      h('div', { class: 'cap-line' }, icon('i-power'), '通用指令'),
      h('div', { class: 'cmds' },
        cmdCard({ title: '重启应用', ic: 'i-power', desc: '关闭并重启智流平台应用，约 20 秒。会话保持，期间指令暂存。', buildParams: () => ({ type: 'app.restart', params: {} }) }),
        cmdCard({
          title: '调整日志级别', ic: 'i-doc',
          extraCtl: (() => {
            const sel = h('select', { class: 'inp', 'aria-label': '日志级别' },
              ['DEBUG', 'INFO', 'WARN', 'ERROR'].map((l) => h('option', { value: l, selected: l === 'DEBUG' ? true : null }, l === 'DEBUG' ? 'DEBUG（本次会话）' : l === 'INFO' ? 'INFO（默认）' : l)));
            sel.dataset.role = 'loglevel';
            return sel;
          })(),
          hint: '会话结束后由终端策略恢复默认级别',
          buildParams: () => {
            const sel = midWrap.querySelector('[data-role="loglevel"]');
            return { type: 'logging.setLevel', params: { level: sel ? sel.value : 'DEBUG' } };
          },
        }),
        cmdCard({ title: '收集诊断信息', ic: 'i-box', desc: '打包最近日志、设置摘要与系统信息，随下次联系上传（约 2–6 MB）。', buildParams: () => ({ type: 'app.collectDiagnostics', params: {} }) })));

    // 契约命令表中不存在「重试更新」「执行脚本」「立即连接云端」类指令 → 不渲染（见交付报告）。

    midWrap.append(generic);

    if (kioskCapable) {
      let urlInp, openUrlInp, zoomSel, ctrlCard;
      midWrap.append(
        h('div', { class: 'cap-line' },
          modchip({ id: 'fan.summer.webkiosk' }, { gold: true }), '模块指令 · 网页大屏'),
        h('div', { class: 'cmds' },
          cmdCard({ title: '刷新大屏', ic: 'i-refresh', desc: '重新加载大屏页面，立即生效。', buildParams: () => ({ type: 'kiosk.reload', params: { reason: 'manual' } }) }),
          cmdCard({
            title: '跳转网址', ic: 'i-globe',
            extraCtl: urlInp = h('input', { class: 'inp', value: kiosk?.url ? String(kiosk.url) : 'https://', 'aria-label': '大屏网址' }),
            hint: '需以 http(s):// 开头 · 当前大屏地址将被替换',
            buildParams: () => {
              const u = urlInp.value.trim();
              if (!isHttpUrl(u)) { toast('网址必须以 http:// 或 https:// 开头', 'err'); return null; }
              return { type: 'kiosk.navigate', params: { url: u } };
            },
          }),
          ctrlCard = cmdCard({
            title: '大屏控制', ic: 'i-play',
            extraCtl: h('div', { class: 'row2', style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px' },
              h('div', { style: 'display:grid;gap:4px' },
                openUrlInp = h('input', { class: 'inp', value: kiosk?.url ? String(kiosk.url) : 'https://', 'aria-label': '启动大屏网址', placeholder: 'https://' }),
                h('button', {
                  class: 'btn btn-ghost btn-sm',
                  onclick: () => {
                    const u = openUrlInp.value.trim();
                    if (!isHttpUrl(u)) { toast('网址必须以 http:// 或 https:// 开头', 'err'); return; }
                    confirmKiosk('kiosk.open', { url: u }, '启动大屏');
                  },
                }, '启动大屏')),
              h('button', {
                class: 'btn btn-ghost btn-sm',
                onclick: () => confirmKiosk('kiosk.close', {}, '停止大屏'),
              }, icon('i-stop', 'ic ic-s'), '停止大屏')),
            desc: kioskCapable && !term.kioskActivated
              ? '大屏未运行：填入网址启动。停止后终端保持联系周期，仅大屏窗口退出。'
              : '停止后终端保持联系周期，仅大屏窗口退出。',
            noMain: true,
          }),
          cmdCard({
            title: '设置缩放', ic: 'i-zoom',
            extraCtl: zoomSel = h('select', { class: 'inp', 'aria-label': '缩放比例' },
              ['1', '0.9', '1.1', '1.2'].map((z) => h('option', { value: z, selected: z === '1' ? true : null }, `${Math.round(z * 100)}%`))),
            hint: '锁定策略允许 80–120%',
            buildParams: () => ({ type: 'kiosk.setZoom', params: { factor: Number(zoomSel.value) } }),
          }),
          cmdCard({ title: '重试进入步骤', ic: 'i-play', desc: '重新执行「自动进入大屏步骤」，用于登录态丢失时恢复。', buildParams: () => ({ type: 'kiosk.retryEnter', params: {} }) })));
    }

    midWrap.append(noteStrip('通用指令对所有终端可用；模块指令仅出现在已安装并激活对应模块的终端上。会话中的指令实时下发、结果实时回传。'));
  }

  // 大屏启停：确认对话框 → 排队（反馈显示在「大屏控制」卡上）
  async function confirmKiosk(type, params, label) {
    const { confirmDialog } = await import('../components.js');
    const ok = await confirmDialog({
      title: label,
      message: `确认向该终端下发「${label}」指令？指令将在 10 秒内送达会话通道。`,
      confirmText: label,
    });
    if (!ok) return;
    const ctrl = [...midWrap.querySelectorAll('.cmd-card')].find((c) => c.queue && c.textContent.includes('大屏控制'));
    if (ctrl?.queue) { ctrl.queue(label, type, params); return; }
    try {
      await api.post(`/api/admin/terminals/${encodeURIComponent(deviceId)}/commands`, { type, params }, { calibrate: true });
      toast(`「${label}」指令已排队`, 'ok');
    } catch (e) { toast(`「${label}」下发失败：${e.message}`, 'err'); }
  }

  /* ── 右栏：日志流 ── */
  let logSource = 'app';
  let logLevel = '';
  let logQ = '';
  const logLines = h('div', { class: 'log-lines', style: 'max-height:560px', 'aria-live': 'polite' });
  let logBuilt = false;

  function buildLogPanel() {
    const segSources = h('div', { class: 'seg', style: 'margin-left:4px', dataset: { role: 'logsrc' } });
    const opts = [['app', '应用主日志']];
    for (const p of plugins) {
      if (p.id === 'fan.summer.webkiosk' && !term.kioskActivated) continue;
      opts.push([`plugin:${p.id}`, modName(p.id)]);
    }
    for (const [v, label] of opts) {
      segSources.append(h('button', {
        class: v === logSource ? 'on' : '',
        onclick: () => { logSource = v; [...segSources.children].forEach((b, i) => b.classList.toggle('on', opts[i][0] === logSource)); fetchLogs(true); },
      }, label));
    }
    const segLevels = h('div', { class: 'seg' });
    for (const lv of ['', 'INFO', 'WARN', 'ERROR', 'DEBUG']) {
      segLevels.append(h('button', {
        class: logLevel === lv ? 'on' : '',
        onclick: () => { logLevel = lv; [...segLevels.children].forEach((b) => b.classList.toggle('on', b.textContent === (lv || '全部'))); fetchLogs(true); },
      }, lv || '全部'));
    }
    const sbox = h('div', { class: 'search', style: 'min-width:130px' }, icon('i-search'));
    const sinp = h('input', { placeholder: '搜索', 'aria-label': '搜索日志' });
    sbox.append(sinp);
    sinp.addEventListener('change', () => { logQ = sinp.value.trim(); fetchLogs(true); });

    const panel = h('section', { class: 'panel', style: 'margin-top:0' },
      h('div', { class: 'panel-h', style: 'flex-wrap:wrap;row-gap:8px' },
        h('h2', {}, '终端日志'), segSources, segLevels, sbox,
        h('span', { class: 'sp' }),
        h('span', { class: 'redaction-badge' }, icon('i-eye-off'), '已脱敏')),
      h('div', { class: 'panel-b' },
        h('div', { class: 'logbox' }, logLines),
        h('div', { style: 'display:flex;flex-direction:column;gap:3px;margin-top:9px' },
          h('span', { class: 'stamp' }, '仅上传最近 ', h('b', { class: 'num', style: 'color:var(--ink-2)' }, '500'), ' 行 · 敏感字段自动脱敏 · 每 2 秒轮询'))));
    logPanelWrap.replaceChildren(panel);
    logBuilt = true;
  }

  const lvCls = (l) => ({ INFO: 'i', WARN: 'w', ERROR: 'e', DEBUG: 'd' }[l] || 'i');
  async function fetchLogs(reset = false) {
    try {
      const r = await api.get(`/api/admin/terminals/${encodeURIComponent(deviceId)}/logs${qs({ source: logSource, level: logLevel, q: logQ, limit: 500 })}`, { calibrate: true });
      collected = r.collected ?? collected;
      paintLogs(r.items || []);
    } catch (e) {
      if (e.status === 409) {
        logPanelWrap.replaceChildren(h('section', { class: 'panel', style: 'margin-top:0' },
          h('div', { class: 'locked', style: 'padding:56px 30px' },
            h('span', { class: 'lk' }, icon('i-bolt')),
            h('div', { class: 't' }, '终端接入后开始推送日志'),
            h('div', { class: 'd' }, '接入后可按来源查看应用主日志与各插件日志，实时推送最近 500 行（可过滤、自动脱敏）。等待期间不产生流量。'))));
        return;
      }
      if (e.status !== 401) logLines.replaceChildren(h('div', { class: 'll' }, h('span', { class: 'lm', style: 'color:var(--red)' }, `拉取失败：${e.message}`)));
    }
  }
  function paintLogs(items) {
    logLines.replaceChildren(...(items.length ? items.map((l) => h('div', { class: 'll' },
      h('span', { class: 'lt' }, l.ts ? fmtClockSec(l.ts) : '--:--:--'),
      h('span', { class: `lv ${lvCls(l.level)}` }, String(l.level || 'INFO')),
      h('span', { class: 'lm' }, `${String(l.logger || '')} `, String(l.msg || ''))))
      : [h('div', { class: 'll' }, h('span', { class: 'lm', style: 'color:var(--faint)' }, '暂无匹配的日志行'))]));
  }

  /* ── 等待接入面板 ── */
  function paintWaiting() {
    midWrap.replaceChildren();
    const expectAt = term.nextExpectedAt || ((sessRequestedAt || n) + 3600 * 1000);
    const waitTotal = Math.max(60000, expectAt - (sessRequestedAt || (expectAt - 60000)));
    const waitPanel = h('div', { class: 'wait-panel' },
      h('span', { class: 'pill warn', style: 'margin-bottom:14px' }, icon('i-clock'), '等待终端接入'),
      h('div', { class: 'wait-count', dataset: { waitLeft: '' } }, fmtCountdown(Math.max(0, expectAt - n))),
      h('div', { style: 'font-size:13px;color:var(--ink-2);margin-top:8px' },
        '最长等待 ', h('b', { class: 'mono' }, fmtCountdown(Math.max(0, expectAt - n))),
        `（至下次预计联系 ${fmtClock(expectAt)}）`),
      h('div', { class: 'wait-bar', style: 'height:8px;border-radius:4px;background:var(--gold-line);position:relative;overflow:hidden;margin-top:14px' },
        h('i', { style: 'position:absolute;inset:0 auto 0 0;background:var(--gold-deep);border-radius:4px;width:' + Math.max(2, Math.min(98, 100 - (expectAt - n) / waitTotal * 100)) + '%' })),
      h('p', { style: 'font-size:12.5px;color:var(--muted);line-height:1.7;margin-top:13px' },
        `终端按需联系云端，将在 ${fmtClock(expectAt)} 周期联系时自动接入会话。`,
        h('br'), '如需立即接入，请网点同事在终端上点「立即连接云端」。'),
      h('div', { style: 'display:flex;gap:9px;margin-top:16px' },
        h('button', { class: 'btn btn-ghost', onclick: endSession }, '取消请求')));
    midWrap.append(waitPanel, noteStrip('等待期间可离开本页；终端接入后本页自动切换为会话视图。'));
  }

  /* ── 轮询 ── */
  // 会话接入后才存在的实时通道：2 秒日志轮询 + 5 秒指令回执刷新。
  // 页面以「等待接入」形态打开（发起会话后的正常路径）时 sessState 仍为
  // requested —— 只有状态翻转或直接以 active 打开时注册一次；否则指令状态
  // 胶囊永远停在「已排队 · 待送达」、日志流不再自动刷新。
  let liveTimersOn = false;
  function ensureLiveTimers() {
    if (liveTimersOn || sessState !== 'active') return;
    liveTimersOn = true;
    ctx.interval(() => {
      if (document.visibilityState !== 'visible') return;
      fetchLogs();
    }, 2000);
    ctx.interval(refreshCmdAcks, 5000);
  }

  paintHead();
  paintLeft();
  if (sessState === 'requested') { paintWaiting(); fetchLogs(true); }
  else { paintCmds(); buildLogPanel(); fetchLogs(true); ensureLiveTimers(); }

  let lastPaintedState = sessState;
  ctx.interval(async () => {
    // 终端状态 + 会话状态，每 5 秒
    try {
      const cur = await api.get(`/api/admin/terminals/${encodeURIComponent(deviceId)}`, { calibrate: true });
      if (!cur.sessionId) {
        // 会话结束
        state.sessionCache.delete(sessionId);
        el.replaceChildren(emptyBlock('会话已结束',
          '该终端当前没有进行中的会话，已恢复周期联系。',
          h('a', { class: 'btn btn-primary', href: `/terminals/${encodeURIComponent(deviceId)}` }, '返回终端详情')));
        stopAll();
        return;
      }
      Object.assign(term, cur.terminal || cur);
      const newStatus = cur.status || {};
      if (newStatus.app) { Object.assign(app, newStatus.app); }
      if (newStatus.plugins) { plugins.length = 0; plugins.push(...newStatus.plugins); }
      const newKiosk = (term.kioskActivated && newStatus.kiosk) ? newStatus.kiosk : null;
      if (newKiosk && kiosk) Object.assign(kiosk, newKiosk);
      // 会话字段：契约端点在终端详情内嵌 session 对象；mock 使用平铺字段。
      const liveSess = (term.session && term.session.id === sessionId) ? term.session : null;
      sessState = liveSess?.state || cur.sessionState || sessState;
      sessEndsAt = liveSess?.endsAt || cur.sessionEndsAt || sessEndsAt;
      sessRequestedAt = liveSess?.requestedAt || cur.sessionRequestedAt || sessRequestedAt;
      if (sessState !== lastPaintedState) {
        lastPaintedState = sessState;
        paintHead();
        if (sessState === 'active') { paintCmds(); if (!logBuilt) buildLogPanel(); fetchLogs(true); ensureLiveTimers(); }
        else paintWaiting();
      } else {
        paintHead();
        paintLeft();
      }
    } catch { /* 忽略单次失败 */ }
  }, 5000);

  ensureLiveTimers();

  // 会话倒计时每秒刷新
  ctx.interval(() => {
    if (sessState === 'active' && sessEndsAt) {
      const tt = headWrap.querySelector('[data-timer]');
      if (tt) tt.textContent = fmtCountdown(Math.max(0, sessEndsAt - now()));
    }
    if (sessState === 'requested' && term.nextExpectedAt) {
      const wl = midWrap.querySelector('[data-wait-left]');
      if (wl) wl.textContent = fmtCountdown(Math.max(0, term.nextExpectedAt - now()));
    }
  }, 1000);

  async function refreshCmdAcks() {
    if (!cmdTracker.size) return;
    try {
      const r = await api.get(`/api/admin/terminals/${encodeURIComponent(deviceId)}/commands`, { calibrate: true });
      const byId = new Map((r.items || []).map((c) => [c.id, c]));
      let acked = 0;
      for (const [cid, ui] of cmdTracker) {
        const c = byId.get(cid);
        if (!c) continue;
        if (c.state === 'executed' || c.ack?.ok) {
          ui.pillEl.replaceChildren(pill('ok', '已执行'));
          ui.resultEl.textContent = `已执行 ${c.ack?.finishedAt ? '· ' + fmtClock(c.ack.finishedAt) : ''}`;
          acked++;
        } else if (c.state === 'failed' || c.ack?.ok === false) {
          ui.pillEl.replaceChildren(pill('err', '失败'));
          ui.resultEl.textContent = String(c.ack?.error || '执行失败');
        } else if (c.state === 'expired') {
          ui.pillEl.replaceChildren(pill('neutral', '已过期'));
        }
      }
      ackCount = acked;
    } catch { /* ignore */ }
  }

  function stopAll() { ctx.cleanup(); }

  function reloadReason(r) {
    return { session: '维护会话', manual: '手动重拉', schedule: '定时刷新', memory: '内存超限自动重拉', dom: 'DOM 超限自动重拉' }[r] || String(r);
  }
}
