// 更新与分发 — GET/POST /api/admin/packages；GET /api/admin/publishers；
// POST /api/admin/rollouts(/preview)；GET /api/admin/rollouts(/:id)
// 抽屉五步：包 → 目标 → 维护窗口 → 分批 → 确认。
import { h, icon, pill, modchip, modName, fmtAbs, fmtDateTime, fmtBytes, fmtNum, now, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, emptyBlock, panelH, noteStrip, toast, seg, openDrawer, confirmDialog } from '../components.js';

export const title = '更新与分发';

/* 上传被拒的签名/命名空间/包体错误 + 空信任列表 → 操作者中文文案（契约 §5.1/§5.2） */
const UPLOAD_ERR_CN = {
  'no-publishers-configured': '尚未配置发布者公钥，无法上传任何包：请把 PEM 公钥放入服务器数据目录的 publishers/ 文件夹并重启服务。',
  'signature-required': '需要发布签名：请填写 base64 签名并选择签名密钥。',
  'unknown-publisher': '密钥 ID 不在服务器信任列表中：请先把公钥放入服务器 publishers/ 目录并重启服务。',
  'signature-invalid': '签名校验失败：签名与包内容或所选密钥不匹配。',
  'namespace-mismatch': '命名空间不符：该密钥无权签署此包（插件 ID 需以密钥命名空间开头；程序包需含 app 权限）。',
  'invalid-package': '包格式不符合要求：插件包需为含 manifest.json 的 .fyp；程序包文件名需为 iFlow-<版本>-win-<架构>-portable.zip 或 iFlow-UOS-<版本>-linux-<架构>-portable.zip。',
};

/* §5.6 终端状态 chip 的中文文案；detail 携带的机器码翻译 */
const SKIP_REASON_CN = {
  'system-install': '系统级安装',
  'platform-mismatch': '系统平台不符',
  'arch-mismatch': 'CPU 架构不符',
  'not-newer': '版本不比终端新',
  'plugin-missing': '未安装该插件',
  'no-checkin': '终端从未上报版本',
};
const ACK_ERR_CN = {
  'failed': '失败',
  'manual-required': '需人工处理',
  'unsupported-by-shell': '终端环境不支持',
  'not-newer': '版本不比终端新',
  'download-failed': '下载失败',
  'signature-invalid': '签名校验失败',
  'sha256-mismatch': '包校验值不符',
  'shell-busy': '终端已有更新进行中',
  'not-eligible': '终端不符合条件',
  'no-trusted-publisher': '终端无受信任的发布者密钥',
  'invalid-params': '命令参数无效',
  'interrupted': '终端执行被中断',
  'cancelled': '任务已取消',
};
const detailCN = (d) => (d ? (SKIP_REASON_CN[d] || ACK_ERR_CN[d] || d) : '');
/* chip 里已带状态词时避免「需人工处理 · 需人工处理」这类重复 */
const detailSuffix = (x, sameAs) => {
  const d = detailCN(x.detail);
  return d && d !== sameAs ? ` · ${d}` : '';
};

export async function render(el, ctx) {
  document.title = '更新与分发 · iFlow 智流平台 云控中心';
  ctx.setTitle('更新与分发', '插件包与程序包统一签名发布');
  el.replaceChildren(loadingBlock('正在加载包库与分发任务…'));

  const qp = new URLSearchParams(location.search);
  let pkgs, rollouts, groups, terms, publishersRes;
  try {
    [pkgs, rollouts, publishersRes] = await Promise.all([
      api.get('/api/admin/packages', { calibrate: true }),
      api.get('/api/admin/rollouts', { calibrate: true }),
      api.get('/api/admin/publishers', { calibrate: true }).catch(() => ({ items: [] })),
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
  const publishers = publishersRes.items || [];

  /* ── 空信任列表横幅（契约 §5.1：没有发布者公钥就不能上传） ── */
  const pubBanner = publishers.length === 0
    ? h('div', { class: 'note-strip red', style: 'margin:0 0 12px' },
      icon('i-warn'),
      h('span', {}, h('b', {}, '尚未配置发布者公钥，无法上传任何包。'),
        h('div', { class: 'cell-id', style: 'margin-top:4px' },
          '请在服务器数据目录创建 publishers/ 文件夹，放入 Ed25519 公钥（PEM，如 publishers/ops.pem，可用同名 ops.json 声明 namespaces），然后重启服务。')))
    : null;

  /* ── 包库表格 ── */
  const pkgRows = (pkgs.items || []).map((p) => h('tr', {},
    h('td', {}, pill('neutral', p.kind === 'app' ? '程序包' : '插件包')),
    h('td', { class: 'cell-main' },
      h('b', {}, String(p.name)),
      h('div', { class: 'cell-id mono' }, p.kind === 'app' && (p.platform || p.arch) ? `${p.platform || '—'} · ${p.arch || '—'}` : String(p.pluginId || p.id)),
      p.kind === 'plugin' ? h('div', { style: 'margin-top:4px' }, modchip({ id: p.pluginId || p.id })) : null),
    h('td', { class: 't-num mono' }, String(p.version), h('div', { class: 'cell-id' }, fmtBytes(p.size))),
    h('td', {},
      p.verified
        ? h('span', {}, pill('ok', '已验证', 'i-check'), h('span', { class: 'cell-id mono' }, ` · ${p.keyId || '—'}`), h('div', { class: 'cell-id' }, `${p.uploadedBy || '—'}${p.uploadedAt ? ` · ${fmtAbs(p.uploadedAt, n)}` : ''}`))
        : pill('err', '未验证')),
    h('td', {}, p.state === 'published' ? pill('ok', '已发布') : pill('warn', String(p.state || '草稿'))),
    h('td', { style: 'text-align:right' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: () => openRolloutDrawer(p) }, '分发'))));

  const pkgTable = h('section', { class: 'panel tbl-wrap', style: 'margin-top:0' },
    h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {},
        h('th', {}, '类型'), h('th', {}, '名称'), h('th', {}, '版本 · 大小'), h('th', {}, '签名状态'), h('th', {}, '发布状态'), h('th', {}, ''))),
      h('tbody', {}, pkgRows.length ? pkgRows : h('tr', {}, h('td', { colspan: '6' }, h('div', { class: 'd', style: 'padding:24px;text-align:center;color:var(--faint)' }, '包库为空 · 用右上角「上传包」添加'))))),
    h('div', { class: 'tbl-foot' },
      h('span', {}, '共 ', h('b', { class: 'num', style: 'color:var(--ink)' }, fmtNum((pkgs.items || []).length)), ' 个包 · 上传时由服务器验证发布者签名，未验证的包不会被接受')));

  /* ── 上传表单（抽屉）——签名与密钥 ID 必填，服务器端验签（§5.1） ── */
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
    // 签名：粘贴 base64 或从签名文件载入（发布流程产出的 .sig / .base64 文本）。
    const sigInp = h('input', { class: 'inp mono', placeholder: 'Ed25519 签名（base64）· 必填', 'aria-label': '发布签名' });
    const sigFileInp = h('input', { type: 'file', class: 'sr-only', 'aria-label': '从签名文件载入' });
    const sigFileBtn = h('button', { class: 'btn btn-ghost btn-sm', style: 'margin-top:6px', onclick: () => sigFileInp.click() }, '从签名文件载入…');
    sigFileInp.addEventListener('change', async () => {
      const f = sigFileInp.files[0];
      if (!f) return;
      let text;
      try { text = (await f.text()).trim(); } catch { return; /* 读取失败留给用户粘贴 */ }
      // 发布流程产出的签名 sidecar 是 JSON：{algorithm, keyId, sha256, signature}
      // （fengyu sign / scripts/sign-release-package.sh 的 <file>.sig.json）。上传字段只收
      // base64 签名本身——从 sidecar 提取 signature，并在密钥下拉里选中 sidecar 携带的
      // keyId（仅当它是服务器信任的发布者）。纯文本（裸 base64）按原样填入。
      let value = text;
      let sidecarKeyId = '';
      if (text.startsWith('{')) {
        try {
          const sidecar = JSON.parse(text);
          if (typeof sidecar.signature === 'string' && sidecar.signature.trim()) {
            value = sidecar.signature.trim();
            if (typeof sidecar.keyId === 'string') sidecarKeyId = sidecar.keyId.trim();
          }
        } catch { /* 不是合法 JSON：按纯文本填入，由服务器校验报错 */ }
      }
      sigInp.value = value;
      if (sidecarKeyId && publishers.some((k) => String(k.keyId) === sidecarKeyId)) {
        keySel.value = sidecarKeyId;
      }
    });
    // 密钥 ID 只能选服务器信任的发布者公钥（§5.1）。
    const keySel = h('select', { class: 'inp mono', 'aria-label': '签名密钥 ID' },
      publishers.length
        ? publishers.map((k) => h('option', { value: String(k.keyId) },
          `${k.keyId}（${(k.namespaces || []).join(' ') || '未声明命名空间'}）`))
        : h('option', { value: '' }, '服务器尚未配置发布者公钥'));
    const errStrip = h('div', { class: 'note-strip red', style: 'display:none;margin-top:10px' }, icon('i-warn'), h('span', {}, ''));
    const showErr = (msg) => { errStrip.querySelector('span').textContent = msg; errStrip.style.display = 'flex'; };
    const hideErr = () => { errStrip.style.display = 'none'; };
    [sigInp, kindSel].forEach((x) => x.addEventListener('change', hideErr));
    const d = openDrawer({
      title: '上传包',
      sub: 'POST /api/admin/packages · multipart: kind, signature, keyId, file',
      body: h('div', {},
        h('div', { class: 'field wide' }, h('label', {}, '包文件'), fileInp, drop),
        h('div', { class: 'upload-grid' },
          h('div', { class: 'field' }, h('label', {}, '类型'), kindSel),
          h('div', { class: 'field' }, h('label', {}, '签名密钥 ID'), keySel),
          h('div', { class: 'field wide' }, h('label', {}, '发布签名（base64 · 必填）'), sigInp, sigFileBtn, sigFileInp)),
        errStrip,
        noteStrip(publishers.length
          ? '包的名称与版本由服务器从包内容（manifest.json / 文件名）解析；签名须由所选密钥的私钥对包文件原文签出。'
          : '尚未配置发布者公钥：在服务器数据目录的 publishers/ 放入 PEM 公钥并重启后才能上传。')),
      footer: [
        h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
        h('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            hideErr();
            if (publishers.length === 0) { showErr(UPLOAD_ERR_CN['no-publishers-configured']); return; }
            if (!file) { showErr('请先选择包文件。'); return; }
            const sig = sigInp.value.trim();
            const keyId = keySel.value;
            if (!sig || !keyId) { showErr(UPLOAD_ERR_CN['signature-required']); return; }
            const fd = new FormData();
            // 服务器要求 kind 等表单字段位于文件 part 之前。
            fd.append('kind', kindSel.value);
            fd.append('signature', sig);
            fd.append('keyId', keyId);
            fd.append('file', file);
            try {
              const r = await api.postForm('/api/admin/packages', fd, { calibrate: true });
              d.close();
              toast(`包已上传并验证：${r?.package?.name || file.name} ${r?.package?.version || ''}`, 'ok');
              ctx.rerender();
            } catch (e) {
              showErr(UPLOAD_ERR_CN[e.code] || `上传失败：${e.message}`);
            }
          },
        }, icon('i-upload', 'ic'), '上传并验证'),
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
    // 目标清单（终端/分组）只在 ?new=1 进入时预取 —— 从包库行的「分发」按钮或
    // 工具栏「新建分发任务」打开时还没有这份清单，第二步会在 terms.items 上
    // 直接抛 TypeError（真实环境复现：向导卡死在第一步，控制台报错）。此处补取。
    if (!groups || !terms) {
      groups = await api.get('/api/admin/groups').catch(() => ({ items: [] }));
      terms = await api.get('/api/admin/terminals?page=1&pageSize=200').catch(() => ({ items: [] }));
    }

    let mode = 'devices'; // devices | groups | versions
    const selDevices = new Set(preDevices);
    const selGroups = new Set();
    const selVersions = new Set();
    let allowMissing = false; // §5.3：插件分发可纳入未安装该插件的终端
    let lastPreview = null;   // 确认页的符合性预览结果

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
              h('div', { class: 'd' }, `${p.kind === 'app' ? '程序包' : '插件包'} · ${fmtBytes(p.size)} · ${p.verified ? '已验证 · ' + (p.keyId || '') : '未验证'}`)));
          c.querySelector('input').addEventListener('change', () => { chosen = p; allowMissing = false; paint(); });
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
        // §5.3：插件分发可纳入未安装该插件的终端（首次安装）。
        if (chosen && chosen.kind !== 'app') {
          const amChk = h('input', { type: 'checkbox', checked: allowMissing ? true : null });
          amChk.addEventListener('change', () => { allowMissing = amChk.checked; });
          body.append(h('label', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--ink-2);margin-top:10px' },
            amChk, '允许向未安装该插件的终端分发（首次安装）'));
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
        const previewBox = h('div', { style: 'margin-top:6px' },
          h('div', { class: 'stamp', style: 'margin-top:10px' }, '正在计算终端符合性…'));
        body.append(h('h3', {}, '确认'),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '包'), h('span', { class: 'v' }, h('b', {}, `${chosen.name} ${chosen.version}`), h('span', { class: 'mono cell-id' }, ` ${chosen.verified ? '已验证 · ' + (chosen.keyId || '') : '未验证'}`))),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '目标'),
            h('span', { class: 'v' }, mode === 'devices' ? `按终端 · ${selDevices.size} 台` : mode === 'groups' ? `按分组 · ${[...selGroups].join('、') || '未选'}` : `按版本 · ${[...selVersions].join('、') || '未选'}`)),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '维护窗口'),
            h('span', { class: 'v num' }, useWindow && windowStart ? `${windowStart} → ${windowEnd || '—'}` : '不限定（创建后进入调度）')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '分批'),
            h('span', { class: 'v' }, batchMode === 'canary' ? '先 2 台 · 观察 24 小时' : batchMode === 'all' ? '一次性全部' : `每批 ${batchCount} 台 · 观察 ${Math.round(observeSeconds / 3600)} 小时`)),
          previewBox,
          chosen.kind === 'app'
            ? noteStrip('应用包只向满足条件的终端下发：用户目录安装、系统平台与架构匹配且版本更旧；系统级安装的终端创建时即标记为「不符合」。', '', 'i-warn')
            : noteStrip('插件分发要求终端已装版本更旧；未安装该插件的终端仅在勾选「允许未安装」时纳入。'));
        loadPreview(previewBox);
      }
    }

    /* §5.3 符合性预览：POST /api/admin/rollouts/preview（不落库） */
    function loadPreview(box) {
      lastPreview = null;
      const targets = {};
      if (mode === 'devices') targets.deviceIds = [...selDevices];
      if (mode === 'groups') targets.groups = [...selGroups];
      if (mode === 'versions') targets.versions = [...selVersions];
      api.post('/api/admin/rollouts/preview', { packageId: chosen.id, targets, allowMissing }, { calibrate: true })
        .then((pv) => {
          lastPreview = pv;
          if (!box.isConnected) return;
          const reasons = {};
          for (const it of pv.items || []) if (!it.eligible) reasons[it.reason] = (reasons[it.reason] || 0) + 1;
          const reasonEls = Object.entries(reasons).map(([rcode, cnt]) =>
            h('span', { class: 'pill neutral', style: 'margin:0 6px 4px 0' }, `${SKIP_REASON_CN[rcode] || rcode} ×${cnt}`));
          box.replaceChildren(
            h('div', { class: 'kv' }, h('span', { class: 'k' }, '符合性预览'),
              h('span', { class: 'v' },
                h('b', { style: 'color:var(--ink)' }, `符合条件 ${fmtNum(pv.eligible || 0)} 台`),
                h('span', { style: 'color:var(--faint)' }, ` · 不符合 ${fmtNum(pv.notEligible || 0)} 台`))),
            reasonEls.length ? h('div', { style: 'margin:6px 0 0' }, reasonEls) : null,
            (pv.eligible || 0) === 0
              ? h('div', { class: 'note-strip red', style: 'margin-top:8px' }, icon('i-warn'),
                h('span', {}, '所有目标终端都不符合条件，无法创建任务：请调整目标，或为插件分发勾选「允许未安装」。'))
              : noteStrip(`创建后仅向符合条件的 ${fmtNum(pv.eligible)} 台终端下发；不符合的终端记录为「不符合条件」，不会收到指令。`));
        })
        .catch((e) => {
          if (!box.isConnected) return;
          box.replaceChildren(h('div', { class: 'note-strip red', style: 'margin-top:8px' }, icon('i-warn'),
            h('span', {}, `符合性预览失败：${e.message}`)));
        });
    }

    footPrev.addEventListener('click', () => { if (step > 1) { step--; paint(); } });
    footNext.addEventListener('click', async () => {
      if (step < 5) {
        if (step === 2 && mode === 'devices' && !selDevices.size) { toast('请至少选择 1 台目标终端', 'err'); return; }
        if (step === 2 && mode === 'groups' && !selGroups.size) { toast('请至少选择 1 个分组', 'err'); return; }
        if (step === 2 && mode === 'versions' && !selVersions.size) { toast('请至少选择 1 个版本', 'err'); return; }
        step++; paint(); return;
      }
      if (lastPreview && (lastPreview.eligible || 0) === 0) {
        toast('所有目标终端都不符合条件，无法创建任务', 'err');
        return;
      }
      const targets = {};
      if (mode === 'devices') targets.deviceIds = [...selDevices];
      if (mode === 'groups') targets.groups = [...selGroups];
      if (mode === 'versions') targets.versions = [...selVersions];
      const batches = batchMode === 'all' ? [{ count: 10000, observeSeconds: 0 }]
        : batchMode === 'canary' ? [{ count: 2, observeSeconds: 86400 }, { count: 10000, observeSeconds: 86400 }]
          : [{ count: batchCount, observeSeconds }];
      const payload = { packageId: chosen.id, targets, batches, allowMissing: !!allowMissing };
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
    applying: ['go', 'i-download', (x) => `${x.name || x.deviceId} · 应用中（终端已接受更新）`],
    downloading: ['go', 'i-download', (x) => `${x.name || x.deviceId} · 下载中 ${x.progress != null ? Math.round(x.progress * 100) + '%' : ''}`],
    pending: ['', '', (x) => `${x.name || x.deviceId} · 待送达`],
    'not-eligible': ['', 'i-warn', (x) => `${x.name || x.deviceId} · 不符合条件${x.detail ? ' · ' + detailCN(x.detail) : ''}`],
    failed: ['err', 'i-x', (x) => `${x.name || x.deviceId} · 失败${detailSuffix(x, '失败')}`],
    manual: ['man', 'i-warn', (x) => `${x.name || x.deviceId} · 需人工处理${detailSuffix(x, '需人工处理')}`],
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
    h('div', { class: 'col' }, toolbar, pubBanner, pkgTable, ...panels),
    h('div', { class: 'col' },
      h('section', { class: 'panel', style: 'margin-top:0' },
        panelH('分发策略'),
        h('div', { class: 'panel-b', style: 'padding-top:2px' },
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '默认分批'), h('span', { class: 'v' }, '先 2 台 · 观察 24 小时')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '版本规则'), h('span', { class: 'v' }, '包版本必须严格高于终端已装版本')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '应用 · 范围'), h('span', { class: 'v' }, '仅用户目录安装且平台 / 架构匹配的终端')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '应用 · 系统级'), h('span', { class: 'v', style: 'color:var(--gold-deep)' }, '不符合条件 · 创建分发时即排除')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '插件 · 系统级'), h('span', { class: 'v' }, '可远程更新，不受限制')),
          h('div', { class: 'kv' }, h('span', { class: 'k' }, '签名校验'), h('span', { class: 'v' }, '上传时由服务器验证发布者公钥')))),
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
