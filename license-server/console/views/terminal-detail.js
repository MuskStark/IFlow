// 终端详情 — GET /api/admin/terminals/{id}（terminal + status + settingsStates）
// 标签页: 概要 / 插件 / 设置 / 日志 / 更新 / 指令历史。
// 状态模型: lastSeenAt / nextExpectedAt / overdue —— 没有「在线/离线」。
import { h, icon, pill, stamp, modchip, modIcon, modName, displayName, gauge, relPast, relFuture, overdueFor, fmtAbs, fmtClock, fmtClockSec, fmtDateTime, fmtCountdown, fmtMb, fmtUptime, fmtDuration, fmtNum, now, isHttpUrl, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, emptyBlock, panelH, noteStrip, toast, searchBox } from '../components.js';
import { navigate, state } from '../app.js';

export const title = '终端详情';

export async function render(el, ctx) {
  const id = ctx.params.id;
  const tabFromQuery = ctx.query.get('tab') || 'ov';
  el.replaceChildren(loadingBlock('正在加载终端详情…'));

  let res;
  try {
    res = await api.get(`/api/admin/terminals/${encodeURIComponent(id)}`, { calibrate: true });
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  const t = res.terminal || res; // 兼容 terminal 包裹或平铺
  const status = res.status || {};
  const app = status.app || {};
  const plugins = status.plugins || [];
  const kiosk = (t.kioskActivated && status.kiosk) ? status.kiosk : null;
  const states = res.settingsStates || status.settings || {};
  const values = status.settingsValues || {};
  const n = now();

  document.title = `${t.name || t.deviceId} · 终端详情 · iFlow 云控中心`;
  ctx.setTitle('终端详情', `${t.name || t.deviceId} · ${t.deviceId} · ${t.group || '未分组'}`);

  /* 并行加载: 默认设置 / 包库 / 指令历史（失败不阻塞其它标签） */
  const [defaultsDoc, packages, commands] = await Promise.all([
    api.get('/api/admin/settings/defaults').catch(() => ({ platform: {}, plugins: {}, locks: [] })),
    api.get('/api/admin/packages').catch(() => ({ items: [] })),
    api.get(`/api/admin/terminals/${encodeURIComponent(id)}/commands`).catch(() => ({ items: [] })),
  ]);
  const pkgFor = (pid, kind) => (packages.items || []).find((p) =>
    (p.pluginId === pid || p.name === pid || p.id === pid) && (!kind || p.kind === kind));
  const latestAppPkg = (packages.items || []).filter((p) => p.kind === 'app')
    .sort((a, b) => String(b.version).localeCompare(String(a.version)))[0];

  const intervalMin = (t.lastSeenAt && t.nextExpectedAt && t.nextExpectedAt > t.lastSeenAt)
    ? Math.round((t.nextExpectedAt - t.lastSeenAt) / 60000) : null;
  const fresh = stamp(relPast(t.lastSeenAt, n), fmtAbs(t.lastSeenAt, n), { label: '以下指标 ' });

  /* ── 头卡 ── */
  const headPills = [appStatePill(t), statusPill(t)];
  if (t.kioskActivated) headPills.push(h('span', { class: 'pill warn' }, '网页大屏 · 已激活'));
  const ctaCol = h('div', { class: 'term-cta', dataset: { cta: '' } });
  const head = h('section', { class: 'panel term-head', style: 'margin-bottom:14px' },
    h('div', { class: 'th-id' },
      h('h2', {}, h('span', {}, String(t.name || t.deviceId)), ...headPills),
      h('div', { class: 'meta' },
        h('span', { class: 'mono' }, String(t.deviceId)),
        h('span', {}, String(t.group || '未分组')),
        (t.tags || []).map((tg) => h('span', { class: 'tag' }, String(tg))),
        h('span', {}, '应用 ', h('b', { class: 'mono', style: 'color:var(--ink)' }, String(t.appVersion || '—'))),
        h('span', {}, `${osShort(t.os)} · ${t.installType === 'system' ? '系统级安装' : '用户目录安装'}`),
        t.kioskActivated && kiosk?.url ? h('span', {}, '大屏 ', h('span', { class: 'mono' }, String(kiosk.url))) : null,
        app.memoryUsedMb != null ? h('span', {}, '内存 ', h('span', { class: 'num' }, `${fmtMb(app.memoryUsedMb)} / ${fmtMb(app.memoryLimitMb)}`)) : null),
      h('div', { class: 'meta', style: 'margin-top:7px' },
        stamp(relPast(t.lastSeenAt, n), fmtAbs(t.lastSeenAt, n), { label: '最近联系 ' }),
        t.overdue
          ? stamp(overdueFor(t.nextExpectedAt, n), t.nextExpectedAt ? fmtAbs(t.nextExpectedAt, n) : '', { label: '下次预计联系 ' })
          : stamp(relFuture(t.nextExpectedAt, n), t.nextExpectedAt ? fmtClock(t.nextExpectedAt) : '', { label: '下次预计联系 ' })),
    ),
    ctaCol);

  renderCta();

  /* ── 标签页 ── */
  const tabsBar = h('div', { class: 'tabs', role: 'tablist' });
  const panels = {};
  const TABS = [
    ['ov', '概要'], ['plug', '插件'], ['set', '设置'], ['log', '日志'], ['upd', '更新'], ['cmd', '指令历史'],
  ];
  let currentTab = TABS.some(([k]) => k === tabFromQuery) ? tabFromQuery : 'ov';

  function switchTab(key, { push = true } = {}) {
    currentTab = key;
    for (const [k, label] of TABS) {
      const btn = tabsBar.querySelector(`[data-tab-btn="${k}"]`);
      btn.classList.toggle('on', k === key);
      btn.setAttribute('aria-selected', String(k === key));
      panels[k].hidden = k !== key;
    }
    if (push) history.replaceState({}, '', `/terminals/${encodeURIComponent(id)}${qs({ tab: key !== 'ov' ? key : '' })}`);
    if (key === 'log') logTab.start();
    else logTab.stop();
    if (key === 'cmd') cmdTab.refresh();
  }

  for (const [k, label] of TABS) {
    const extra = h('span', { class: 'pill neutral' });
    const b = h('button', {
      dataset: { tabBtn: k }, role: 'tab', 'aria-selected': 'false',
      onclick: () => switchTab(k),
    }, label, extra);
    tabsBar.append(b);
  }

  /* ═══ 概要 ═══ */
  const queuedCmds = (commands.items || []).filter((c) => c.state === 'queued');
  const ovPanels = [];

  const gauges = h('div', { class: 'ov-grid' });
  if (app.memoryUsedMb != null) gauges.append(gauge('内存使用', `${fmtMb(app.memoryUsedMb)} / ${fmtMb(app.memoryLimitMb)}`,
    app.memoryUsedMb / (app.memoryLimitMb || 1),
    h('span', {}, `上限 ${fmtNum(app.memoryLimitMb)} MB`, stamp(relPast(t.lastSeenAt, n), '', { label: ' ' }))));
  if (app.diskUsedMb != null) gauges.append(gauge('磁盘占用', `${fmtMb(app.diskUsedMb)} / ${fmtMb(app.diskTotalMb)}`,
    app.diskUsedMb / (app.diskTotalMb || 1), '', ''));
  if (app.dbSizeMb != null) gauges.append(gauge('数据库大小', fmtMb(app.dbSizeMb), Math.min(1, app.dbSizeMb / 4096), ''));
  if (app.uptimeSeconds != null) gauges.append(gauge('运行时长', fmtUptime(app.uptimeSeconds), Math.min(1, app.uptimeSeconds / 172800), ''));

  const appPanel = h('section', { class: 'panel', style: 'margin-top:0' },
    panelH('应用状态', appStatePill(t), 'SP', fresh),
    gauges,
    h('div', { class: 'hairline-t', style: 'padding:12px 18px 16px;display:grid;grid-template-columns:1fr 1fr;gap:6px 26px' },
      kvRow('后端健康', app.backendHealth ? `${app.backendHealth === 'ok' ? '正常' : app.backendHealth}${app.backendHealthMs != null ? ` · 健康检查 ${app.backendHealthMs}ms` : ''}` : '—'),
      kvRow('最近错误', app.errors24h != null ? `${app.errors24h} 条（近 24 小时）` : '—'),
      kvRow('检查间隔', intervalMin ? `${intervalMin} 分钟 · 下次预计联系 ${t.nextExpectedAt ? fmtClock(t.nextExpectedAt) : '—'}` : '—'),
      kvRow('待送达指令', queuedCmds.length
        ? h('span', { style: 'color:var(--gold-deep)' }, `${queuedCmds.length} 条 · ${cmdLabel(queuedCmds[0])}（预计 ${t.nextExpectedAt ? fmtClock(t.nextExpectedAt) : ''} 送达）`)
        : '无')));

  /* 模块卡 */
  const modRows = plugins.map((p) => {
    const isKiosk = p.id === 'fan.summer.webkiosk';
    const avail = pkgFor(p.id, 'plugin');
    const hasAvail = avail && avail.version && avail.version !== p.version;
    return h('div', { class: 'modrow' },
      modchip(p, { gold: t.kioskActivated && isKiosk }),
      h('span', { class: 'mn' }, displayName(p.id, p.name)),
      h('span', { class: 'ms' }, String(p.id)),
      h('span', { class: 'mv' }, `v${p.version || '—'}${hasAvail ? ` · 可用 ${avail.version}` : ''}`),
      h('span', { class: 'mp' }, pluginPill(p)),
      t.kioskActivated && isKiosk ? h('span', { class: 'mp' }, pill('warn', kiosk?.state === 'running' ? '已激活 · 大屏运行中' : '已激活')) : null);
  });
  const modPanel = h('section', { class: 'panel' },
    panelH('模块', h('span', { class: 'sub' }, moduleSubOf(plugins, t, kiosk)), 'SP',
      h('a', { class: 'link', href: '#', dataset: { jump: 'plug' } }, '管理插件', icon('i-arrow-r', 'ic ic-s'))),
    h('div', { class: 'rows' }, modRows.length ? modRows : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '未上报任何插件'))));

  /* 大屏运行状态（仅已激活） */
  if (kiosk) {
    ovPanels.push(h('section', { class: 'panel' },
      panelH('大屏运行状态', h('span', { class: 'pill warn' }, '网页大屏模块'),
        pill(kiosk.state === 'running' ? 'ok' : 'neutral', kiosk.state === 'running' ? '运行中' : (kiosk.state || '未知')),
        'SP', fresh),
      h('div', { class: 'ov-grid' },
        gauge('大屏内存使用', `${fmtMb(kiosk.heapUsedMb)} / ${fmtMb(kiosk.heapLimitMb)}`, (kiosk.heapUsedMb || 0) / (kiosk.heapLimitMb || 1), '超限将自动重拉'),
        gauge('DOM 节点', `${fmtNum(kiosk.nodes)} / ${fmtNum(kiosk.nodeLimit)}`, (kiosk.nodes || 0) / (kiosk.nodeLimit || 1),
          (kiosk.nodes || 0) / (kiosk.nodeLimit || 1) > 0.9 ? '接近阈值，下次刷新预计回落' : '', ((kiosk.nodes || 0) / (kiosk.nodeLimit || 1) > 0.9) ? 'warn' : ''),
        gauge('界面缩放', `${Math.round((kiosk.zoomFactor || 1) * 100)}%`, Math.min(1, (kiosk.zoomFactor || 1) / 1.2), ''),
        gauge('大屏运行时长', fmtUptime(kiosk.uptimeSeconds), Math.min(1, (kiosk.uptimeSeconds || 0) / 172800), '')),
      h('div', { class: 'hairline-t', style: 'padding:12px 18px 16px;display:grid;grid-template-columns:1fr 1fr;gap:6px 26px' },
        kvRow('大屏地址', kiosk.url ? h('span', { class: 'mono' }, String(kiosk.url)) : '—'),
        kvRow('重载次数', `共 ${fmtNum(kiosk.reloadCount ?? 0)} 次${kiosk.lastReloadReason ? ` · 最近原因：${reloadReason(kiosk.lastReloadReason)}` : ''}`))));
    // 最近重载（从 status 推导：次数 + 最近原因 + 运行时长起点）
    const reloadStart = kiosk.uptimeSeconds != null ? n - kiosk.uptimeSeconds * 1000 : null;
    ovPanels.push(h('section', { class: 'panel' },
      panelH('最近重载', h('span', { class: 'sub' }, '由最近一次上报推导 · 网页大屏'), 'SP',
        h('a', { class: 'link', href: '#', dataset: { jump: 'log' } }, '进入会话查看完整日志', icon('i-arrow-r', 'ic ic-s'))),
      h('div', { class: 'panel-b', style: 'padding-top:4px' },
        h('div', { class: 'tl' },
          h('div', { class: `tl-item ${kiosk.state === 'running' ? 'ok' : 'err'}` },
            reloadStart ? h('span', { class: 'when' }, fmtAbs(reloadStart, n)) : null,
            kiosk.lastReloadReason
              ? `${reloadReason(kiosk.lastReloadReason)} · 之后持续${kiosk.state === 'running' ? '运行' : '停止'}`
              : '暂无重载记录'),
          h('div', { class: 'tl-item' }, h('span', { class: 'when' }, '累计'),
            `重载 ${fmtNum(kiosk.reloadCount ?? 0)} 次${kiosk.lastError ? ' · 最近错误已记录' : ''}`)))));
  }

  /* 基础信息 */
  const basicPanel = h('section', { class: 'panel', style: 'margin-top:0' },
    panelH('基础信息', 'SP', h('button', { class: 'btn btn-ghost btn-sm', onclick: () => promptRename(t) }, '编辑名称与标签')),
    h('div', { class: 'panel-b', style: 'padding-top:2px' },
      kvRow('设备号', h('span', { class: 'mono' }, String(t.deviceId))),
      kvRow('机器码', h('span', { class: 'mono' }, String(t.machineCode || '—'))),
      kvRow('分组', String(t.group || '未分组')),
      kvRow('操作系统', `${t.os || '—'}${t.arch ? ` (${t.arch})` : ''}`),
      kvRow('安装类型', t.installType === 'system' ? '系统级（应用更新需人工处理）' : '用户目录（支持远程升级）'),
      kvRow('应用版本', h('span', { class: 'mono' }, String(t.appVersion || '—')))));
  if (queuedCmds.length) {
    basicPanel.after(h('div', { class: 'note-strip gold' },
      icon('i-info'),
      h('span', {}, `${queuedCmds.length} 条指令待送达：`, h('b', {}, queuedCmds.slice(0, 2).map((c) => cmdLabel(c)).join('、')),
        `。终端将在 ${t.nextExpectedAt ? fmtClock(t.nextExpectedAt) : '下次联系'} 时执行并回传结果。`)));
  }

  const ovCol = h('div', { class: 'col' }, appPanel, modPanel, ...ovPanels);
  const ovSide = h('div', { class: 'col' }, basicPanel);
  panels.ov = h('div', {}, h('div', { class: 'grid-detail' }, ovCol, ovSide));

  /* ═══ 插件 ═══ */
  const plugTable = h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, h('th', {}, '模块'), h('th', {}, '版本（已装 · 可用）'), h('th', {}, '状态'), h('th', {}, '最近错误'), h('th', {}, ''))),
    h('tbody', {}, plugins.map((p) => {
      const isKiosk = p.id === 'fan.summer.webkiosk';
      const avail = pkgFor(p.id, 'plugin');
      const hasAvail = avail && avail.version && avail.version !== p.version;
      const acts = [];
      if (hasAvail) acts.push(h('button', {
        class: 'btn btn-primary btn-sm',
        onclick: () => navigate(`/updates${qs({ new: '1', packageId: avail.id, deviceIds: t.deviceId })}`),
      }, '更新'));
      if (t.kioskActivated && isKiosk && kiosk?.url && isHttpUrl(kiosk.url)) {
        acts.push(h('a', { class: 'btn btn-gold btn-sm', style: 'margin-left:6px', href: String(kiosk.url), target: '_blank', rel: 'noopener', 'data-external': '1' }, '查看大屏'));
      }
      acts.push(h('button', {
        class: 'btn btn-ghost btn-sm', style: 'margin-left:6px',
        onclick: () => { switchTab('log'); logTab.setSource(`plugin:${p.id}`); },
      }, '查看日志'));
      acts.push(h('button', {
        class: 'btn btn-quiet btn-sm', style: 'margin-left:6px',
        onclick: async () => {
          const enable = !p.enabled;
          try {
            await api.post(`/api/admin/terminals/${encodeURIComponent(id)}/commands`, { type: 'plugin.setEnabled', params: { pluginId: p.id, enabled: enable } }, { calibrate: true });
            toast(`${enable ? '启用' : '停用'}指令已排队，终端下次联系时执行`, 'ok');
            cmdTab.refresh();
          } catch (e) { toast(`失败：${e.message}`, 'err'); }
        },
      }, p.enabled ? '停用' : '启用'));
      return h('tr', {},
        h('td', { class: 'cell-main' },
          modchip(p, { gold: t.kioskActivated && isKiosk }), h('b', {}, displayName(p.id, p.name)), h('div', { class: 'cell-id mono' }, String(p.id))),
        h('td', { class: 't-num mono' }, `${p.version || '—'}${hasAvail ? ` · 可用 ${avail.version}` : ` · ${p.version || '—'}`}`),
        h('td', {}, pluginPill(p), t.kioskActivated && isKiosk ? h('span', { class: 'pill warn', style: 'margin-left:5px' }, '已激活') : null),
        h('td', { style: p.lastError ? 'color:var(--red)' : 'color:var(--faint)' }, p.lastError ? String(p.lastError) : '—'),
        h('td', { style: 'text-align:right' }, acts));
    })));
  panels.plug = h('div', {},
    h('section', { class: 'panel', style: 'margin-top:0' },
      panelH('已安装插件', h('span', { class: 'sub' }, moduleSubOf(plugins, t, kiosk)), 'SP',
        h('span', { class: 'stamp' }, '停用立即生效并计入审计 · 异常插件可先查看日志')),
      plugTable),
    noteStrip(t.kioskActivated
      ? '「查看大屏」仅出现在已激活大屏的终端上；插件更新可立即排队或安排分批分发（见更新与分发）。'
      : '该终端未激活网页大屏，因此没有任何大屏入口；插件更新可立即排队或安排分批分发（见更新与分发）。'));

  /* ═══ 设置 ═══ */
  panels.set = buildSettingsTab();

  /* ═══ 日志 ═══ */
  const logTab = buildLogTab();
  panels.log = logTab.root;

  /* ═══ 更新 ═══ */
  const plugUpdRows = plugins.map((p) => {
    const avail = pkgFor(p.id, 'plugin');
    const hasAvail = avail && avail.version && avail.version !== p.version;
    const isKiosk = p.id === 'fan.summer.webkiosk';
    return h('tr', {},
      h('td', { class: 'cell-main' },
        h('b', {}, displayName(p.id, p.name)),
        h('div', { class: 'cell-id' }, `${p.id}${avail?.size != null ? ` · ${fmtMb(avail.size)}` : ''}`)),
      h('td', { class: 't-num mono' }, String(p.version || '—')),
      h('td', { class: 't-num mono' }, avail?.version ? String(avail.version) : '—'),
      h('td', {}, hasAvail ? pill('warn', '可更新') : pill('ok', '最新')),
      h('td', { style: 'text-align:right' }, hasAvail
        ? h('button', {
          class: `btn ${plugins.findIndex((x) => x.id === p.id) === 0 ? 'btn-primary' : 'btn-ghost'} btn-sm`,
          onclick: () => navigate(`/updates${qs({ new: '1', packageId: avail.id, deviceIds: t.deviceId })}`),
        }, '安排更新') : null));
  });
  const appIsSystem = t.installType === 'system';

  /* §5.3 应用更新符合性（与服务器同一规则的前端投影）+ 单终端直装 */
  const verNum = (x) => String(x || '').split(/[-+]/)[0].split('.').map((s) => parseInt(s, 10) || 0);
  const verLess = (a, b) => {
    const aa = verNum(a), bb = verNum(b);
    for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
      const x = aa[i] || 0, y = bb[i] || 0;
      if (x !== y) return x < y;
    }
    return false;
  };
  const appUpdateCheck = (pkg) => {
    if (!pkg || pkg.kind !== 'app' || !pkg.verified) return { ok: false, why: '没有已验证的程序包' };
    if (t.installType !== 'user-dir') return { ok: false, why: '系统级安装无法远程更新应用' };
    const plat = /windows/i.test(t.os || '') ? 'windows'
      : /uos|linux|deepin|kylin/i.test(t.os || '') ? 'linux' : '';
    if (plat && pkg.platform && plat !== pkg.platform) return { ok: false, why: `程序包平台（${pkg.platform}）与终端系统不符` };
    const arch = { x86_64: 'x64', amd64: 'x64', x64: 'x64', arm64: 'arm64', aarch64: 'arm64' }[String(t.arch || '').toLowerCase()] || '';
    if (arch && pkg.arch && arch !== pkg.arch) return { ok: false, why: `程序包架构（${pkg.arch}）与终端（${t.arch}）不符` };
    if (!t.appVersion) return { ok: false, why: '终端尚未上报应用版本' };
    if (!verLess(t.appVersion, pkg.version)) return { ok: false, why: '终端已是最新或更新的版本' };
    return { ok: true };
  };
  const appChk = appUpdateCheck(latestAppPkg);
  const queueAppUpdate = async () => {
    try {
      await api.post(`/api/admin/terminals/${encodeURIComponent(id)}/commands`, {
        type: 'update.apply',
        params: {
          packageId: latestAppPkg.id, sha256: latestAppPkg.sha256, signature: latestAppPkg.signature,
          keyId: latestAppPkg.keyId, version: latestAppPkg.version,
          platform: latestAppPkg.platform, arch: latestAppPkg.arch,
        },
      }, { calibrate: true });
      toast(`更新 ${latestAppPkg.version} 指令已排队，终端下次联系时执行并回传结果`, 'ok');
      cmdTab.refresh();
    } catch (e) { toast(`排队失败：${e.message}`, 'err'); }
  };

  panels.upd = h('div', {},
    h('div', { class: 'grid-2' },
      h('section', { class: 'panel', style: 'margin-top:0' },
        panelH('插件更新', h('span', { class: 'sub' }, `签名校验通过后安装 · 共 ${plugins.length} 个`)),
        h('table', { class: 'tbl' },
          h('thead', {}, h('tr', {}, h('th', {}, '模块'), h('th', {}, '已安装'), h('th', {}, '可用版本'), h('th', {}, '状态'), h('th', {}, ''))),
          h('tbody', {}, plugUpdRows))),
      h('div', { class: 'col' },
        h('section', { class: 'panel', style: 'margin-top:0' },
          panelH('应用更新', 'SP',
            h('span', { class: 'stamp' }, '目标版本 ', h('b', { class: 'mono', style: 'color:var(--ink-2)' }, String(latestAppPkg?.version || t.appVersion || '—')))),
          h('div', { class: 'panel-b', style: 'padding-top:2px' },
            kvRow('当前版本', h('span', { class: 'mono' }, `${t.appVersion || '—'}${latestAppPkg && latestAppPkg.version !== t.appVersion ? '' : ' · 已是最新'}`)),
            kvRow('安装类型', appIsSystem ? '系统级 · 无法远程更新应用' : '用户目录 · 可远程升级'),
            kvRow('可用程序包', latestAppPkg ? h('span', { class: 'mono' }, `${latestAppPkg.name} ${latestAppPkg.version}`, h('div', { class: 'cell-id' }, `${latestAppPkg.platform || '—'} · ${latestAppPkg.arch || '—'}${latestAppPkg.verified ? ` · 已验证 ${latestAppPkg.keyId || ''}` : ' · 未验证'}`)) : '—'),
            kvRow('本次更新', appChk.ok
              ? h('button', { class: 'btn btn-primary btn-sm', onclick: queueAppUpdate }, icon('i-download', 'ic ic-s'), '安装此更新')
              : h('span', { style: 'color:var(--faint)' }, `不可远程安装 · ${appChk.why}`)))),
        appIsSystem
          ? h('div', { class: 'note-strip red', style: 'margin-top:12px' },
            icon('i-warn'),
            h('span', {}, '系统级安装需人工处理：应用不会远程更新（分发创建时即标记为不符合）；插件更新不受此限制。'))
          : noteStrip('用户目录安装的应用可单台直接排队更新，也可在「更新与分发」创建分批任务（仅版本更旧、平台与架构匹配的终端会被纳入）。'))));

  /* ═══ 指令历史 ═══ */
  const cmdTab = buildCmdTab();
  panels.cmd = cmdTab.root;

  /* ── 组装 ── */
  el.replaceChildren(head, tabsBar, ...TABS.map(([k]) => panels[k]));
  for (const a of el.querySelectorAll('[data-jump]')) {
    a.addEventListener('click', (e) => { e.preventDefault(); switchTab(a.dataset.jump); });
  }
  switchTab(currentTab, { push: false });

  /* ── CTA 逻辑 ── */
  function renderCta() {
    ctaCol.replaceChildren();
    if (t.sessionId) {
      const endsAt = t.session?.endsAt || t.sessionEndsAt || null;
      ctaCol.append(
        h('span', { class: 'sess-timer', dataset: { ctaTimer: '' } },
          h('span', { class: 'lbl' }, '剩余', h('br'), '至自动结束'),
          h('span', { class: 'tt', dataset: { ctaCount: '' } }, endsAt ? fmtCountdown(Math.max(0, endsAt - now())) : '--:--')),
        h('div', { style: 'display:flex;gap:8px' },
          h('a', { class: 'btn btn-gold', href: `/sessions/${encodeURIComponent(t.sessionId)}`, style: 'flex:1' }, icon('i-bolt'), '打开会话'),
          h('button', {
            class: 'btn btn-ghost', style: 'flex:1',
            onclick: async () => {
              try {
                await api.del(`/api/admin/terminals/${encodeURIComponent(id)}/session`, { calibrate: true });
                toast('会话已结束', 'ok');
                t.sessionId = null;
                renderCta(); logTab.reset();
              } catch (e) { toast(`结束会话失败：${e.message}`, 'err'); }
            },
          }, '结束会话')),
        h('span', { class: 'wait-note' }, '终端每 10 秒轮询会话通道 · 结束后恢复周期联系'));
      // 倒计时需要 endsAt —— 会话页负责精确倒计时；这里轮询终端拿到 endsAt 后展示
      ctx.interval(async () => {
        try {
          const cur = await api.get(`/api/admin/terminals/${encodeURIComponent(id)}`);
          if (!cur.sessionId) { t.sessionId = null; renderCta(); return; }
          const liveEndsAt = cur.session?.endsAt ?? cur.sessionEndsAt;
          if (liveEndsAt) t.sessionEndsAt = liveEndsAt;
          const tt = ctaCol.querySelector('[data-cta-count]');
          const shown = cur.session?.endsAt || t.sessionEndsAt;
          if (tt && shown) tt.textContent = fmtCountdown(Math.max(0, shown - now()));
        } catch { /* ignore */ }
      }, 5000);
    } else {
      const waitMin = t.nextExpectedAt ? Math.max(1, Math.round((t.nextExpectedAt - n) / 60000)) : null;
      ctaCol.append(
        h('button', {
          class: 'btn btn-primary btn-lg',
          onclick: async () => {
            try {
              const r = await api.post(`/api/admin/terminals/${encodeURIComponent(id)}/session`, undefined, { calibrate: true });
              const s = r?.session;
              if (s?.id) {
                state.sessionCache.set(s.id, t.deviceId);
                state.sessionMeta.set(s.id, s);
                t.sessionId = s.id; t.sessionEndsAt = s.endsAt; t.sessionState = s.state;
              }
              toast(s?.state === 'requested' ? '会话请求已发出，等待终端接入' : '终端已接入会话', 'ok');
              navigate(`/sessions/${encodeURIComponent(s?.id || t.deviceId)}`);
            } catch (e) {
              if (e.status === 409) toast(e.message, 'err');
              else toast(`发起会话失败：${e.message}`, 'err');
            }
          },
        }, icon('i-bolt'), '进入维护会话'),
        h('span', { class: 'wait-note' }, icon('i-clock'), '预计最长等待 ',
          h('b', { class: 'num' }, waitMin != null ? `${waitMin} 分钟` : '至下次联系'),
          '，终端将在下次联系时接入'),
        h('span', { class: 'wait-note', style: 'color:var(--faint)' }, '如需立即接入，可在终端上点「立即连接云端」'));
    }
  }

  /* ── 设置标签页 ── */
  function buildSettingsTab() {
    const edits = new Map(); // dottedKey -> newValue
    const locksNew = new Set(defaultsDoc.locks || []);
    const locksRemoved = new Set();

    const rowFor = (scope, pluginId, key, value) => {
      const dotted = pluginId ? `plugins.${pluginId}.${key}` : `platform.${key}`;
      // The terminal reports platform keys BARE in status.settings ({"logLevel":"local"})
      // while plugin keys are dotted (plugins.<id>.<key>) — match both, or every pill
      // would degrade to 默认 and a locked key would look unlocked on the terminal.
      const reported = pluginId ? states[dotted] : (states[key] ?? states[dotted]);
      const st = reported || (locksNew.has(dotted) ? 'locked' : 'default');
      const original = value;
      const pillEl = h('span', { class: 'st' });
      const paintPill = () => {
        pillEl.replaceChildren(
          edits.has(dotted) ? pill('warn', '已修改·未下发')
            : st === 'locked' ? pill('ink', '锁定', 'i-lock')
              : st === 'local' ? pill('warn', '本地已改', 'i-info')
                : pill('neutral', '默认'));
      };
      paintPill();

      const valEl = h('div', { class: 'v' });
      const editor = editorFor(pluginId, key, original, (v) => {
        if (v === original) edits.delete(dotted); else edits.set(dotted, v);
        paintPill(); paintDirty();
      });
      valEl.append(editor);

      const lockBtn = h('button', {
        class: 'btn btn-quiet btn-sm',
        onclick: () => {
          if (locksNew.has(dotted)) { locksNew.delete(dotted); locksRemoved.add(dotted); }
          else { locksNew.add(dotted); locksRemoved.delete(dotted); }
          paintLock(); paintDirty();
        },
      });
      const paintLock = () => {
        lockBtn.textContent = '';
        lockBtn.append(locksNew.has(dotted) ? '解除锁定' : '锁定');
      };
      paintLock();

      const opEl = h('span', { class: 'op' }, lockBtn);
      return h('div', { class: 'set-row', dataset: { key: dotted } },
        h('div', { class: 'k' }, settingsLabel(key), h('span', { class: 'd mono' }, dotted)),
        valEl, pillEl, opEl);
    };

    const platformRows = Object.entries(defaultsDoc.platform || {}).map(([k, v]) => rowFor('platform', null, k, v));
    const pluginSecs = Object.entries(defaultsDoc.plugins || {}).map(([pid, kv]) => {
      const entries = Object.entries(kv || {});
      const isKiosk = pid === 'fan.summer.webkiosk';
      const sec = h('details', { class: 'plugsec', open: isKiosk ? null : true },
        h('summary', {},
          icon('i-chev-r', 'ic chev'),
          modchip({ id: pid }, { gold: isKiosk }),
          h('span', { class: 'ttl' }, modName(pid), h('span', { class: 'slug' }, ` ${pid}`)),
          h('span', { class: 'cnt stamp' }, `${entries.length} 项`)),
        h('div', { class: 'p-body' }, entries.map(([k, v]) => rowFor('plugins', pid, k, v))));
      return sec;
    });

    const dirtyInfo = h('span', { class: 'stamp set-dirty', dataset: { dirty: '' } });
    const paintDirty = () => {
      const nEdits = edits.size + [...locksNew].filter((k) => !((defaultsDoc.locks || []).includes(k))).length;
      dirtyInfo.textContent = nEdits ? `${nEdits} 项修改待下发` : '';
      sendBtn.disabled = nEdits === 0;
    };

    const sendBtn = h('button', {
      class: 'btn btn-primary btn-sm', disabled: true,
      onclick: async () => {
        const changed = [...edits.entries()].map(([k, v]) => [k, typeof v === 'string' && v === '' ? '（空）' : JSON.stringify(v)]);
        const { openDrawer } = await import('../components.js');
        const d = openDrawer({
          title: '下发默认设置',
          sub: 'PUT /api/admin/settings/defaults · 对全平台终端生效（分组级默认值将在后续版本提供）',
          body: h('div', {},
            h('div', { class: 'kv' }, h('span', { class: 'k' }, '变更项'), h('span', { class: 'v num' }, `${edits.size + locksNew.size - (defaultsDoc.locks || []).filter((k) => locksNew.has(k)).length} 项`)),
            h('div', { style: 'border:1px solid var(--hairline-2);border-radius:12px;padding:10px 12px;margin-top:4px' },
              changed.map(([k, v]) => h('div', { class: 'kv', style: 'padding:3px 0' }, h('span', { class: 'k' }, k), h('span', { class: 'v mono' }, String(v)))),
              [...locksNew].filter((k) => !(defaultsDoc.locks || []).includes(k)).map((k) =>
                h('div', { class: 'kv', style: 'padding:3px 0' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, h('b', {}, '锁定'), '，终端不可修改')))),
            noteStrip('默认值经终端下次联系生效；锁定项终端本地不可修改。', 'gold', 'i-warn')),
          footer: [
            h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
            h('button', {
              class: 'btn btn-primary',
              onclick: async () => {
                const doc = JSON.parse(JSON.stringify(defaultsDoc));
                for (const [dotted, v] of edits) {
                  const parts = dotted.split('.');
                  if (parts[0] === 'platform') doc.platform[parts[1]] = v;
                  else if (parts[0] === 'plugins') {
                    doc.plugins[parts[1]] = doc.plugins[parts[1]] || {};
                    doc.plugins[parts[1]][parts.slice(2).join('.')] = v;
                  }
                }
                doc.locks = [...locksNew];
                try {
                  await api.put('/api/admin/settings/defaults', doc, { calibrate: true });
                  d.close();
                  toast('默认设置已下发，终端下次联系时生效', 'ok');
                  edits.clear();
                  ctx.rerender();
                } catch (e) { toast(`下发失败：${e.message}`, 'err'); }
              },
            }, icon('i-send'), '确认下发'),
          ],
        });
      },
    }, icon('i-send'), '下发修改');

    paintDirty();

    return h('div', {},
      h('section', { class: 'panel', style: 'margin-top:0' },
        panelH('终端设置 · 云端默认值', h('span', { class: 'sub' }, `与全平台默认值对比 · ${relPast(t.lastSeenAt, n)}上报`), 'SP',
          dirtyInfo, sendBtn),
        h('div', { class: 'sect-cap', style: 'display:flex;align-items:center;gap:8px;padding:12px 18px 8px;font-size:12px;font-weight:650;color:var(--muted)' },
          h('span', { class: 'plg', style: 'width:20px;height:20px;border-radius:7px;background:var(--panel-3);display:grid;place-items:center;color:var(--ink-2)' },
            icon('i-grid', 'ic')), '平台设置 · platform',
          h('span', { class: 'stamp', style: 'flex:1;text-align:right' }, `${platformRows.length} 项`)),
        platformRows.length ? platformRows : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '云端未保存平台默认值')),
        pluginSecs.length ? pluginSecs : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '云端未保存插件默认值')),
      ),
      h('p', { style: 'margin-top:10px;font-size:11.5px;color:var(--faint)' },
        '「锁定」项终端本地不可修改；「本地已改」项可由管理员恢复云端默认值；修改经终端下次联系生效。分组级默认值将在后续版本提供。'));
  }

  /* ── 日志标签页 ── */
  function buildLogTab() {
    const root = h('div', {});
    let source = 'app';
    let level = '';
    let q = '';
    let timer = null;
    let sourcesBuilt = false;

    const lockedPanel = () => h('div', { class: 'panel locked', style: 'margin-top:0' },
      h('span', { class: 'lk' }, icon('i-lock')),
      h('div', { class: 't' }, '日志仅在维护会话内开放'),
      h('div', { class: 'd' }, '终端日志不上传云端。进入维护会话后，可按来源查看「应用主日志」与已安装插件的日志，实时推送最近 500 行，可按级别过滤，敏感字段自动脱敏；会话结束即停止采集。'),
      h('div', { style: 'display:flex;gap:9px;margin-top:8px' },
        h('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            try {
              const r = await api.post(`/api/admin/terminals/${encodeURIComponent(id)}/session`, undefined, { calibrate: true });
              if (r?.session?.id) stateSession(r.session);
              toast('会话请求已发出，等待终端接入', 'ok');
              start();
            } catch (e) { toast(`发起会话失败：${e.message}`, 'err'); }
          },
        }, icon('i-bolt'), '进入维护会话')));

    const logLines = h('div', { class: 'log-lines', style: 'max-height:520px', 'aria-live': 'polite' });
    const logBox = h('div', { class: 'logbox' }, logLines);
    const liveWrap = h('div', { hidden: true },
      h('section', { class: 'panel', style: 'margin-top:0' }));

    function stateSession(sess) { t.sessionId = sess?.id || t.sessionId; if (sess?.endsAt) t.sessionEndsAt = sess.endsAt; renderCta(); }

    const segSources = h('div', { class: 'seg', style: 'margin-left:4px', role: 'tablist', dataset: { srcSeg: '' } });
    const segLevels = h('div', { class: 'seg', role: 'tablist' });
    const buildSources = () => {
      segSources.replaceChildren();
      const opts = [['app', '应用主日志']];
      for (const p of plugins) {
        if (p.id === 'fan.summer.webkiosk' && !t.kioskActivated) continue; // 大屏日志来源仅已激活终端
        opts.push([`plugin:${p.id}`, modName(p.id)]);
      }
      for (const [v, label] of opts) {
        segSources.append(h('button', {
          class: v === source ? 'on' : '', 'aria-selected': String(v === source),
          onclick: () => { source = v; buildSources(); fetchLogs(true); },
        }, label));
      }
    };
    for (const lv of ['', 'INFO', 'WARN', 'ERROR', 'DEBUG']) {
      segLevels.append(h('button', {
        class: level === lv ? 'on' : '',
        onclick: () => { level = lv; [...segLevels.children].forEach((b) => b.classList.toggle('on', b.textContent === (lv || '全部'))); fetchLogs(true); },
      }, lv || '全部'));
    }
    const sbox = searchBox('搜索日志内容', '', (v) => { q = v; fetchLogs(true); }, { min: '150px' });

    const lvCls = (l) => ({ INFO: 'i', WARN: 'w', ERROR: 'e', DEBUG: 'd' }[l] || 'i');
    const paintLogs = (items) => {
      logLines.replaceChildren(...(items.length ? items.map((l) => h('div', { class: 'll' },
        h('span', { class: 'lt' }, l.ts ? fmtClockSec(l.ts) : '--:--:--'),
        h('span', { class: `lv ${lvCls(l.level)}` }, String(l.level || 'INFO')),
        h('span', { class: 'lm' }, `${String(l.logger || '')} `, String(l.msg || ''))))
        : [h('div', { class: 'll' }, h('span', { class: 'lm', style: 'color:var(--faint)' }, '暂无匹配的日志行'))]));
    };

    async function fetchLogs(reset = false) {
      if (!t.sessionId) { paintLocked(); return; }
      try {
        const r = await api.get(`/api/admin/terminals/${encodeURIComponent(id)}/logs${qs({ source, level, q, limit: 500 })}`, { calibrate: true });
        if (reset) logLines.replaceChildren();
        paintLogs(r.items || []);
      } catch (e) {
        if (e.status === 409) { paintLocked(); return; }
        if (e.status !== 401) logLines.replaceChildren(h('div', { class: 'll' }, h('span', { class: 'lm', style: 'color:var(--red)' }, `拉取失败：${e.message}`)));
      }
    }
    function paintLocked() {
      root.replaceChildren(lockedPanel());
      stop();
    }
    function paintLive() {
      if (!sourcesBuilt) { buildSources(); sourcesBuilt = true; }
      const panel = liveWrap.querySelector('section');
      panel.replaceChildren(
        h('div', { class: 'panel-h', style: 'flex-wrap:wrap;row-gap:8px' },
          h('h2', {}, '终端日志'), segSources, segLevels, sbox,
          h('span', { class: 'redaction-badge' }, icon('i-eye-off'), '敏感字段已自动脱敏'),
          h('span', { class: 'stamp' }, '仅上传最近 ', h('b', { class: 'num', style: 'color:var(--ink-2)' }, '500'), ' 行')),
        h('div', { class: 'panel-b' }, logBox,
          h('div', { class: 'log-meta-row' },
            h('span', { class: 'stamp' }, `来源：${source === 'app' ? '应用主日志' : modName(source.replace('plugin:', ''))} · 每 2 秒轮询`),
            h('span', { class: 'stamp' }, '仅上传最近 500 行 · 敏感字段（账号 / 密码 / 证件号）在终端侧自动脱敏'))));
      liveWrap.hidden = false;
      root.replaceChildren(h('div', { class: 'note-strip gold', style: 'margin-bottom:12px' },
        icon('i-bolt'),
        h('span', {}, '维护会话进行中 · 终端每 10 秒轮询会话通道'),
        h('span', { style: 'flex:1' }),
        h('a', { class: 'btn btn-gold btn-sm', href: `/sessions/${encodeURIComponent(t.sessionId)}` }, '打开会话')), liveWrap);
    }

    function start() {
      if (!t.sessionId) {
        // 先探测一次：无会话 → 409 → 锁定态
        fetchLogs(true);
        return;
      }
      paintLive();
      fetchLogs(true);
      stop();
      timer = ctx.interval(() => {
        if (document.visibilityState !== 'visible') return;
        fetchLogs();
      }, 2000);
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    function reset() { paintLocked(); }

    root.replaceChildren(lockedPanel()); // 默认锁定态，start() 会按会话状态切换
    return { root, start, stop, reset, setSource(s) { source = s; if (sourcesBuilt) buildSources(); } };
  }

  /* ── 指令历史标签页 ── */
  function buildCmdTab() {
    const root = h('section', { class: 'panel', style: 'margin-top:0' });
    const tbodyCmd = h('tbody');
    const tbl = h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, h('th', {}, '指令'), h('th', {}, '作用域'), h('th', {}, '发起人'), h('th', {}, '状态'), h('th', {}, '结果'), h('th', {}, '时间'))),
      tbodyCmd);
    const paint = (items) => {
      tbodyCmd.replaceChildren(...(items.length ? items.map((c) => h('tr', {},
        h('td', { class: 'cell-main' }, h('b', {}, cmdLabel(c)),
          Object.keys(c.params || {}).length ? h('div', { class: 'cell-id mono' }, JSON.stringify(c.params)) : null),
        h('td', {}, cmdScope(c)),
        h('td', {}, String(c.issuedBy || '—')),
        h('td', {}, cmdStatePill(c)),
        h('td', {}, c.ack ? (c.ack.ok ? `已执行${c.ack.finishedAt ? ` · ${fmtClock(c.ack.finishedAt)}` : ''}` : `失败 · ${String(c.ack.error || '未知错误')}`) : (c.state === 'queued' ? `预计 ${t.nextExpectedAt ? fmtClock(t.nextExpectedAt) : ''} 随下次联系送达` : '—')),
        h('td', { class: 't-num mono' }, fmtAbs(c.ts, n))))
        : [h('tr', {}, h('td', { colspan: '6' }, h('div', { class: 'd', style: 'padding:20px;text-align:center;color:var(--faint)' }, '近 30 天没有指令记录')))]));
    };
    async function refresh() {
      try {
        const r = await api.get(`/api/admin/terminals/${encodeURIComponent(id)}/commands`, { calibrate: true });
        paint(r.items || []);
      } catch { /* ignore */ }
    }
    root.replaceChildren(panelH('指令历史', h('span', { class: 'sub' }, '含平台指令与模块指令'), 'SP',
      h('span', { class: 'stamp' }, '指令在终端下次联系时送达执行，结果随下一次上报回传')), tbl);
    return { root, refresh };
  }

  /* ── 重命名对话框 ── */
  function promptRename(term) {
    import('../components.js').then(async ({ openDrawer }) => {
      const nameInp = h('input', { class: 'inp', value: String(term.name || ''), 'aria-label': '终端名称' });
      const tagInp = h('input', { class: 'inp', value: (term.tags || []).join(', '), 'aria-label': '标签（逗号分隔）' });
      const grpInp = h('input', { class: 'inp', value: String(term.group || ''), 'aria-label': '分组' });
      const d = openDrawer({
        title: '编辑名称与标签',
        sub: 'PATCH /api/admin/terminals/{id} · 立即生效并计入审计',
        body: [
          h('div', { class: 'field' }, h('label', {}, '终端名称'), nameInp),
          h('div', { class: 'field' }, h('label', {}, '标签（逗号分隔）'), tagInp),
          h('div', { class: 'field' }, h('label', {}, '分组'), grpInp),
        ],
        footer: [
          h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
          h('button', {
            class: 'btn btn-primary', onclick: async () => {
              try {
                const body = { name: nameInp.value.trim(), tags: tagInp.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) };
                const g = grpInp.value.trim();
                if (g) body.group = g;
                await api.patch(`/api/admin/terminals/${encodeURIComponent(id)}`, body, { calibrate: true });
                d.close(); toast('已保存', 'ok'); ctx.rerender();
              } catch (e) { toast(`保存失败：${e.message}`, 'err'); }
            },
          }, '保存'),
        ],
      });
    });
  }

  /* ── 清理 ── */
  ctx.onCleanup(() => { /* ctx.interval 注册的定时器已由路由统一清理 */ });

  return;
}

/* ── 小工具 ── */
function appStatePill(t) {
  switch (t.appState) {
    case 'running': return pill('ok', '运行中');
    case 'stopped': return pill('neutral', '未启动');
    case 'degraded': return pill('err', '异常', 'i-warn');
    case 'upgrading': return pill('warn', '升级中', 'i-refresh');
    default: return pill('neutral', String(t.appState || '未知'));
  }
}
function statusPill(t) {
  if (t.overdue) return pill('err', '失联', 'i-warn');
  if (t.appState === 'degraded' || t.appState === 'stopped') return pill('warn', '待处理');
  return pill('ok', '正常');
}
function pluginPill(p) {
  if (!p.enabled || p.state === 'disabled') return pill('neutral', '已停用');
  if (p.state === 'error') return pill('err', '异常', 'i-warn');
  return pill('ok', '正常');
}
function kvRow(k, v) { return h('div', { class: 'kv' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v)); }
function osShort(os) {
  const s = String(os || '');
  if (/win/i.test(s)) return 'Windows';
  if (/uos/i.test(s)) return 'UOS';
  if (/mac/i.test(s)) return 'macOS';
  if (/linux|debian|ubuntu|kylin/i.test(s)) return 'Linux';
  return s.split(/\s+/)[0] || '—';
}
function moduleSubOf(plugins, t, kiosk) {
  if (!plugins.length) return '未上报插件';
  const okN = plugins.filter((p) => p.state === 'ok' && p.enabled).length;
  const errN = plugins.filter((p) => p.state === 'error').length;
  const parts = [`${plugins.length} 个已安装`];
  if (errN) parts.push(`${errN} 异常`);
  else parts.push(`${okN} 正常`);
  if (t.kioskActivated && kiosk) parts.push('1 已激活大屏');
  return parts.join(' · ');
}

/* 设置值编辑器：按已知键型选择控件；未知键退化为文本输入。
   密码类键只写占位、永不回显服务器值。 */
export function editorFor(pluginId, key, value, onChange) {
  const boolKeys = ['autoStart', 'autostart', 'autoUpdate', 'autoRestart', 'showExitButton'];
  const numKeys = ['checkIntervalSeconds', 'memLimit', 'domLimit', 'refreshMin', 'smtpPort', 'threads', 'cacheMb'];
  const selectKeys = {
    logLevel: ['INFO', 'DEBUG', 'WARN', 'ERROR'],
    lang: ['简体中文', 'English'],
    theme: ['跟随系统', '浅色', '深色'],
    channel: ['稳定版', '快照版'],
    view: ['预览', '源码'],
    format: ['xlsx', 'csv'],
    runtime: ['3.11', '3.10'],
    tls: ['开', '关'],
    allowZoom: ['关（固定 100%）', '开（范围 80–120%）'],
  };
  const pwdKeys = ['loginPwd', 'password', 'pwd'];

  if (key === 'steps' || key === 'stepsList') {
    const list = Array.isArray(value) ? value.map(String) : [];
    const wrap = h('div', { class: 'step-editor' });
    const paint = () => {
      wrap.replaceChildren(...list.map((s, i) => h('div', { class: 'step-item' },
        h('span', { class: 'ix' }, String(i + 1)),
        h('input', { class: 'inp', value: s, 'aria-label': `步骤 ${i + 1}`,
          onchange: (e) => { list[i] = e.target.value; onChange([...list]); } }),
        h('button', { class: 'rm', title: '删除步骤', 'aria-label': `删除步骤 ${i + 1}`,
          onclick: () => { list.splice(i, 1); onChange([...list]); paint(); } }, icon('i-x', 'ic')))),
        h('button', { class: 'btn btn-ghost btn-sm add-step', onclick: () => { list.push(''); onChange([...list]); paint(); } },
          icon('i-plus', 'ic ic-s'), '添加步骤'));
    };
    paint();
    return wrap;
  }

  if (pwdKeys.includes(key)) {
    const wrap = h('div', {});
    const inp = h('input', { class: 'inp', type: 'password', placeholder: value ? '已设置 · 输入新密码覆盖' : '输入密码', style: 'max-width:220px;letter-spacing:.14em', 'aria-label': settingsLabel(key) });
    inp.addEventListener('change', () => { onChange(inp.value); });
    wrap.append(inp);
    if (value) wrap.append(h('div', { class: 'pwd-set' }, '密码已加密存储，不在此显示；留空保持不变。'));
    return wrap;
  }

  if (boolKeys.includes(key) || typeof value === 'boolean') {
    const on = value === true || value === '开' || value === 'true';
    const sw = h('span', { class: `sw${on ? ' on' : ''}`, role: 'switch', 'aria-checked': String(on), tabindex: '0' }, h('i', {}));
    const flip = () => {
      const nv = !on;
      sw.classList.toggle('on', nv);
      sw.setAttribute('aria-checked', String(nv));
      onChange(nv);
    };
    sw.addEventListener('click', flip);
    sw.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
    return h('div', { style: 'display:flex;align-items:center;gap:9px' }, sw, h('span', { style: 'font-size:12.5px;color:var(--ink-2)' }, on ? '开启' : '关闭'));
  }

  if (selectKeys[key]) {
    const sel = h('select', { class: 'inp', 'aria-label': settingsLabel(key) },
      selectKeys[key].map((o) => h('option', { value: o, selected: String(value) === o ? true : null }, o)));
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }

  if (numKeys.includes(key) || typeof value === 'number') {
    const inp = h('input', { class: 'inp', type: 'number', value: String(value ?? ''), style: 'max-width:130px', 'aria-label': settingsLabel(key) });
    inp.addEventListener('change', () => onChange(inp.value === '' ? '' : Number(inp.value)));
    return inp;
  }

  const inp = h('input', { class: 'inp', value: String(value ?? ''), 'aria-label': settingsLabel(key) });
  inp.addEventListener('change', () => onChange(inp.value));
  return inp;
}
const CMD_NAMES = {
  'app.restart': '重启应用',
  'app.collectDiagnostics': '收集诊断信息',
  'logging.setLevel': '调整日志级别',
  'settings.apply': '下发设置',
  'plugin.setEnabled': (c) => `${c.params?.enabled ? '启用' : '停用'}插件`,
  'plugin.install': '安装插件',
  'kiosk.open': '启动大屏',
  'kiosk.close': '停止大屏',
  'kiosk.reload': '刷新大屏',
  'kiosk.navigate': '跳转网址',
  'kiosk.setZoom': '设置缩放',
  'kiosk.retryEnter': '重试进入步骤',
  // §5.4: update.apply is always an APP update (params carry packageId/platform/arch; the legacy params.target no longer exists).
  'update.apply': (c) => `更新应用${c.params?.version ? ` ${c.params.version}` : ''}`,
};
export function cmdLabel(c) {
  const f = CMD_NAMES[c.type];
  if (typeof f === 'function') return f(c);
  if (f) return f;
  if (c.type === 'logging.setLevel') return `调整日志级别 ${c.params?.level || ''}`;
  return c.type;
}
function cmdScope(c) {
  const ty = c.type || '';
  if (ty.startsWith('kiosk.')) return h('span', { class: 'pill warn', style: 'height:20px;font-size:11px' }, '网页大屏');
  if (ty.startsWith('plugin.') || ty === 'settings.apply' && c.params?.scope !== 'platform') return h('span', { class: 'pill neutral', style: 'height:20px;font-size:11px' }, '模块');
  return h('span', { class: 'pill neutral', style: 'height:20px;font-size:11px' }, '平台');
}
export function cmdStatePill(c) {
  switch (c.state) {
    case 'queued': return pill('pending', '待送达');
    case 'delivered': return pill('pending', '已送达');
    case 'executed': return pill('ok', '已执行');
    case 'failed': return pill('err', '失败', 'i-warn');
    case 'expired': return pill('neutral', '已过期');
    default: return pill('neutral', String(c.state || '—'));
  }
}
function reloadReason(r) {
  return { session: '维护会话', manual: '手动重拉', schedule: '定时刷新', memory: '内存超限自动重拉', dom: 'DOM 超限自动重拉' }[r] || String(r);
}
export function settingsLabel(key) {
  const map = {
    lang: '语言', theme: '主题', logLevel: '日志级别', checkIntervalSeconds: '检查间隔（秒）',
    channel: '更新通道', autoUpdate: '自动更新', autoStart: '开机自启', autostart: '开机自启',
    url: '大屏地址', memLimit: '内存阈值 (MB)', domLimit: 'DOM 节点阈值', refreshMin: '定时刷新（分钟）',
    autoRestart: '自动重拉', loginUser: '自动登录用户名', loginPwd: '自动登录密码', steps: '自动进入大屏步骤',
    allowZoom: '允许缩放', showExitButton: '显示退出按钮',
    view: '默认视图', math: '数学公式渲染', threads: '拆分线程数', format: '输出格式',
    runtime: '运行时版本', cacheMb: '包缓存上限 (MB)', smtpHost: 'SMTP 服务器', smtpPort: 'SMTP 端口',
    from: '发件人地址', tls: 'TLS 加密',
  };
  return map[key] || key;
}
