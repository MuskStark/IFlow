// 更新与分发 — GET/POST /api/admin/packages；POST /api/admin/rollouts；GET /api/admin/rollouts(/:id)
// 抽屉五步：包 → 目标 → 维护窗口 → 分批 → 确认。
import { h, icon, pill, modchip, modName, fmtAbs, fmtDateTime, fmtBytes, fmtNum, now, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, emptyBlock, panelH, noteStrip, toast, seg, openDrawer, confirmDialog } from '../components.js';

export const title = '更新与分发';

export async function render(el, ctx) {
  document.title = '更新与分发 · iFlow 智流平台 云控中心';
  ctx.setTitle('更新与分发', '插件包与程序包统一签名发布');
  el.replaceChildren(loadingBlock('正在加载包库与分发任务…'));

  const qp = new URLSearchParams(location.search);
  let pkgs, rollouts, groups, terms;
  try {
    [pkgs, rollouts] = await Promise.all([
      api.get('/api/admin/packages', { calibrate: true }),
      api.get('/api/admin/rollouts', { calibrate: true }),
    ]);
    if (qp.get('new')) {
      [groups, terms] = await Promise.all([
        api.get('/api/admin/groups').catch(() => ({ items: [] })),
        api.get('/api/admin/terminals?page=1&pageSize=200').catch(() => ({ items: [] })),
      ]);
    }
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  const n = now();

  /* ── 包库表格 ── */
  const pkgRows = (pkgs.items || []).map((p) => h('tr', {},
    h('td', {}, pill('neutral', p.kind === 'app' ? '程序包' : '插件包')),
    h('td', { class: 'cell-main' },
      h('b', {}, String(p.name)),
      h('div', { class: 'cell-id mono' }, String(p.pluginId || p.id)),
      p.kind === 'plugin' ? h('div', { style: 'margin-top:4px' }, modchip({ id: p.pluginId || p.id })) : null),
    h('td', { class: 't-num mono' }, String(p.version), h('div', { class: 'cell-id' }, fmtBytes(p.size))),
    h('td', {},
      p.signature
        ? h('span', {}, pill('ok', '已签名', 'i-check'), h('span', { class: 'cell-id mono' }, ` · ${p.keyId || '—'}`), h('div', { class: 'cell-id' }, `${p.uploadedBy || '—'}${p.uploadedAt ? ` · ${fmtAbs(p.uploadedAt, n)}` : ''}`))
        : pill('err', '未签名')),
    h('td', {}, p.state === 'published' ? pill('ok', '已发布') : pill('warn', String(p.state || '草稿'))),
    h('td', { style: 'text-align:right' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: () => openRolloutDrawer(p) }, '分发'))));

  const pkgTable = h('section', { class: 'panel tbl-wrap', style: 'margin-top:0' },
    h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {},
        h('th', {}, '类型'), h('th', {}, '名称'), h('th', {}, '版本 · 大小'), h('th', {}, '签名状态'), h('th', {}, '发布状态'), h('th', {}, ''))),
      h('tbody', {}, pkgRows.length ? pkgRows : h('tr', {}, h('td', { colspan: '6' }, h('div', { class: 'd', style: 'padding:24px;text-align:center;color:var(--faint)' }, '包库为空 · 用右上角「上传包」添加'))))),
    h('div', { class: 'tbl-foot' },
      h('span', {}, '共 ', h('b', { class: 'num', style: 'color:var(--ink)' }, fmtNum((pkgs.items || []).length)), ' 个包 · 未签名或密钥不符的包将被终端拒绝安装')));

  /* ── 上传表单（抽屉） ── */
  function openUpload() {
    const fileInp = h('input', { type: 'file', class: 'sr-only', 'aria-label': '选择包文件' });
    const drop = h('div', { class: 'drop-zone', role: 'button', tabindex: '0', 'aria-label': '选择包文件' }, '点击选择 .fyp 插件包或应用安装包');
    let file = null;
    const paintFile = () => {
      drop.classList.toggle('filled', !!file);
      drop.textContent = file ? `${file.name} · ${fmtBytes(file.size)}` : '点击选择 .fyp 插件包或应用安装包';
    };
    drop.addEventListener('click', () => fileInp.click());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInp.click(); } });
    fileInp.addEventListener('change', () => { file = fileInp.files[0] || null; paintFile(); });
    const kindSel = h('select', { class: 'inp', 'aria-label': '包类型' },
      h('option', { value: 'plugin' }, '插件包'),
      h('option', { value: 'app' }, '程序包'));
    const sigInp = h('input', { class: 'inp mono', placeholder: 'Ed25519 签名（base64 / hex）', 'aria-label': '发布签名' });
    const keyInp = h('input', { class: 'inp mono', placeholder: '签名密钥 ID，如 FY-PUB-7C', 'aria-label': '密钥 ID' });
    const nameInp = h('input', { class: 'inp', placeholder: '如：邮件中心 / 智流平台应用（便携版）', 'aria-label': '包名称' });
    const verInp = h('input', { class: 'inp', placeholder: '如 3.1.3', 'aria-label': '版本' });
    const plugIdInp = h('input', { class: 'inp mono', placeholder: '插件 ID，如 fan.summer.email', 'aria-label': '插件 ID（插件包必填）' });
    const d = openDrawer({
      title: '上传包',
      sub: 'POST /api/admin/packages · multipart: file, kind, signature, keyId',
      body: h('div', {},
        h('div', { class: 'field wide' }, h('label', {}, '包文件'), fileInp, drop),
        h('div', { class: 'upload-grid' },
          h('div', { class: 'field' }, h('label', {}, '类型'), kindSel),
          h('div', { class: 'field' }, h('label', {}, '名称'), nameInp),
          h('div', { class: 'field' }, h('label', {}, '版本'), verInp),
          h('div', { class: 'field' }, h('label', {}, '插件 ID（插件包）'), plugIdInp),
          h('div', { class: 'field' }, h('label', {}, '签名'), sigInp),
          h('div', { class: 'field' }, h('label', {}, '密钥 ID'), keyInp)),
        noteStrip('终端只安装签名校验通过的包；签名与密钥 ID 由发布流程生成。')),
      footer: [
        h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
        h('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            if (!file) { toast('请选择包文件', 'err'); return; }
            const fd = new FormData();
            fd.append('file', file);
            fd.append('kind', kindSel.value);
            fd.append('signature', sigInp.value.trim());
            fd.append('keyId', keyInp.value.trim());
            if (nameInp.value.trim()) fd.append('name', nameInp.value.trim());
            if (verInp.value.trim()) fd.append('version', verInp.value.trim());
            if (plugIdInp.value.trim()) fd.append('pluginId', plugIdInp.value.trim());
            try {
              const r = await api.postForm('/api/admin/packages', fd, { calibrate: true });
              d.close();
              toast(`包已上传：${r?.package?.name || file.name} ${r?.package?.version || ''}`, 'ok');
              ctx.rerender();
            } catch (e) { toast(`上传失败：${e.message}`, 'err'); }
          },
        }, icon('i-upload', 'ic'), '上传'),
      ],
    });
  }

  /* ── 新建分发任务（五步抽屉） ── */
  async function openRolloutDrawer(pkg) {
    // 允许从终端列表带 targets 进来
    const pre = new URLSearchParams(location.search);
    const preDevices = (pre.get('deviceIds') || '').split(',').filter(Boolean);
    const prePackageId = pre.get('packageId');

    let pkgList = pkgs.items || [];
    if (prePackageId && !pkgList.find((p) => p.id === prePackageId)) {
      try { const r = await api.get('/api/admin/packages'); pkgList = r.items || pkgList; } catch { /* ignore */ }
    }
    let chosen = pkgList.find((p) => p.id === (prePackageId || pkg?.id)) || pkgList[0] || null;
    if (!chosen) { toast('包库为空，请先上传包', 'err'); return; }

    let mode = 'devices'; // devices | groups | versions
    const selDevices = new Set(preDevices);
    const selGroups = new Set();
    const selVersions = new Set();

    // 步骤状态
    let step = 1;
    let windowStart = null, windowEnd = null, useWindow = false;
    let batchCount = 2, observeSeconds = 86400, batchMode = 'canary';

    const body = h('div', {});
    const stepper = h('div', { class: 'stepper', style: 'margin-top:9px' });
    const footPrev = h('button', { class: 'btn btn-ghost' }, icon('i-arrow-l'), '上一步');
    const footNext = h('button', { class: 'btn btn-primary' }, '下一步', icon('i-arrow-r'));
    const d = openDrawer({
      title: '新建分发任务',
      sub: 'POST /api/admin/rollouts',
      body, footer: [footPrev, footNext],
      onClose: () => { if (location.search) history.replaceState({}, '', '/updates'); },
    });

    const STEPS = ['选择包', '目标', '维护窗口', '分批', '确认'];
    const paintStepper = () => {
      stepper.replaceChildren(...STEPS.map((s, i) => {
        const idx = i + 1;
        const cls = idx < step ? 'done' : idx === step ? 'cur' : '';
        const el = h('span', { class: `st ${cls}` }, h('i', {}, String(idx)), s);
        if (i < STEPS.length - 1) { el.after(h('span', { class: 'sep' })); }
        return el;
      }));
      // sep 插入
      const kids = [...stepper.children];
      stepper.replaceChildren();
      kids.forEach((k, i) => { stepper.append(k); if (i < kids.length - 1) stepper.append(h('span', { class: 'sep' })); });
    };

    function paint() {
      paintStepper();
      footPrev.style.visibility = step > 1 ? 'visible' : 'hidden';
      footNext.textContent = '';
      footNext.append(step < 5 ? '下一步' : '创建任务');
      if (step < 5) footNext.append(icon('i-arrow-r'));
      body.replaceChildren(stepper);
      if (step === 1) {
        body.append(h('h3', {}, '选择包'));
        for (const p of pkgList) {
          const c = h('label', { class: `radio-card${chosen?.id === p.id ? ' on' : ''}`, style: 'display:flex;gap:10px;margin-bottom:8px' },
            h('input', { type: 'radio', name: 'pkg', checked: chosen?.id === p.id ? true : null, style: 'margin-top:3px' }),
            h('span', {},
              h('div', { class: 't' }, `${p.name} ${p.version}`),
              h('div', { class: 'd' }, `${p.kind === 'app' ? '程序包' : '插件包'} · ${fmtBytes(p.size)} · ${p.signature ? '已签名 ' + (p.keyId || '') : '未签名（终端将拒装）'}`)));
          c.querySelector('input').addEventListener('change', () => { chosen = p; paint(); });
          body.append(c);
        }
      } else if (step === 2) {
        body.append(h('h3', {}, '目标终端'));
        const segEl = seg([
          { value: 'devices', label: '按终端' },
          { value: 'groups', label: '按分组' },
          { value: 'versions', label: '按版本' },
        ], mode, (v) => { mode = v; paint(); });
        body.append(h('div', { style: 'margin-bottom:10px' }, segEl));
        if (mode === 'devices') {
          const list = h('div', { class: 'check-list' });
          for (const t of terms.items || []) {
            const lb = h('label', {},
              h('input', { type: 'checkbox', checked: selDevices.has(t.deviceId) ? true : null }),
              h('span', {}, String(t.name || t.deviceId)), h('span', { class: 'mono' }, String(t.deviceId)),
              h('span', { style: 'margin-left:auto;color:var(--faint)' }, String(t.group || '')));
            lb.querySelector('input').addEventListener('change', (e) => {
              if (e.target.checked) selDevices.add(t.deviceId); else selDevices.delete(t.deviceId);
            });
            list.append(lb);
          }
          body.append(list, h('div', { class: 'stamp', style: 'margin-top:8px' }, `已选 ${selDevices.size} 台`));
        } else if (mode === 'groups') {
          const list = h('div', { class: 'check-list' });
          for (const g of groups.items || []) {
            const lb = h('label', {},
              h('input', { type: 'checkbox', checked: selGroups.has(g.name) ? true : null }),
              h('span', {}, String(g.name)), h('span', { style: 'margin-left:auto;color:var(--faint)' }, `${fmtNum(g.total ?? 0)} 台`));
            lb.querySelector('input').addEventListener('change', (e) => {
              if (e.target.checked) selGroups.add(g.name); else selGroups.delete(g.name);
            });
            list.append(lb);
          }
          body.append(list);
        } else {
          const versions = [...new Set((terms.items || []).map((t) => t.appVersion).filter(Boolean))];
          const list = h('div', { class: 'check-list' });
          for (const v of versions) {
            const lb = h('label', {},
              h('input', { type: 'checkbox', checked: selVersions.has(v) ? true : null }),
              h('span', {}, `版本 ${v}`));
            lb.querySelector('input').addEventListener('change', (e) => {
              if (e.target.checked) selVersions.add(v); else selVersions.delete(v);
            });
            list.append(lb);
          }
          body.append(list, noteStrip('按版本选择会把该版本的全部终端纳入目标（以服务器实际清单为准）。'));
        }
      } else if (step === 3) {
        body.append(h('h3', {}, '维护窗口'));
        const useChk = h('input', { type: 'checkbox', checked: useWindow ? true : null });
        useChk.addEventListener('change', () => { useWindow = useChk.checked; paint(); });
        body.append(h('label', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--ink-2)' }, useChk, '限定维护窗口（不勾选则创建后即进入调度）'));
        if (useWindow) {
          const sInp = h('input', { class: 'inp', type: 'datetime-local', value: windowStart || '', 'aria-label': '窗口开始' });
          const eInp = h('input', { class: 'inp', type: 'datetime-local', value: windowEnd || '', 'aria-label': '窗口结束' });
          sInp.addEventListener('change', () => { windowStart = sInp.value || null; });
          eInp.addEventListener('change', () => { windowEnd = eInp.value || null; });
          body.append(h('div', { class: 'upload-grid', style: 'margin-top:10px' },
            h('div', { class: 'field' }, h('label', {}, '开始'), sInp),
            h('div', { class: 'field' }, h('label', {}, '结束'), eInp)));
        }
      } else if (step === 4) {
        body.append(h('h3', {}, '分批方式'));
        const modes = [
          ['canary', '先 2 台，观察 24 小时后放行其余', '金丝雀发布：首批失败则任务暂停'],
          ['all', '一次性全部', '窗口内同时下发所有目标'],
          ['custom', '自定义批次', '指定每批台数与观察时长'],
        ];
        for (const [v, t, ds] of modes) {
          const c = h('label', { class: `radio-card${batchMode === v ? ' on' : ''}`, style: 'display:flex;gap:10px;margin-bottom:8px' },
            h('input', { type: 'radio', name: 'batch', checked: batchMode === v ? true : null, style: 'margin-top:3px' }),
            h('span', {}, h('div', { class: 't' }, t), h('div', { class: 'd' }, ds)));
          c.querySelector('input').addEventListener('change', () => { batchMode = v; paint(); });
          body.append(c);
        }
        if (batchMode === 'custom') {
          const cInp = h('input', { class: 'inp', type: 'number', value: String(batchCount), min: '1', style: 'max-width:120px', 'aria-label': '每批台数' });
          const oInp = h('input', { class: 'inp', type: 'number', value: String(observeSeconds), min: '0', style: 'max-width:120px', 'aria-label': '观察秒数' });
          cInp.addEventListener('change', () => { batchCount = Math.max(1, Number(cInp.value) || 1); });
          oInp.addEventListener('change', () => { observeSeconds = Math.max(0, Number(oInp.value) || 0); });
          body.append(h('div', { class: 'upload-grid', style: 'margin-top:8px' },
            h('div', { class: 'field' }, h('label', {}, '每批台数'), cInp),
            h('div', { class: 'field' }, h('label', {}, '批间观察（秒）'), oInp)));
        }
      } else {
        body.append(h('h3', {}, '确认'),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '包'), h('span', { class: 'v' }, h('b', {}, `${chosen.name} ${chosen.version}`), h('span', { class: 'mono cell-id' }, ` ${chosen.signature ? '已签名 · ' + (chosen.keyId || '') : '未签名'}`))),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '目标'),
            h('span', { class: 'v' }, mode === 'devices' ? `按终端 · ${selDevices.size} 台` : mode === 'groups' ? `按分组 · ${[...selGroups].join('、') || '未选'}` : `按版本 · ${[...selVersions].join('、') || '未选'}`)),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '维护窗口'),
            h('span', { class: 'v num' }, useWindow && windowStart ? `${windowStart} → ${windowEnd || '—'}` : '不限定（创建后进入调度）')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '分批'),
            h('span', { class: 'v' }, batchMode === 'canary' ? '先 2 台 · 观察 24 小时' : batchMode === 'all' ? '一次性全部' : `每批 ${batchCount} 台 · 观察 ${Math.round(observeSeconds / 3600)} 小时`)),
          chosen.kind === 'app'
            ? noteStrip('应用包对系统级安装的终端会转为「需人工处理」；插件包不受限制。', '', 'i-warn')
            : noteStrip('插件分发对系统级安装同样有效。'));
      }
    }

    footPrev.addEventListener('click', () => { if (step > 1) { step--; paint(); } });
    footNext.addEventListener('click', async () => {
      if (step < 5) {
        if (step === 2 && mode === 'devices' && !selDevices.size) { toast('请至少选择 1 台目标终端', 'err'); return; }
        if (step === 2 && mode === 'groups' && !selGroups.size) { toast('请至少选择 1 个分组', 'err'); return; }
        if (step === 2 && mode === 'versions' && !selVersions.size) { toast('请至少选择 1 个版本', 'err'); return; }
        step++; paint(); return;
      }
      const targets = {};
      if (mode === 'devices') targets.deviceIds = [...selDevices];
      if (mode === 'groups') targets.groups = [...selGroups];
      if (mode === 'versions') targets.versions = [...selVersions];
      const batches = batchMode === 'all' ? [{ count: 10000, observeSeconds: 0 }]
        : batchMode === 'canary' ? [{ count: 2, observeSeconds: 86400 }, { count: 10000, observeSeconds: 86400 }]
          : [{ count: batchCount, observeSeconds }];
      const payload = { packageId: chosen.id, targets, batches };
      if (useWindow && windowStart) {
        payload.window = { startAt: new Date(windowStart).getTime(), endAt: windowEnd ? new Date(windowEnd).getTime() : null };
      }
      try {
        const r = await api.post('/api/admin/rollouts', payload, { calibrate: true });
        d.close();
        toast(`分发任务已创建：${r?.rollout?.id || ''}`, 'ok');
        history.replaceState({}, '', '/updates');
        ctx.rerender();
      } catch (e) { toast(`创建失败：${e.message}`, 'err'); }
    });

    paint();
  }

  /* ── 分发任务面板 ── */
  function rolloutPanel(r) {
    const perStates = {};
    const allTerms = [];
    for (const b of r.batches || []) for (const x of b.terminals || []) { allTerms.push(x); perStates[x.state] = (perStates[x.state] || 0) + 1; }
    const doneN = (perStates.installed || 0);
    const pct = allTerms.length ? Math.round(doneN / allTerms.length * 100) : 0;

    const statePill = r.state === 'running' ? pill('warn', '进行中')
      : r.state === 'done' || r.state === 'completed' ? pill('ok', '任务完成')
        : r.state === 'failed' ? pill('err', '有失败')
          : r.state === 'cancelled' ? pill('neutral', '已取消')
            : r.state === 'expired' ? pill('neutral', '已过期')
              : pill('pending', String(r.state || '排队中'));

    const batchEls = (r.batches || []).map((b, i) => h('div', { class: 'batch' },
      h('div', { class: 'b-h' }, h('b', {}, `第 ${i + 1} 批 · ${fmtNum(b.count >= 10000 ? '其余全部' : b.count)} 台`),
        h('span', { class: 'd' }, b.observeSeconds ? `观察 ${Math.round(b.observeSeconds / 3600)} 小时` : '无观察期'),
        h('span', { class: 'sp', style: 'flex:1' }),
        (b.terminals || []).some((x) => x.state === 'installed') ? pill('ok', `${(b.terminals || []).filter((x) => x.state === 'installed').length} 已安装`) : null,
        b.state === 'pending' ? pill('pending', '待排队')
          : b.state === 'running' ? pill('warn', '进行中')
            : b.state === 'delivered' ? pill('warn', '已下发') : null),
      h('div', { class: 'names' }, (b.terminals || []).map((x) => termChip(x)))));

    return h('section', { class: `panel${r.state === 'running' ? ' session' : ''}` },
      panelH(h('span', {}, `分发任务 · ${r.packageName || r.packageId || ''} ${r.packageVersion || ''}`), 'SP', statePill,
        h('span', { class: 'sub' }, `目标 ${fmtNum(allTerms.length)} 台 · 已完成 ${pct}%`)),
      h('div', { class: 'panel-b', style: 'padding-top:2px' },
        h('div', { class: 'rollout-head-row' },
          h('div', { class: 'meter', style: 'flex:1;height:7px' }, h('i', { style: `width:${pct}%` })),
          h('span', { class: 'num', style: 'font-size:12.5px;color:var(--muted)' },
            '已安装 ', h('b', { style: 'color:var(--ink)' }, fmtNum(doneN)), ` / ${fmtNum(allTerms.length)} 台`)),
        batchEls));
  }

  const ROLL_CHIP = {
    installed: ['ok', 'i-check', (x) => `${x.name || x.deviceId} · 已安装`],
    downloading: ['go', 'i-download', (x) => `${x.name || x.deviceId} · 下载中 ${x.progress != null ? Math.round(x.progress * 100) + '%' : ''}`],
    pending: ['', '', (x) => `${x.name || x.deviceId} · 待送达`],
    failed: ['err', 'i-x', (x) => `${x.name || x.deviceId} · 失败${x.detail ? ' · ' + x.detail : ''}`],
    manual: ['man', 'i-warn', (x) => `${x.name || x.deviceId} · 需人工处理${x.detail ? ' · ' + x.detail : ''}`],
    expired: ['err', 'i-clock', (x) => `${x.name || x.deviceId} · 已过期`],
  };
  function termChip(x) {
    const [cls, ic, text] = ROLL_CHIP[x.state] || ROLL_CHIP.pending;
    const chip = h('span', { class: `roll-chip ${cls}` });
    if (ic) chip.append(icon(ic, 'ic ic-s'));
    chip.append(text(x));
    return chip;
  }

  /* ── 组装 ── */
  const toolbar = h('div', { class: 'toolbar' },
    h('span', { class: 'stamp' }, icon('i-key', 'ic ic-s'), '包均需签名后发布'),
    h('span', { class: 'sp' }),
    h('button', { class: 'btn btn-ghost', onclick: openUpload }, icon('i-upload'), '上传包'),
    h('button', { class: 'btn btn-primary', onclick: () => openRolloutDrawer(null) }, icon('i-plus'), '新建分发任务'));

  const rolloutList = rollouts.items || rollouts.rollouts || [];
  const panels = rolloutList.slice(0, 6).map((r) => rolloutPanel(r));

  el.replaceChildren(h('div', { class: 'upd-layout' },
    h('div', { class: 'col' }, toolbar, pkgTable, ...panels),
    h('div', { class: 'col' },
      h('section', { class: 'panel', style: 'margin-top:0' },
        panelH('分发策略'),
        h('div', { class: 'panel-b', style: 'padding-top:2px' },
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '默认分批'), h('span', { class: 'v' }, '先 2 台 · 观察 24 小时')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '应用 · 系统级'), h('span', { class: 'v', style: 'color:var(--gold-deep)' }, '不远程更新 · 需人工处理')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '插件 · 系统级'), h('span', { class: 'v' }, '可远程更新，不受限制')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '签名校验'), h('span', { class: 'v' }, '失败即拒装并上报')))),
      noteStrip('终端在各自预计联系时间取回分发任务；维护会话内的更新可即时执行。'))));

  // 从终端列表带入 ?new=1 时自动打开抽屉
  if (qp.get('new') === '1') {
    const target = pkgs.items?.find((p) => p.id === qp.get('packageId')) || null;
    history.replaceState({}, '', '/updates');
    openRolloutDrawer(target);
  }

  /* 运行中的任务每 10 秒刷新 */
  if (rolloutList.some((r) => r.state === 'running')) {
    ctx.interval(async () => {
      try {
        const rs = await api.get('/api/admin/rollouts', { calibrate: true });
        const list = rs.items || rs.rollouts || [];
        const newPanels = list.slice(0, 6).map((r) => rolloutPanel(r));
        // 只替换面板区，保留工具条与包表
        const col = el.querySelector('.upd-layout .col');
        if (!col) return;
        const keep = 2; // toolbar + pkgTable
        [...col.children].slice(keep).forEach((c) => c.remove());
        for (const p of newPanels) col.append(p);
      } catch { /* ignore */ }
    }, 10000);
  }
}
