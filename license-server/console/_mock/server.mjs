// 云控中心前端开发用 mock 服务器（纯 Node http，无依赖）。
// - 静态托管 console/（history 回退 index.html，与 Go 服务器行为一致）
// - 按 fleet-protocol.md §3 实现 /api/admin/*（假数据，见 buildWorld()）
// - GET /_mock/login 直接种会话 Cookie（供截图工具一次登录）
// - --password-gate：模拟首改密码门（登录后所有管理端点 403
//   password-change-required，仅 POST /api/admin/password 与 GET health 放行，
//   与 Go 服务器 adminapi.go 行为一致），用于改密抽屉的无头冒烟。
// 用法: node _mock/server.mjs [--port=0] [--password-gate]  → 输出实际端口；仅用于本机临时调试。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const CONSOLE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argPort = (process.argv.find((a) => a.startsWith('--port=')) || '--port=0').split('=')[1];
const argGate = process.argv.includes('--password-gate');
// 门禁模式下的"当前密码"：初始为引导密码，改密成功后更新（旧密码随即失效）。
const gate = { pending: argGate, currentPassword: 'admin123' };

/* ══════════════════ 假数据世界 ══════════════════ */
function buildWorld() {
  const NOW = Date.now();
  const M = 60000, H = 3600000, D = 86400000;

  const groups = [
    { name: '滨海新区支行', total: 38 },
    { name: '城北枢纽站', total: 34 },
    { name: '未分组', total: 22 },
    { name: '城东支行', total: 12 },
    { name: '城西支行', total: 9 },
    { name: '高新园区支行', total: 7 },
    { name: '解放路支行', total: 6 },
  ];

  const PLUGINS = {
    md: { id: 'fan.summer.markdown', name: 'Markdown', version: '1.0.2' },
    excel: { id: 'fan.summer.excel', name: 'Excel 拆分器', version: '2.1.0' },
    mail: { id: 'fan.summer.email', name: '邮件中心', version: '3.1.2' },
    py: { id: 'fan.summer.offlinepython', name: '离线 Python', version: '1.0.3' },
    kiosk: { id: 'fan.summer.webkiosk', name: '网页大屏', version: '2.4.1' },
  };

  const named = [
    // deviceId, name, group, os, arch, installType, appVersion, appState, ageMin, intervalMin, tags, mods, kiosk, kioskUrl
    ['FY-A3107', '营业厅\u201101号大屏', '城东支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', 'running', 18, 60, ['值机区', '主屏'], ['md', 'excel', 'mail', 'py', 'kiosk'], true, 'https://kiosk.bank.example.com/hall'],
    ['FY-B2044', '自助区\u201103号大屏', '城东支行', 'UOS 22', 'x86_64', 'system', '4.0.7', 'running', 3, 60, ['大屏', '自助区'], ['md', 'excel', 'mail', 'py', 'kiosk'], true, 'https://kiosk.bank.example.com/self'],
    ['FY-B2051', '门口迎宾屏\u201101', '城东支行', 'Windows 11', 'x86_64', 'user-dir', '4.0.6', 'upgrading', 60, 60, ['大屏', '户外'], ['md', 'mail', 'kiosk'], true, 'https://kiosk.bank.example.com/welcome'],
    ['FY-A3201', '城东\u2011信贷工作站', '城东支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', 'running', 12, 60, ['信贷'], ['md', 'excel', 'mail', 'py'], false, null],
    ['FY-C1130', '城西\u2011营业部工作站', '城西支行', 'UOS 20', 'x86_64', 'user-dir', '4.0.8', 'running', 26, 60, [], ['md', 'excel', 'mail'], false, null],
    ['FY-C1187', '城西\u2011信贷终端', '城西支行', 'Windows 10', 'x86_64', 'system', '4.0.7', 'degraded', 22, 60, ['信贷'], ['md', 'excel', 'mail'], false, null],
    ['FY-D0902', '高新\u2011综合工作站', '高新园区支行', 'UOS 22', 'arm64', 'user-dir', '4.0.7', 'running', 5, 60, [], ['md', 'excel', 'py'], false, null],
    ['FY-D0915', '高新\u2011理财工作站', '高新园区支行', 'UOS 21', 'x86_64', 'user-dir', '4.0.6', 'stopped', 1620, 60, [], ['md', 'excel', 'mail'], false, null],
    ['FY-D0930', '高新\u2011开发机\u201107', '高新园区支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.7', 'degraded', 33, 60, ['开发'], ['md', 'excel', 'mail', 'py'], false, null],
    ['FY-E0771', '解放路\u201101号大屏', '解放路支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', 'running', 18, 60, ['大屏'], ['md', 'excel', 'kiosk'], true, 'https://kiosk.bank.example.com/jiefang'],
    ['FY-F2210', '滨海新区\u201105号大屏', '滨海新区支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', 'running', 8, 120, ['大屏'], ['md', 'mail', 'kiosk'], true, 'https://kiosk.bank.example.com/binhai'],
    ['FY-G0918', '城北\u2011枢纽站工作站', '城北枢纽站', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', 'running', 41, 60, [], ['md', 'excel'], false, null],
  ];

  const fill = [
    // 填充终端：[i] 生成
    ...Array.from({ length: 37 }, (_, i) => {
      const n = i + 1;
      return [`FY-BA${String(1000 + n)}`, `滨海\u2011柜面终端\u2011${String(n).padStart(2, '0')}`, '滨海新区支行', 'Windows 10', 'x86_64', n % 7 === 0 ? 'system' : 'user-dir', n % 5 === 0 ? '4.0.6' : n % 3 === 0 ? '4.0.7' : '4.0.8', 'running', n === 13 ? 1500 : (n * 7) % 55 + 2, 60, ['柜面'], n % 4 === 0 ? ['md', 'mail', 'kiosk'] : ['md', 'excel', 'mail'], n % 4 === 0 && false, null];
    }),
    ...Array.from({ length: 33 }, (_, i) => {
      const n = i + 1;
      return [`FY-CB${String(2000 + n)}`, `城北\u2011枢纽站\u2011${String(n).padStart(2, '0')}`, '城北枢纽站', 'UOS 22', 'x86_64', 'user-dir', n % 4 === 0 ? '4.0.7' : '4.0.8', 'running', n === 17 ? 900 : (n * 11) % 55 + 3, 60, [], n % 5 === 0 ? ['md', 'excel', 'py'] : ['md', 'excel', 'mail'], false, null];
    }),
    ...Array.from({ length: 22 }, (_, i) => {
      const n = i + 1;
      return [`FY-UG${String(3000 + n)}`, `未分组\u2011终端\u2011${String(n).padStart(2, '0')}`, '未分组', 'UOS 20', 'x86_64', 'user-dir', n % 6 === 0 ? '4.0.6' : '4.0.8', 'running', (n * 13) % 55 + 5, 60, [], n % 3 === 0 ? ['md', 'mail'] : ['md', 'excel'], false, null];
    }),
    ...Array.from({ length: 8 }, (_, i) => {
      const n = i + 1;
      return [`FY-CD${String(4000 + n)}`, `城东\u2011综合工作站\u2011${String(n).padStart(2, '0')}`, '城东支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', n === 8 ? 'upgrading' : 'running', (n * 9) % 55 + 4, 60, [], ['md', 'excel', 'mail', 'py'], false, null];
    }),
    ...Array.from({ length: 7 }, (_, i) => {
      const n = i + 1;
      return [`FY-CX${String(5000 + n)}`, `城西\u2011大堂终端\u2011${String(n).padStart(2, '0')}`, '城西支行', 'Windows 10', 'x86_64', 'user-dir', '4.0.7', 'running', n === 5 ? 700 : (n * 17) % 55 + 2, 60, [], ['md', 'excel', 'mail'], false, null];
    }),
    ...Array.from({ length: 4 }, (_, i) => {
      const n = i + 1;
      return [`FY-GX${String(7000 + n)}`, `高新\u2011理财终端\u2011${String(n).padStart(2, '0')}`, '高新园区支行', 'UOS 22', 'x86_64', 'user-dir', n % 2 === 0 ? '4.0.6' : '4.0.8', 'running', (n * 21) % 55 + 3, 60, [], n % 2 === 0 ? ['md', 'excel', 'py'] : ['md', 'excel', 'mail'], false, null];
    }),
    ...Array.from({ length: 5 }, (_, i) => {
      const n = i + 1;
      return [`FY-EJ${String(6000 + n)}`, `解放路\u2011综合工作站\u2011${String(n).padStart(2, '0')}`, '解放路支行', 'UOS 22', 'x86_64', 'user-dir', '4.0.8', 'running', n === 3 ? 800 : (n * 8) % 55 + 3, 60, [], n % 3 === 0 ? ['md', 'excel', 'kiosk'] : ['md', 'excel', 'mail', 'py'], false, null];
    }),
  ];

  const machines = ['7C2F-9A-44E1', '7C2F-9B-02F6', '7C2F-9C-30A9', '7C2F-9A-88D3', '7C2F-00-0009'];

  const terminals = [...named, ...fill].map(([deviceId, name, group, os, arch, installType, appVersion, appState, ageMin, intervalMin, tags, mods, kiosk, kioskUrl], i) => {
    const lastSeenAt = NOW - ageMin * M;
    const nextExpectedAt = lastSeenAt + intervalMin * M;
    const overdue = NOW > nextExpectedAt + 30 * M;
    const machineCode = machines[i % machines.length] + '-' + String(1000 + i);
    return {
      deviceId, machineCode, name, group, tags, os, arch, installType, appVersion,
      appState,
      modules: mods.map((m) => {
        const p = PLUGINS[m];
        let state = 'ok';
        if (deviceId === 'FY-C1187' && m === 'mail') state = 'error';
        if (deviceId === 'FY-D0930' && m === 'excel') state = 'error';
        if (deviceId === 'FY-CB2017' && m === 'mail') state = 'error';
        if (deviceId === 'FY-D0915') state = 'ok';
        return { id: p.id, state };
      }),
      kioskActivated: !!kiosk,
      kioskUrl,
      lastSeenAt, nextExpectedAt, overdue,
      sessionId: null,
      intervalSec: intervalMin * 60,
    };
  });

  const byId = Object.fromEntries(terminals.map((t) => [t.deviceId, t]));

  /* 会话：一个进行中（A3107，已激活大屏）、一个等待（C1187） */
  const sessions = {
    's-a3107-live': {
      id: 's-a3107-live', deviceId: 'FY-A3107', state: 'active',
      requestedAt: NOW - 52 * M, endsAt: NOW + 23 * M + 41 * 1000, pollSeconds: 10,
      joinedAt: NOW - 43 * M,
    },
    's-c1187-wait': {
      id: 's-c1187-wait', deviceId: 'FY-C1187', state: 'requested',
      requestedAt: NOW - 4 * M + 12 * 1000, endsAt: NOW + 56 * M, pollSeconds: 10,
    },
  };
  byId['FY-A3107'].sessionId = 's-a3107-live';
  byId['FY-C1187'].sessionId = 's-c1187-wait';

  /* 终端 status（最近一次 check-in 载荷） */
  function statusFor(t) {
    const ageSec = Math.max(1, Math.round((NOW - t.lastSeenAt) / 1000));
    const memLimit = t.deviceId.startsWith('FY-A3') ? 2560 : 4096;
    const memUsed = t.appState === 'running'
      ? Math.round(memLimit * (t.deviceId === 'FY-A3107' ? 0.76 : 0.53))
      : Math.round(memLimit * 0.3);
    const diskTotal = 65536, diskUsed = 39120 + (t.deviceId.charCodeAt(3) % 7) * 320;
    const plugins = t.modules.map((m) => {
      const p = PLUGINS[Object.keys(PLUGINS).find((k) => PLUGINS[k].id === m.id)];
      let lastError = null;
      if (m.state === 'error') lastError = m.id === 'fan.summer.email' ? 'SMTP 连接超时 · 服务器握手失败' : '拆分线程崩溃 · 已重试';
      return { id: p.id, name: p.name, version: p.version, enabled: m.state !== 'disabled', state: m.state === 'error' ? 'error' : 'ok', lastError };
    });
    const kiosk = t.kioskActivated && t.appState !== 'stopped' ? {
      state: t.overdue ? 'stopped' : 'running',
      url: t.kioskUrl,
      title: '营业厅排队信息',
      loggedIn: 'yes',
      heapUsedMb: Math.round(memUsed * 0.82), heapLimitMb: 2560,
      nodes: t.deviceId === 'FY-A3107' ? 4861 : 3120, nodeLimit: 600000,
      reloadCount: 2, lastReloadReason: 'schedule',
      zoomFactor: 1.0,
      uptimeSeconds: 94540 - ageSec,
      lastError: null,
    } : null;
    return {
      app: {
        state: t.appState, backendHealth: t.appState === 'degraded' ? 'timeout' : 'ok',
        backendHealthMs: t.appState === 'degraded' ? 5010 : 168 + (t.deviceId.charCodeAt(4) % 60),
        uptimeSeconds: t.appState === 'stopped' ? 0 : 93120 - ageSec,
        memoryUsedMb: memUsed, memoryLimitMb: memLimit,
        diskUsedMb: diskUsed, diskTotalMb: diskTotal,
        dbSizeMb: t.deviceId === 'FY-A3107' ? 1229 : 900 + (t.deviceId.charCodeAt(5) % 200),
        errors24h: t.appState === 'degraded' ? 2 : 0,
      },
      plugins, kiosk,
      settingsValues: settingsValuesFor(t),
      settings: settingsStatesFor(t),
    };
  }

  /* 默认设置文档 */
  const defaults = {
    platform: {
      lang: '简体中文', theme: '跟随系统', logLevel: 'INFO',
      checkIntervalSeconds: 3600, channel: '稳定版', autoUpdate: true, autoStart: true,
    },
    plugins: {
      'fan.summer.markdown': { view: '预览', math: true },
      'fan.summer.excel': { threads: 4, format: 'xlsx' },
      'fan.summer.email': { smtpHost: 'smtp.bank.example.com', smtpPort: 465, from: 'iflow@bank.example.com', tls: true },
      'fan.summer.offlinepython': { runtime: '3.11', cacheMb: 512 },
      // 网页大屏默认值（loginPwd 永不出现在 GET 响应）
      'fan.summer.webkiosk': {
        url: 'https://kiosk.bank.example.com/hall', memLimit: 2560, domLimit: 5000,
        refreshMin: 15, autoRestart: true, loginUser: 'kiosk-hall-01',
        steps: ['打开浏览器', '进入全屏', '等待登录完成'],
        allowZoom: '关（固定 100%）', showExitButton: false,
      },
    },
    locks: ['platform.autoStart', 'plugins.fan.summer.excel.threads', 'plugins.fan.summer.webkiosk.refreshMin'],
  };
  let defaultsRevision = 12;

  function settingsStatesFor(t) {
    const s = {
      'platform.autoStart': 'locked',
      'plugins.fan.summer.excel.threads': 'locked',
    };
    if (t.kioskActivated) {
      s['plugins.fan.summer.webkiosk.refreshMin'] = 'locked';
      s['plugins.fan.summer.webkiosk.memLimit'] = t.deviceId === 'FY-A3107' ? 'local' : 'default';
    }
    if (t.deviceId === 'FY-A3201') s['plugins.fan.summer.email.from'] = 'local';
    return s;
  }
  function settingsValuesFor(t) {
    const v = JSON.parse(JSON.stringify(defaults));
    delete v.locks;
    v.platform.checkIntervalSeconds = t.intervalSec;
    if (t.kioskActivated) v.plugins['fan.summer.webkiosk'].memLimit = 2048;
    if (t.deviceId === 'FY-A3201') v.plugins['fan.summer.email'].from = 'chengdong@bank.example.com';
    return { platform: v.platform, plugins: v.plugins };
  }

  /* 指令历史 */
  const commands = [
    { id: 'c-9001', deviceId: 'FY-A3107', type: 'kiosk.reload', params: { reason: 'manual' }, issuedBy: 'shen.zhiyuan', ts: NOW - 102 * M, state: 'executed', ack: { ok: true, result: { durationMs: 1200 }, error: null, finishedAt: NOW - 101 * M } },
    { id: 'c-9002', deviceId: 'FY-A3107', type: 'kiosk.navigate', params: { url: 'https://kiosk.bank.example.com/qa' }, issuedBy: 'shen.zhiyuan', ts: NOW - 185 * M, state: 'executed', ack: { ok: true, result: { loadMs: 800 }, error: null, finishedAt: NOW - 184 * M } },
    { id: 'c-9003', deviceId: 'FY-A3107', type: 'logging.setLevel', params: { level: 'DEBUG' }, issuedBy: 'chen.xi', ts: NOW - 21 * M, state: 'queued', ack: null },
    { id: 'c-9004', deviceId: 'FY-C1187', type: 'plugin.install', params: { packageId: 'pkg-email-313', sha256: '…', signature: '…', keyId: 'FY-PUB-7C' }, issuedBy: 'shen.zhiyuan', ts: NOW - 1520 * M, state: 'executed', ack: { ok: true, result: {}, error: null, finishedAt: NOW - 1490 * M } },
    { id: 'c-9005', deviceId: 'FY-D0930', type: 'app.restart', params: {}, issuedBy: 'chen.xi', ts: NOW - 1200 * M, state: 'failed', ack: { ok: false, result: null, error: '执行前终端失联 · 未生效', finishedAt: NOW - 1170 * M } },
    { id: 'c-9006', deviceId: 'FY-D0902', type: 'app.collectDiagnostics', params: {}, issuedBy: 'shen.zhiyuan', ts: NOW - 2400 * M, state: 'expired', ack: null },
    { id: 'c-9007', deviceId: 'FY-E0771', type: 'kiosk.setZoom', params: { factor: 1.1 }, issuedBy: 'shen.zhiyuan', ts: NOW - 300 * M, state: 'executed', ack: { ok: true, result: {}, error: null, finishedAt: NOW - 299 * M } },
    { id: 'c-9008', deviceId: 'FY-B2044', type: 'kiosk.retryEnter', params: {}, issuedBy: 'chen.xi', ts: NOW - 420 * M, state: 'executed', ack: { ok: true, result: {}, error: null, finishedAt: NOW - 418 * M } },
  ];
  let cmdSeq = 9100;

  /* 发布者信任锚（§5.1）：console 展示用；/_mock/set-publishers 可清空以验证横幅 */
  const DEFAULT_PUBLISHERS = [
    { keyId: 'FY-PUB-7C', namespaces: ['fan.summer.', 'app'], fingerprint: 'sha256:3f9a1c77be5d0e2a4c6b8f01d2e35a67b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3' },
  ];
  const publishers = DEFAULT_PUBLISHERS.map((x) => ({ ...x }));

  /* 包库 */
  const packages = [
    { id: 'pkg-email-313', kind: 'plugin', pluginId: 'fan.summer.email', name: '邮件中心', version: '3.1.3', size: 13421772, sha256: 'b3a2…', signature: 'MEUCIQ…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'chen.xi', uploadedAt: NOW - 26 * H, state: 'published' },
    { id: 'pkg-kiosk-250', kind: 'plugin', pluginId: 'fan.summer.webkiosk', name: '网页大屏', version: '2.5.0', size: 19293798, sha256: '9f21…', signature: 'MEQCIB…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'shen.zhiyuan', uploadedAt: NOW - 50 * H, state: 'published' },
    { id: 'pkg-excel-211', kind: 'plugin', pluginId: 'fan.summer.excel', name: 'Excel 拆分器', version: '2.1.1', size: 9332326, sha256: '1c88…', signature: 'MEUCIQ…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'shen.zhiyuan', uploadedAt: NOW - 74 * H, state: 'published' },
    { id: 'pkg-md-102', kind: 'plugin', pluginId: 'fan.summer.markdown', name: 'Markdown', version: '1.0.2', size: 1887436, sha256: '77aa…', signature: 'MEUCIQ…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'zhou.heng', uploadedAt: NOW - 30 * D, state: 'published' },
    { id: 'pkg-py-104', kind: 'plugin', pluginId: 'fan.summer.offlinepython', name: '离线 Python', version: '1.0.4', size: 44138040, sha256: '40d1…', signature: 'MEUCIQ…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'chen.xi', uploadedAt: NOW - 8 * D, state: 'published' },
    { id: 'pkg-app-408-portable', kind: 'app', name: 'iFlow-4.0.8-win-x64-portable', version: '4.0.8', platform: 'windows', arch: 'x64', size: 100987699, sha256: 'aa19…', signature: 'MEQCIB…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'shen.zhiyuan', uploadedAt: NOW - 3 * D, state: 'published' },
    { id: 'pkg-app-408-win', kind: 'app', name: '智流平台应用（Windows 安装包）', version: '4.0.8', platform: 'windows', arch: 'x64', size: 92405659, sha256: 'bc33…', signature: 'MEQCIB…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'chen.xi', uploadedAt: NOW - 3 * D, state: 'published' },
    { id: 'pkg-app-408-uos', kind: 'app', name: 'iFlow-UOS-4.0.8-linux-x64-portable', version: '4.0.8', platform: 'linux', arch: 'x64', size: 95839846, sha256: 'dd02…', signature: 'MEQCIB…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'shen.zhiyuan', uploadedAt: NOW - 3 * D, state: 'published' },
    { id: 'pkg-app-409-uos', kind: 'app', name: 'iFlow-UOS-4.0.9-linux-x64-portable', version: '4.0.9', platform: 'linux', arch: 'x64', size: 96889153, sha256: 'ee44…', signature: 'MEQCIB…', keyId: 'FY-PUB-7C', verified: true, uploadedBy: 'chen.xi', uploadedAt: NOW - 2 * H, state: 'published' },
  ];

  /* §5.3 分发符合性（与服务器同一规则的前端 mock 版） */
  function verNum(x) { return String(x || '').split(/[-+]/)[0].split('.').map((s) => parseInt(s, 10) || 0); }
  function verLess(a, b) {
    const aa = verNum(a), bb = verNum(b);
    for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
      const x = aa[i] || 0, y = bb[i] || 0;
      if (x !== y) return x < y;
    }
    return false;
  }
  function platformOf(os) {
    const s = String(os || '').toLowerCase();
    if (s.includes('windows')) return 'windows';
    if (/uos|linux|deepin|kylin/.test(s)) return 'linux';
    return '';
  }
  function archOf(arch) {
    return { x86_64: 'x64', amd64: 'x64', x64: 'x64', arm64: 'arm64', aarch64: 'arm64' }[String(arch || '').toLowerCase()] || '';
  }
  function eligibilityOf(pkg, t, allowMissing) {
    if (pkg.kind === 'app') {
      if (t.installType !== 'user-dir') return 'system-install';
      if (pkg.platform && platformOf(t.os) !== pkg.platform) return 'platform-mismatch';
      if (pkg.arch && archOf(t.arch) !== pkg.arch) return 'arch-mismatch';
      if (!t.appVersion || !verLess(t.appVersion, pkg.version)) return 'not-newer';
      return null;
    }
    const meta = Object.values(PLUGINS).find((x) => x.id === pkg.pluginId);
    const installed = t.modules.some((m) => m.id === pkg.pluginId);
    if (!installed) return allowMissing ? null : 'plugin-missing';
    if (!meta || !verLess(meta.version, pkg.version)) return 'not-newer';
    return null;
  }

  /* 分发任务 */
  const rollouts = {
    '186': {
      id: '186', packageId: 'pkg-email-313', packageName: '邮件中心', packageVersion: '3.1.3', kind: 'plugin',
      state: 'running', createdAt: NOW - 6 * H,
      window: { startAt: todayAt(22, 0), endAt: todayAt(23, 0) },
      batches: [
        {
          index: 0, count: 2, observeSeconds: 86400, state: 'running',
          terminals: [
            { deviceId: 'FY-C1130', name: '城西\u2011营业部工作站', state: 'installed', detail: null },
            { deviceId: 'FY-C1187', name: '城西\u2011信贷终端', state: 'downloading', progress: 0.4, detail: null },
          ],
        },
        {
          index: 1, count: 7, observeSeconds: 86400, state: 'pending',
          terminals: [
            { deviceId: 'FY-CX5001', name: '城西\u2011大堂终端\u201101', state: 'pending', detail: null },
            { deviceId: 'FY-CX5002', name: '城西\u2011大堂终端\u201102', state: 'pending', detail: null },
            { deviceId: 'FY-CX5003', name: '城西\u2011大堂终端\u201103', state: 'pending', detail: null },
            { deviceId: 'FY-UG3006', name: '未分组\u2011终端\u201106', state: 'not-eligible', detail: 'not-newer' },
            { deviceId: 'FY-CX5004', name: '城西\u2011大堂终端\u201104', state: 'pending', detail: null },
          ],
        },
      ],
    },
    '179': {
      id: '179', packageId: 'pkg-kiosk-250', packageName: '网页大屏', packageVersion: '2.5.0', kind: 'plugin',
      state: 'done', createdAt: NOW - 30 * H,
      window: { startAt: NOW - 30 * H, endAt: NOW - 29 * H },
      batches: [
        {
          index: 0, count: 12, observeSeconds: 86400, state: 'done',
          terminals: [
            { deviceId: 'FY-A3107', name: '营业厅\u201101号大屏', state: 'installed', detail: null },
            { deviceId: 'FY-B2044', name: '自助区\u201103号大屏', state: 'installed', detail: null },
            { deviceId: 'FY-B2051', name: '门口迎宾屏\u201101', state: 'installed', detail: null },
            { deviceId: 'FY-E0771', name: '解放路\u201101号大屏', state: 'installed', detail: null },
          ],
        },
      ],
    },
    '175': {
      id: '175', packageId: 'pkg-app-408-uos', packageName: 'iFlow-UOS-4.0.8-linux-x64-portable', packageVersion: '4.0.8', kind: 'app',
      state: 'running', createdAt: NOW - 3 * D,
      window: { startAt: NOW - 3 * D, endAt: NOW - 3 * D + 2 * H },
      batches: [
        {
          index: 0, count: 33, observeSeconds: 0, state: 'delivered',
          terminals: [
            { deviceId: 'FY-BA1001', name: '滨海\u2011柜面终端\u201101', state: 'installed', detail: null },
            { deviceId: 'FY-BA1005', name: '滨海\u2011柜面终端\u201105', state: 'failed', detail: 'download-failed' },
            { deviceId: 'FY-BA1011', name: '滨海\u2011柜面终端\u201111', state: 'applying', detail: null },
            { deviceId: 'FY-BA1007', name: '滨海\u2011柜面终端\u201107', state: 'manual', detail: 'manual-required' },
            { deviceId: 'FY-B2051', name: '门口迎宾屏\u201101', state: 'not-eligible', detail: 'system-install' },
          ],
        },
      ],
    },
  };
  function todayAt(hh, mm) {
    const d = new Date(NOW);
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() < NOW) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  /* 授权台账 + 封禁 */
  const grants = terminals.slice(0, 40).map((t, i) => {
    let expiry = NOW + (200 + (i * 37) % 400) * D;
    if (t.deviceId === 'FY-C1187') expiry = NOW + 12 * D;
    if (t.deviceId === 'FY-D0915') expiry = NOW + 27 * D;
    if (t.deviceId === 'FY-F2210') expiry = NOW + 21 * D;
    return {
      clientId: t.deviceId, name: t.name, machineCode: t.machineCode,
      expiry, lastIssuedAt: t.lastSeenAt, lastIp: `10.30.${12 + (i % 5)}.${(i * 7) % 240 + 10}`,
    };
  });
  const bans = [
    { id: 'b-1', machineCode: '7C2F-00-0009', clientId: 'FY-X0009', reason: '未授权接入尝试', createdAt: NOW - 26 * H, createdBy: '授权服务' },
  ];

  /* 审计 */
  const auditSeed = [
    { ts: NOW - 8 * M, actor: 'shen.zhiyuan', action: 'session.request', object: '营业厅\u201101号大屏 (FY-A3107)', params: {}, result: '等待接入' },
    { ts: NOW - 21 * M, actor: 'chen.xi', action: 'logging.setLevel', object: '营业厅\u201101号大屏 (FY-A3107)', params: { level: 'DEBUG' }, result: 'queued' },
    { ts: NOW - 39 * M, actor: 'chen.xi', action: 'settings.apply', object: '城西支行 (9 台)', params: { keys: 2 }, result: 'ok' },
    { ts: NOW - 102 * M, actor: 'shen.zhiyuan', action: 'kiosk.reload', object: '营业厅\u201101号大屏 (FY-A3107)', params: { reason: 'manual' }, result: '已执行' },
    { ts: NOW - 143 * M, actor: 'shen.zhiyuan', action: 'login', object: '云控中心', params: { ip: '10.30.1.5' }, result: 'ok' },
    { ts: NOW - 185 * M, actor: 'shen.zhiyuan', action: 'kiosk.navigate', object: '营业厅\u201101号大屏 (FY-A3107)', params: { url: 'https://kiosk.bank.example.com/qa' }, result: '已执行' },
    { ts: NOW - 260 * M, actor: 'chen.xi', action: 'rollout.create', object: '任务 #186', params: { package: '邮件中心 3.1.3', target: '城西支行' }, result: 'ok' },
    { ts: NOW - 300 * M, actor: 'shen.zhiyuan', action: 'kiosk.setZoom', object: '解放路\u201101号大屏 (FY-E0771)', params: { factor: 1.1 }, result: '已执行' },
    { ts: NOW - 420 * M, actor: 'chen.xi', action: 'kiosk.retryEnter', object: '自助区\u201103号大屏 (FY-B2044)', params: {}, result: '已执行' },
    { ts: NOW - 640 * M, actor: 'shen.zhiyuan', action: 'plugin.install', object: '城东\u2011信贷工作站 (FY-A3201)', params: { package: '邮件中心 3.1.2' }, result: '已执行' },
    { ts: NOW - 1200 * M, actor: 'chen.xi', action: 'app.restart', object: '高新\u2011开发机\u201107 (FY-D0930)', params: {}, result: '失败' },
    { ts: NOW - 1520 * M, actor: 'shen.zhiyuan', action: 'retry.update', object: '高新\u2011开发机\u201107 (FY-D0930)', params: { version: '4.0.8' }, result: '失败' },
    { ts: NOW - 1560 * M, actor: '授权服务', action: 'ban.auto', object: 'FY-X0009（大厅试点屏）', params: { machineCode: '7C2F-00-0009' }, result: '已封禁' },
  ];
  const auditTotal = 2418;
  function auditPage(page, actorF, actionF) {
    const items = [];
    for (let i = 0; i < 20; i++) {
      const idx = (page - 1) * 20 + i;
      const base = auditSeed[idx % auditSeed.length];
      items.push({ ...base, ts: base.ts - Math.floor(idx / auditSeed.length) * D, id: `a-${10000 - idx}` });
    }
    return items.filter((a) => (!actorF || a.actor === actorF) && (!actionF || a.action.includes(actionF)));
  }

  /* 管理员（绝不含密码字段） */
  const admins = [
    { username: 'shen.zhiyuan', displayName: '沈知远', role: 'owner', state: 'active', lastLoginAt: NOW - 345 * M },
    { username: 'chen.xi', displayName: '陈曦', role: 'operator', state: 'active', lastLoginAt: NOW - 380 * M },
    { username: 'zhou.heng', displayName: '周衡', role: 'operator', state: 'active', lastLoginAt: NOW - 1470 * M },
    { username: 'gu.xiaolan', displayName: '顾晓岚', role: 'auditor', state: 'active', lastLoginAt: NOW - 24 * 25 * H },
  ];

  /* 日志生成 */
  const LOG_SEED = {
    app: [
      ['INFO', 'app', '维护会话已接入，轮询间隔 10 秒'],
      ['INFO', 'app', '收到云端指令：调整日志级别 DEBUG（待生效）'],
      ['INFO', 'session', '「立即连接云端」由网点工作人员触发'],
      ['WARN', 'mail', 'SMTP 连接重试（第 1 次）· 服务器握手超时 3s'],
      ['INFO', 'app', '插件心跳：5 个已加载 · 0 个异常'],
      ['INFO', 'auth', '自动登录成功 · 用户 ‹已脱敏›'],
      ['DEBUG', 'net', '心跳上报 → 10.30.8.24:24056 · 218ms'],
      ['ERROR', 'app', '接口 /api/quote 暂时不可用，3 秒后重试（第 2 次）'],
      ['INFO', 'app', '重试成功 · 延迟 412ms'],
      ['WARN', 'net', '网络抖动 · 丢包 1.2%'],
      ['INFO', 'app', '周期上报完成：内存与磁盘指标已上报'],
      ['DEBUG', 'excel', '拆分任务 #88 完成 · 3,214 行 → 6 个文件'],
      ['INFO', 'app', '报价数据刷新 · 32 条 · 240ms'],
      ['WARN', 'app', '视频解码延迟 180ms，已降级为软解'],
    ],
    'fan.summer.webkiosk': [
      ['INFO', 'kiosk', '大屏页面加载完成 · kiosk.bank.example.com/hall'],
      ['INFO', 'kiosk', '自动登录成功 · 用户 ‹已脱敏›'],
      ['WARN', 'kiosk', 'DOM 节点接近阈值，计划下次定时刷新回落'],
      ['INFO', 'kiosk', '定时刷新完成 · 用时 4.1 秒'],
      ['ERROR', 'kiosk', '渲染进程内存超限预警 · 已触发重拉'],
    ],
    'fan.summer.email': [
      ['INFO', 'mail', '发件队列空 · 无待发邮件'],
      ['WARN', 'mail', 'SMTP 连接重试（第 1 次）· 服务器握手超时 3s'],
      ['ERROR', 'mail', 'SMTP 认证失败 · 凭据 ‹已脱敏›'],
    ],
    'fan.summer.markdown': [
      ['INFO', 'md', '默认视图渲染完成'],
    ],
    'fan.summer.excel': [
      ['INFO', 'excel', '拆分任务 #88 完成 · 3,214 行 → 6 个文件'],
      ['ERROR', 'excel', '拆分线程崩溃 · 已重试'],
    ],
    'fan.summer.offlinepython': [
      ['INFO', 'py', '运行时 3.11 就绪 · 包缓存 512MB'],
    ],
  };
  function logsFor(deviceId, source, level, q, limit) {
    const t = byId[deviceId];
    if (!t) return { error: { code: 'not-found', message: '终端不存在' }, status: 404 };
    if (!t.sessionId || sessions[t.sessionId]?.state !== 'active') {
      return { error: { code: 'session-required', message: '日志仅在维护会话内开放：请先发起维护会话并等待终端接入。' }, status: 409 };
    }
    const seed = LOG_SEED[source] || [];
    const base = new Date(t.lastSeenAt).getTime();
    const items = [];
    for (let i = 0; i < 40; i++) {
      const [lv, logger, msg] = seed[i % seed.length];
      items.push({ ts: base - (40 - i) * 17000, source, level: lv, logger, msg });
    }
    let out = items;
    if (level) out = out.filter((l) => l.level === level);
    if (q) out = out.filter((l) => (l.msg + l.logger).toLowerCase().includes(q.toLowerCase()));
    return { items: out.slice(-Math.min(limit || 500, 500)), sessionId: t.sessionId, collected: 312 };
  }

  /* overview 汇总 */
  function overview() {
    const totals = {
      terminals: terminals.length,
      healthy: terminals.filter((t) => !t.overdue).length,
      overdue: terminals.filter((t) => t.overdue).length,
      appErrors: terminals.filter((t) => t.appState === 'degraded' || t.appState === 'stopped').length,
      pendingActions: 4,
      activeSessions: Object.values(sessions).filter((s) => s.state === 'active').length,
    };
    const vCount = new Map();
    for (const t of terminals) vCount.set(t.appVersion, (vCount.get(t.appVersion) || 0) + 1);
    const versions = [...vCount.entries()].map(([version, count]) => ({ version, count }))
      .sort((a, b) => b.version.localeCompare(a.version));
    const modules = Object.values(PLUGINS).map((p) => {
      const installed = terminals.filter((t) => t.modules.some((m) => m.id === p.id));
      return {
        id: p.id, name: p.name, installed: installed.length,
        errors: installed.filter((t) => t.modules.find((m) => m.id === p.id).state === 'error').length,
        activatedKiosk: p.id === 'fan.summer.webkiosk' ? terminals.filter((t) => t.kioskActivated).length : undefined,
      };
    });
    const groupsOut = groups.map((g) => {
      const list = terminals.filter((t) => t.group === g.name);
      return {
        name: g.name, total: list.length,
        running: list.filter((t) => t.appState === 'running').length,
        errors: list.filter((t) => t.appState === 'degraded').length,
        stopped: list.filter((t) => t.appState === 'stopped').length,
        overdue: list.filter((t) => t.overdue).length,
      };
    });
    const attention = [
      { kind: 'app-error', severity: 'error', text: '3 台终端应用异常（未启动或后端未响应）', terminalIds: ['FY-C1187', 'FY-D0915', 'FY-D0930'] },
      { kind: 'module', severity: 'warn', text: '邮件中心插件 2 台上报错误', terminalIds: ['FY-C1187', 'FY-D0930'] },
      { kind: 'license', severity: 'warn', text: '3 台授权 30 天内到期', terminalIds: ['FY-C1187', 'FY-D0915', 'FY-F2210'] },
      { kind: 'rollout', severity: 'warn', text: '分发任务 #175 有 2 台失败、1 台需人工处理', terminalIds: [] },
    ];
    const windows = [
      { id: 'w-1', name: '任务 #186 · 邮件中心 3.1.3 → 城西支行', startAt: todayAt(22, 0), endAt: todayAt(23, 0), note: '分批 · 9 台' },
      { id: 'w-2', name: '应用升级 4.0.8 → 滨海新区支行', startAt: todayAt(2, 0), endAt: todayAt(4, 0), note: '周日窗口 · 13 台' },
    ];
    return {
      serverTime: Date.now(),
      totals, versions, modules,
      licenses: { expiring30d: grants.filter((g) => g.expiry - Date.now() < 30 * D).length },
      groups: groupsOut, attention, windows,
      recentAudit: auditSeed.slice(0, 5),
    };
  }

  /* 终端列表过滤 */
  function listTerminals(q) {
    let list = [...terminals];
    if (q.group) list = list.filter((t) => t.group === q.group);
    if (q.q) {
      const s = q.q.toLowerCase();
      list = list.filter((t) => t.name.toLowerCase().includes(s) || t.deviceId.toLowerCase().includes(s));
    }
    if (q.state) {
      if (q.state === 'overdue') list = list.filter((t) => t.overdue);
      else list = list.filter((t) => t.appState === q.state);
    }
    if (q.module) list = list.filter((t) => t.modules.some((m) => m.id === q.module));
    list.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    const page = Math.max(1, parseInt(q.page || '1', 10));
    const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize || '20', 10)));
    return {
      serverTime: Date.now(),
      items: list.slice((page - 1) * pageSize, page * pageSize).map(publicTerminal),
      total: list.length, page, pageSize,
    };
  }
  function publicTerminal(t) {
    const { intervalSec, ...rest } = t;
    return rest;
  }
  function terminalDetail(id) {
    const t = byId[id];
    if (!t) return null;
    const sess = t.sessionId ? sessions[t.sessionId] : null;
    const out = publicTerminal(t);
    return {
      ...out,
      status: statusFor(t),
      settingsStates: settingsStatesFor(t),
      sessionState: sess?.state || null,
      sessionEndsAt: sess?.endsAt || null,
      sessionRequestedAt: sess?.requestedAt || null,
      sessionJoinedAt: sess?.joinedAt || null,
      serverTime: Date.now(),
    };
  }

  /* 审计追加 */
  const auditLive = [];
  function audit(action, object, params, result, actor) {
    auditLive.unshift({ ts: Date.now(), actor: actor || 'admin', action, object, params: params || {}, result: result || 'ok' });
  }

  return {
    NOW, groups, terminals, byId, sessions, defaults, packages, rollouts, grants, bans,
    publishers, DEFAULT_PUBLISHERS,
    commands, cmdSeq, auditSeed, auditTotal, auditPage, auditLive, audit, admins,
    overview, listTerminals, terminalDetail, logsFor, publicTerminal, statusFor,
    eligibilityOf, verLess, platformOf, archOf,
    defaultsRevision: () => defaultsRevision,
    bumpDefaults: () => { defaultsRevision++; },
    setDefaults(d) { Object.assign(defaults.platform, d.platform || {}); Object.assign(defaults.plugins, d.plugins || {}); if (Array.isArray(d.locks)) defaults.locks = d.locks; },
    setPublishers(empty) {
      world.publishers.splice(0, world.publishers.length,
        ...(empty ? [] : DEFAULT_PUBLISHERS.map((x) => ({ ...x }))));
    },
  };
}

/* ══════════════════ HTTP 层 ══════════════════ */
const world = buildWorld();
const COOKIE = 'fleet_session';
const loginFails = new Map(); // username -> count

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
const jerr = (res, status, code, message) => json(res, status, { error: { code, message } });

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 8 * 1024 * 1024) chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}
function readBodyRaw(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 64 * 1024 * 1024) chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.alloc(0)));
  });
}
// 极简 multipart 解析：返回 { fields: {name: value}, files: [{name, filename, size}] }
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return { fields: {}, files: [] };
  const boundary = '--' + (m[1] || m[2]);
  const fields = {}; const files = [];
  const parts = buf.toString('latin1').split(boundary).slice(1, -1);
  for (const part of parts) {
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd < 0) continue;
    const head = part.slice(0, headEnd);
    const nameM = /name="([^"]+)"/.exec(head);
    const fileM = /filename="([^"]*)"/.exec(head);
    if (!nameM) continue;
    if (fileM) files.push({ name: nameM[1], filename: fileM[1], size: part.length - headEnd - 4 });
    else fields[nameM[1]] = part.slice(headEnd + 4).replace(/\r\n$/, '').replace(/&\w+;/g, '?');
  }
  return { fields, files };
}

function getSession(req) {
  const cookies = req.headers.cookie || '';
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(cookies);
  return m ? m[1] : null;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(CONSOLE_DIR, rel));
  if (!file.startsWith(CONSOLE_DIR)) { res.writeHead(403); res.end(); return; }
  let target = file;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // history 回退 → SPA
    target = path.join(CONSOLE_DIR, 'index.html');
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;

  /* 模拟登录便捷入口（仅 mock）：GET /_mock/login?to=/terminals */
  if (p === '/_mock/login') {
    const to = u.searchParams.get('to') || '/';
    res.writeHead(302, {
      'Set-Cookie': `${COOKIE}=mock-session-token; Path=/; HttpOnly; SameSite=Strict`,
      'Location': to.startsWith('/') ? to : '/',
      'Content-Type': 'text/plain',
    });
    res.end('redirecting');
    return;
  }
  if (p === '/_mock/health') { json(res, 200, { ok: true, serverTime: Date.now() }); return; }
  // 冒烟辅助：清空 / 恢复发布者信任锚，用于验证“空信任列表”横幅。
  if (p === '/_mock/set-publishers' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    world.setPublishers(!!body.empty);
    json(res, 200, { items: world.publishers.length });
    return;
  }

  /* ── 静态 + 回退 ── */
  if (!p.startsWith('/api/') && !p.startsWith('/_mock/')) {
    if (req.method === 'GET') { serveStatic(req, res, p); return; }
    jerr(res, 404, 'not-found', '未找到资源'); return;
  }

  /* ── 登录/登出（免 Cookie） ── */
  if (p === '/api/admin/login' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const fails = loginFails.get(username) || 0;
    if (fails >= 5) { jerr(res, 429, 'account-locked', '失败次数过多，账号已锁定 15 分钟'); return; }
    const currentPassword = argGate ? gate.currentPassword : 'admin123';
    if (!username || password !== currentPassword) {
      loginFails.set(username, fails + 1);
      jerr(res, 401, 'invalid-credentials', `账号或密码不正确（剩余尝试 ${4 - fails} 次）`);
      return;
    }
    loginFails.delete(username);
    const admin = world.admins.find((a) => a.username === username) || { username, role: 'owner' };
    world.audit('login', '云控中心', { ip: '127.0.0.1' }, 'ok', username);
    res.writeHead(200, {
      'Set-Cookie': `${COOKIE}=mock-session-token; Path=/; HttpOnly; SameSite=Strict`,
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ admin: { username: admin.username, role: admin.role }, serverTime: Date.now() }));
    return;
  }
  if (p === '/api/admin/logout' && req.method === 'POST') {
    res.writeHead(200, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0`, 'Content-Type': 'application/json' });
    res.end('{}');
    return;
  }

  /* ── 会话校验 ── */
  if (!getSession(req)) { jerr(res, 401, 'unauthorized', '请先登录'); return; }

  const adminName = 'shen.zhiyuan';

  /* ── 改密（门禁内外同一入口；adminapi.go 同样在门禁之前放行改密自身）── */
  if (p === '/api/admin/password' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const current = String(body.currentPassword || '');
    const next = String(body.newPassword || '');
    if (current !== gate.currentPassword) { jerr(res, 401, 'invalid-credentials', 'current password is wrong'); return; }
    if (next.length < 10 || next.length > 128) {
      jerr(res, 400, 'bad-request', 'newPassword must be at least 10 characters (max 128)');
      return;
    }
    gate.pending = false;
    gate.currentPassword = next;
    json(res, 200, { ok: true, serverTime: Date.now() });
    return;
  }

  /* ── 首改密码门（--password-gate，镜像 adminapi.go）：改密与 health 之外全拦 ── */
  if (gate.pending) {
    if (p === '/api/admin/health' && req.method === 'GET') {
      json(res, 200, { serverTime: Date.now(), version: 'mock', gate: 'password-change-required' });
      return;
    }
    jerr(res, 403, 'password-change-required', 'change the bootstrap password via POST /api/admin/password first');
    return;
  }

  try {
    /* 总览 */
    if (p === '/api/admin/overview' && req.method === 'GET') { json(res, 200, world.overview()); return; }

    /* 终端列表 */
    if (p === '/api/admin/terminals' && req.method === 'GET') {
      json(res, 200, world.listTerminals(Object.fromEntries(u.searchParams)));
      return;
    }

    /* 终端详情 / PATCH */
    let m = /^\/api\/admin\/terminals\/([^/]+)$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (req.method === 'GET') {
        const d = world.terminalDetail(id);
        if (!d) { jerr(res, 404, 'not-found', '终端不存在'); return; }
        json(res, 200, d);
        return;
      }
      if (req.method === 'PATCH') {
        const t = world.byId[id];
        if (!t) { jerr(res, 404, 'not-found', '终端不存在'); return; }
        const body = JSON.parse((await readBody(req)) || '{}');
        if (body.name !== undefined) t.name = String(body.name);
        if (body.group !== undefined) t.group = String(body.group);
        if (body.tags !== undefined) t.tags = Array.isArray(body.tags) ? body.tags.map(String) : [];
        world.audit('terminal.patch', `${t.name} (${t.deviceId})`, { name: body.name, group: body.group }, 'ok', adminName);
        json(res, 200, world.terminalDetail(id));
        return;
      }
    }

    /* 会话 */
    m = /^\/api\/admin\/terminals\/([^/]+)\/session$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const t = world.byId[id];
      if (!t) { jerr(res, 404, 'not-found', '终端不存在'); return; }
      if (req.method === 'POST') {
        if (t.sessionId && world.sessions[t.sessionId]) {
          const s = world.sessions[t.sessionId];
          json(res, 200, { session: { id: s.id, state: s.state, requestedAt: s.requestedAt, endsAt: s.endsAt }, serverTime: Date.now() });
          return;
        }
        const sid = `s-${id.toLowerCase()}-${Math.floor(Math.random() * 900 + 100)}`;
        const endsAt = Date.now() + 30 * 60000;
        world.sessions[sid] = { id: sid, deviceId: id, state: 'requested', requestedAt: Date.now(), endsAt, pollSeconds: 10 };
        t.sessionId = sid;
        world.audit('session.request', `${t.name} (${t.deviceId})`, {}, '等待接入', adminName);
        json(res, 200, { session: { id: sid, state: 'requested', requestedAt: Date.now(), endsAt }, serverTime: Date.now() });
        return;
      }
      if (req.method === 'DELETE') {
        if (t.sessionId) {
          delete world.sessions[t.sessionId];
          world.audit('session.end', `${t.name} (${t.deviceId})`, {}, 'ok', adminName);
          t.sessionId = null;
        }
        json(res, 200, { ok: true, serverTime: Date.now() });
        return;
      }
    }

    /* 指令 */
    m = /^\/api\/admin\/terminals\/([^/]+)\/commands$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const t = world.byId[id];
      if (!t) { jerr(res, 404, 'not-found', '终端不存在'); return; }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const KNOWN = new Set(['session.ack', 'app.restart', 'app.collectDiagnostics', 'logging.setLevel', 'settings.apply', 'plugin.setEnabled', 'plugin.install', 'kiosk.open', 'kiosk.close', 'kiosk.reload', 'kiosk.navigate', 'kiosk.setZoom', 'kiosk.retryEnter', 'update.apply']);
        if (!KNOWN.has(body.type)) { jerr(res, 400, 'unsupported-command', `未知指令类型: ${body.type}`); return; }
        // Same gates as the real server (adminapi.go): kiosk.open only needs the webkiosk
        // module enabled (the remote (re)start entry point); the other kiosk.* ops need a
        // LIVE kiosk block; open/navigate need an absolute http(s) url; zoom 0.25..5.
        if (body.type === 'kiosk.open') {
          const mod = (t.modules || []).find((pl) => pl.id === 'fan.summer.webkiosk');
          if (!mod) { jerr(res, 409, 'kiosk-required', 'kiosk.open requires the fan.summer.webkiosk module enabled on the terminal'); return; }
          const u = String(body.params?.url || '');
          if (!/^https?:\/\//.test(u)) { jerr(res, 400, 'bad-request', 'url must be an absolute http(s) URL'); return; }
        } else if (body.type?.startsWith('kiosk.') && !t.kioskActivated) {
          jerr(res, 409, 'kiosk-required', 'kiosk commands may only be queued for terminals reporting a kiosk block');
          return;
        }
        if (body.type === 'kiosk.navigate') {
          const u = String(body.params?.url || '');
          if (!/^https?:\/\//.test(u)) { jerr(res, 400, 'bad-request', 'url must be an absolute http(s) URL'); return; }
        }
        if (body.type === 'kiosk.setZoom') {
          const f = Number(body.params?.factor);
          if (!Number.isFinite(f) || f < 0.25 || f > 5) { jerr(res, 400, 'bad-request', 'factor must be a number in [0.25,5]'); return; }
        }
        // §5.4 参数形状（与 Go 服务器一致）。
        const INSTALL_FIELDS = {
          'plugin.install': ['packageId', 'sha256', 'signature', 'keyId', 'pluginId', 'version'],
          'update.apply': ['packageId', 'sha256', 'signature', 'keyId', 'version', 'platform', 'arch'],
        };
        if (INSTALL_FIELDS[body.type]) {
          for (const field of INSTALL_FIELDS[body.type]) {
            if (!body.params?.[field]) { jerr(res, 400, 'bad-request', `${field} is required`); return; }
          }
        }
        const cmd = { id: `c-${world.cmdSeq++}`, deviceId: id, type: String(body.type), params: body.params || {}, issuedBy: adminName, ts: Date.now(), state: 'queued', ack: null };
        // mock：会话内的指令 8 秒后自动“执行”
        if (t.sessionId && world.sessions[t.sessionId]?.state === 'active') {
          setTimeout(() => { cmd.state = 'executed'; cmd.ack = { ok: true, result: {}, error: null, finishedAt: Date.now() }; }, 8000);
        }
        world.commands.unshift(cmd);
        world.audit(cmd.type, `${t.name} (${t.deviceId})`, cmd.params, 'queued', adminName);
        json(res, 200, { command: { id: cmd.id, type: cmd.type, params: cmd.params, state: cmd.state, issuedBy: cmd.issuedBy, ts: cmd.ts }, serverTime: Date.now() });
        return;
      }
      if (req.method === 'GET') {
        const items = world.commands.filter((c) => c.deviceId === id);
        json(res, 200, { items, serverTime: Date.now() });
        return;
      }
    }

    /* 日志 */
    m = /^\/api\/admin\/terminals\/([^/]+)\/logs$/.exec(p);
    if (m && req.method === 'GET') {
      const id = decodeURIComponent(m[1]);
      const out = world.logsFor(id, u.searchParams.get('source') || 'app', u.searchParams.get('level') || '', u.searchParams.get('q') || '', parseInt(u.searchParams.get('limit') || '500', 10));
      const status = out.status || 200;
      delete out.status;
      json(res, status, out);
      return;
    }

    /* 默认设置 */
    if (p === '/api/admin/settings/defaults') {
      if (req.method === 'GET') {
        json(res, 200, { ...JSON.parse(JSON.stringify(world.defaults)), defaultsRevision: world.defaultsRevision(), serverTime: Date.now() });
        return;
      }
      if (req.method === 'PUT') {
        const body = JSON.parse((await readBody(req)) || '{}');
        world.setDefaults(body);
        world.bumpDefaults();
        world.audit('settings.defaults.put', '全平台默认值', { keys: Object.keys(body.platform || {}).length + Object.keys(body.plugins || {}).length, locks: (body.locks || []).length }, 'ok', adminName);
        json(res, 200, { defaultsRevision: world.defaultsRevision(), serverTime: Date.now() });
        return;
      }
    }

    /* 分组 */
    if (p === '/api/admin/groups') {
      if (req.method === 'GET') {
        json(res, 200, {
          items: world.groups.map((g) => ({ ...g, total: world.terminals.filter((t) => t.group === g.name).length })),
          serverTime: Date.now(),
        });
        return;
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!body.name) { jerr(res, 400, 'bad-request', '缺少分组名'); return; }
        world.groups.push({ name: String(body.name), total: 0 });
        json(res, 200, { item: { name: String(body.name), total: 0 } });
        return;
      }
    }

    /* 发布者信任锚（§5.1） */
    if (p === '/api/admin/publishers' && req.method === 'GET') {
      json(res, 200, { items: world.publishers, serverTime: Date.now() });
      return;
    }

    /* 包库 */
    if (p === '/api/admin/packages') {
      if (req.method === 'GET') {
        json(res, 200, { items: world.packages, serverTime: Date.now() });
        return;
      }
      if (req.method === 'POST') {
        const raw = await readBodyRaw(req);
        const { fields, files } = parseMultipart(raw, req.headers['content-type']);
        const f = files.find((x) => x.name === 'file');
        if (!world.publishers.length) { jerr(res, 400, 'no-publishers-configured', 'no publisher keys are configured: put PEM public keys under <data-dir>/publishers/*.pem and restart the server'); return; }
        if (!fields.signature || !fields.keyId) { jerr(res, 400, 'signature-required', 'the signature and keyId fields are required'); return; }
        const pub = world.publishers.find((k) => k.keyId === fields.keyId);
        if (!pub) { jerr(res, 400, 'unknown-publisher', 'keyId is not in the server\u2019s publisher trust anchors'); return; }
        // mock 验签规则：严格 base64、解码恰为 64 字节（Ed25519 签名长度）。
        const sig = String(fields.signature).trim();
        const norm = sig.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
        const sigOk = /^[A-Za-z0-9+/=_-]+$/.test(sig) && Math.floor(norm.length * 3 / 4) === 64;
        if (!sigOk) { jerr(res, 400, 'signature-invalid', 'the Ed25519 signature does not verify over the uploaded bytes'); return; }
        if (!f || !f.size) { jerr(res, 400, 'bad-request', '缺少包文件'); return; }
        // §5.2 mock 元数据：程序包从 §5.2 文件名解析；插件包从文件名 name-version.fyp。
        let kind = fields.kind === 'app' ? 'app' : 'plugin';
        let name = f.filename.replace(/\.[^.]*$/, '');
        let version = '0.0.0';
        let pluginId;
        let platform; let arch;
        if (kind === 'app') {
          const mApp = /^iFlow-([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-.][A-Za-z0-9.-]{1,32})?)-win-(x64|arm64)-portable\.zip$/i.exec(f.filename);
          const mUos = /^iFlow-UOS-([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-.][A-Za-z0-9.-]{1,32})?)-linux-(x64|arm64)-portable\.zip$/i.exec(f.filename);
          if (!mApp && !mUos) {
            jerr(res, 400, 'invalid-package', 'unrecognised app package filename: use iFlow-<version>-win-<arch>-portable.zip or iFlow-UOS-<version>-linux-<arch>-portable.zip');
            return;
          }
          version = (mApp || mUos)[1];
          platform = mApp ? 'windows' : 'linux';
          arch = (mApp || mUos)[2];
        } else {
          const mPlug = /^(.+)-(\d+\.\d+(?:\.\d+)?)\.fyp$/.exec(f.filename);
          if (mPlug) { name = mPlug[1]; version = mPlug[2]; }
          pluginId = `fan.summer.${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
        }
        const pkg = {
          id: `pkg-upload-${Math.floor(Math.random() * 9000 + 1000)}`,
          kind,
          pluginId,
          name, version, platform, arch,
          size: f.size,
          sha256: crypto.randomBytes(32).toString('hex'),
          signature: sig,
          keyId: pub.keyId,
          verified: true,
          namespaces: pub.namespaces,
          uploadedBy: adminName, uploadedAt: Date.now(),
          state: 'published',
        };
        world.packages.unshift(pkg);
        world.audit('package.upload', `${pkg.name} ${pkg.version}`, { size: pkg.size, kind: pkg.kind, keyId: pkg.keyId }, 'ok', adminName);
        json(res, 200, { package: pkg, serverTime: Date.now() });
        return;
      }
    }

    /* 分发 */
    const resolveTargets = (targets) => {
      const ids = [];
      if (targets?.deviceIds) ids.push(...targets.deviceIds);
      if (targets?.groups) for (const g of targets.groups) ids.push(...world.terminals.filter((t) => t.group === g).map((t) => t.deviceId));
      if (targets?.versions) for (const v of targets.versions) ids.push(...world.terminals.filter((t) => t.appVersion === v).map((t) => t.deviceId));
      return [...new Set(ids)].filter((x) => world.byId[x]);
    };
    const rowFor = (id, pkg, allowMissing) => {
      const t = world.byId[id];
      const reason = world.eligibilityOf(pkg, t, allowMissing);
      return {
        deviceId: id, name: t.name, group: t.group || '', installType: t.installType,
        os: t.os, arch: t.arch, currentVersion: pkg.kind === 'app' ? t.appVersion : null,
        eligible: !reason, reason: reason || '', reasonText: reason || '',
      };
    };
    // §5.3 符合性预览（必须在 rollouts/{id} 之前匹配）。
    if (p === '/api/admin/rollouts/preview' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const pkg = world.packages.find((x) => x.id === body.packageId);
      if (!pkg) { jerr(res, 400, 'bad-request', 'packageId 不存在'); return; }
      const allowMissing = !!body.allowMissing;
      const items = resolveTargets(body.targets).map((id) => rowFor(id, pkg, allowMissing));
      json(res, 200, {
        package: { id: pkg.id, kind: pkg.kind, name: pkg.name, version: pkg.version, pluginId: pkg.pluginId, platform: pkg.platform, arch: pkg.arch },
        allowMissing, items,
        eligible: items.filter((x) => x.eligible).length,
        notEligible: items.filter((x) => !x.eligible).length,
        total: items.length, serverTime: Date.now(),
      });
      return;
    }
    if (p === '/api/admin/rollouts') {
      if (req.method === 'GET') {
        json(res, 200, { items: Object.values(world.rollouts).sort((a, b) => b.createdAt - a.createdAt), serverTime: Date.now() });
        return;
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const pkg = world.packages.find((x) => x.id === body.packageId);
        if (!pkg) { jerr(res, 400, 'bad-request', 'packageId 不存在'); return; }
        const allowMissing = !!body.allowMissing;
        const unique = resolveTargets(body.targets);
        if (!unique.length) { jerr(res, 400, 'bad-request', '目标终端为空'); return; }
        // §5.3：创建时按符合性拆分；全部不符合则拒绝创建。
        const eligible = [];
        const skipped = [];
        for (const id of unique) {
          const reason = world.eligibilityOf(pkg, world.byId[id], allowMissing);
          (reason ? skipped : eligible).push({ id, reason });
        }
        if (!eligible.length) { jerr(res, 400, 'no-eligible-targets', 'no resolved target satisfies the eligibility rules; check the preview for per-terminal reasons'); return; }
        const batchesSpec = Array.isArray(body.batches) && body.batches.length ? body.batches : [{ count: eligible.length, observeSeconds: 0 }];
        const rid = String(186 + Math.floor(Math.random() * 100));
        const initState = pkg.kind === 'app' ? 'applying' : 'downloading';
        let rest = eligible.map((x) => x.id);
        const batches = batchesSpec.map((b, i) => {
          const take = rest.slice(0, b.count >= 10000 ? rest.length : b.count);
          rest = rest.slice(take.length);
          const terminals = take.map((x) => ({ deviceId: x, name: world.byId[x].name, state: i === 0 ? initState : 'pending', detail: null }));
          // 不符合条件的终端记录在最后一批下，永不排队（§5.6）。
          if (i === batchesSpec.length - 1) {
            for (const s of skipped) terminals.push({ deviceId: s.id, name: world.byId[s.id].name, state: 'not-eligible', detail: s.reason });
          }
          return { index: i, count: b.count, observeSeconds: b.observeSeconds || 0, state: i === 0 ? 'delivered' : 'pending', terminals };
        });
        world.rollouts[rid] = {
          id: rid, packageId: pkg.id, packageName: pkg.name, packageVersion: pkg.version, kind: pkg.kind,
          state: 'running', createdAt: Date.now(), window: body.window || null, batches, allowMissing,
        };
        world.audit('rollout.create', `任务 #${rid}`, { package: `${pkg.name} ${pkg.version}`, eligible: eligible.length, skipped: skipped.length }, 'ok', adminName);
        json(res, 200, { rollout: world.rollouts[rid], serverTime: Date.now() });
        return;
      }
    }
    m = /^\/api\/admin\/rollouts\/([^/]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const r = world.rollouts[decodeURIComponent(m[1])];
      if (!r) { jerr(res, 404, 'not-found', '分发任务不存在'); return; }
      // 模拟进度：插件包 下载中 → 已安装；应用包 应用中（3 次查看后）→ 已安装。
      if (r.state === 'running') {
        for (const b of r.batches) {
          for (const x of b.terminals) {
            if (x.state === 'downloading') { x.progress = Math.min(1, (x.progress || 0) + 0.3); if (x.progress >= 1) x.state = 'installed'; }
            if (x.state === 'applying') { x.applyTicks = (x.applyTicks || 0) + 1; if (x.applyTicks >= 3) x.state = 'installed'; }
          }
        }
      }
      json(res, 200, { rollout: r, serverTime: Date.now() });
      return;
    }

    /* 授权台账 */
    if (p === '/api/admin/grants' && req.method === 'GET') {
      json(res, 200, { items: world.grants, total: world.grants.length, serverTime: Date.now() });
      return;
    }

    /* 封禁 */
    if (p === '/api/admin/bans') {
      if (req.method === 'GET') { json(res, 200, { items: world.bans, serverTime: Date.now() }); return; }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!body.machineCode && !body.clientId) { jerr(res, 400, 'bad-request', 'machineCode 或 clientId 必填其一'); return; }
        const b = { id: `b-${world.bans.length + 1}`, machineCode: body.machineCode || null, clientId: body.clientId || null, reason: body.reason || '手动封禁', createdAt: Date.now(), createdBy: adminName };
        world.bans.push(b);
        world.audit('ban.add', b.clientId || b.machineCode, { reason: b.reason }, '已封禁', adminName);
        json(res, 200, { item: b, serverTime: Date.now() });
        return;
      }
    }
    m = /^\/api\/admin\/bans\/([^/]+)$/.exec(p);
    if (m && req.method === 'DELETE') {
      const key = decodeURIComponent(m[1]);
      const idx = world.bans.findIndex((b) => b.id === key || b.machineCode === key || b.clientId === key);
      if (idx < 0) { jerr(res, 404, 'not-found', '封禁记录不存在'); return; }
      const [gone] = world.bans.splice(idx, 1);
      world.audit('ban.remove', gone.clientId || gone.machineCode, {}, 'ok', adminName);
      json(res, 200, { ok: true });
      return;
    }

    /* 审计 */
    if (p === '/api/admin/audit' && req.method === 'GET') {
      const page = Math.max(1, parseInt(u.searchParams.get('page') || '1', 10));
      const actorF = u.searchParams.get('actor') || '';
      const actionF = u.searchParams.get('action') || '';
      const live = world.auditLive.filter((a) => (!actorF || a.actor === actorF) && (!actionF || a.action.includes(actionF)));
      const items = [...live, ...world.auditPage(page, actorF, actionF)].slice(0, 20);
      json(res, 200, { items, total: actorF || actionF ? items.length + 100 : world.auditTotal, page, pageSize: 20, serverTime: Date.now() });
      return;
    }

    /* 管理员 */
    if (p === '/api/admin/admins') {
      if (req.method === 'GET') { json(res, 200, { items: world.admins.map((a) => ({ ...a })) , serverTime: Date.now() }); return; }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!body.username || !body.password) { jerr(res, 400, 'bad-request', 'username 与 password 必填'); return; }
        if (world.admins.some((a) => a.username === body.username)) { jerr(res, 409, 'conflict', '账号已存在'); return; }
        const a = { username: String(body.username), displayName: body.displayName || '', role: ['owner', 'operator', 'auditor'].includes(body.role) ? body.role : 'operator', state: 'active', lastLoginAt: null };
        world.admins.push(a);
        world.audit('admin.create', a.username, { role: a.role }, 'ok', adminName);
        json(res, 200, { item: { ...a }, serverTime: Date.now() });
        return;
      }
    }
    m = /^\/api\/admin\/admins\/([^/]+)$/.exec(p);
    if (m && req.method === 'DELETE') {
      const uname = decodeURIComponent(m[1]);
      const idx = world.admins.findIndex((a) => a.username === uname);
      if (idx < 0) { jerr(res, 404, 'not-found', '管理员不存在'); return; }
      if (world.admins[idx].role === 'owner') { jerr(res, 403, 'forbidden', '不能删除 owner 账号'); return; }
      world.admins.splice(idx, 1);
      world.audit('admin.delete', uname, {}, 'ok', adminName);
      json(res, 200, { ok: true });
      return;
    }

    jerr(res, 404, 'not-found', `未知接口: ${req.method} ${p}`);
  } catch (e) {
    jerr(res, 400, 'bad-request', `请求处理失败: ${e.message}`);
  }
});

export function start(port = 0) {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ port: server.address().port, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

// 直接运行: node _mock/server.mjs [--port=xxxx] [--password-gate]
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  start(parseInt(argPort, 10) || 0).then(({ port }) => {
    console.log(`[mock] console + API on http://127.0.0.1:${port}  (login: admin / admin123, or GET /_mock/login)${argGate ? '  [password-gate]' : ''}`);
  });
}
