// 截图流水线：启动 mock 服务器（独立子进程）→ 校验假数据 → 本机 Chrome 无头逐路由截图 → 关闭。
// 仅无头（--headless=new）、隔离临时用户目录、临时端口；不访问 24056/5173/8443。
// 注意：mock 必须是 shoot 的「子进程」而非内嵌 —— 沙箱会拦截「孙进程 → 父进程监听套接字」的回环连接。
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS_DIR = path.join(HERE, 'shots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

function findChrome() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    'google-chrome',
    'chromium',
  ];
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { timeout: 8000 });
      if (r.status === 0) return c;
    } catch { /* try next */ }
  }
  return null;
}

const chrome = findChrome();
if (!chrome) {
  console.error('[shoot] 未找到本机 Chrome/Chromium（未下载任何资源，按规则直接失败）');
  process.exit(1);
}

/* 选一个空闲端口，再以子进程方式启动 mock（与 Chrome 互为兄弟进程） */
const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});
const mock = spawn(process.execPath, [path.join(HERE, 'server.mjs'), `--port=${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
const base = `http://127.0.0.1:${port}`;
let mockLog = '';
mock.stdout.on('data', (d) => { mockLog += d; });
mock.stderr.on('data', (d) => { mockLog += d; });
const shutdown = async () => {
  try { mock.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 300));
  try { mock.kill('SIGKILL'); } catch { /* ignore */ }
};

/* 等健康检查 */
let healthy = false;
for (let i = 0; i < 40; i++) {
  try {
    const r = await fetch(`${base}/_mock/health`);
    if (r.ok) { healthy = true; break; }
  } catch { /* retry */ }
  await new Promise((r) => setTimeout(r, 250));
}
if (!healthy) {
  console.error('[shoot] mock 未就绪:', mockLog.slice(0, 400));
  await shutdown();
  process.exit(1);
}
console.log(`[shoot] mock server on ${base} (pid ${mock.pid})`);

/* ── 数据预检 ── */
const cookieHeader = { cookie: 'fleet_session=mock-session-token' };
async function j(p) {
  const r = await fetch(base + p, { headers: cookieHeader });
  return { status: r.status, body: await r.json().catch(() => null) };
}
{
  const ov = await j('/api/admin/overview');
  const tl = await j('/api/admin/terminals?page=1&pageSize=200');
  const kiosk = (tl.body?.items || []).filter((t) => t.kioskActivated).length;
  const ok = ov.status === 200 && tl.status === 200
    && ov.body?.totals?.terminals === 128
    && tl.body?.total === 128;
  console.log(`[shoot] 预检: overview=${ov.status} terminals=${tl.body?.total} kiosk(前页)=${kiosk} sessions=${ov.body?.totals?.activeSessions}`);
  const anon = await fetch(`${base}/api/admin/overview`);
  if (!ok || anon.status !== 401) {
    console.error(`[shoot] 预检失败（未认证应得 401，实际 ${anon.status}）`);
    await shutdown();
    process.exit(1);
  }
}

/* ── 截图清单 ── */
const L = '?theme=light', DK = '?theme=dark';
const shots = [
  { name: 'login', url: '/login', w: 1440, h: 900 },
  { name: 'overview', url: '/?theme=light', w: 1440, h: 900 },
  { name: 'terminals', url: `/terminals${L}`, w: 1440, h: 900 },
  { name: 'terminals-1024', url: `/terminals${L}`, w: 1024, h: 800 },
  { name: 'terminal-kiosk-overview', url: `/terminals/FY-A3107${L}`, w: 1440, h: 900 },
  { name: 'terminal-kiosk-plugins', url: `/terminals/FY-A3107${L}&tab=plug`, w: 1440, h: 900 },
  { name: 'terminal-kiosk-settings', url: `/terminals/FY-A3107${L}&tab=set`, w: 1440, h: 900 },
  { name: 'terminal-kiosk-log', url: `/terminals/FY-A3107${L}&tab=log`, w: 1440, h: 900 },
  { name: 'terminal-kiosk-updates', url: `/terminals/FY-A3107${L}&tab=upd`, w: 1440, h: 900 },
  { name: 'terminal-kiosk-commands', url: `/terminals/FY-A3107${L}&tab=cmd`, w: 1440, h: 900 },
  { name: 'terminal-plain-overview', url: `/terminals/FY-A3201${L}`, w: 1440, h: 900 },
  { name: 'terminal-plain-plugins', url: `/terminals/FY-A3201${L}&tab=plug`, w: 1440, h: 900 },
  { name: 'session-live', url: `/sessions/s-a3107-live${L}`, w: 1440, h: 900 },
  { name: 'session-waiting', url: `/sessions/s-c1187-wait${L}`, w: 1440, h: 900 },
  { name: 'sessions-index', url: `/sessions${L}`, w: 1440, h: 900 },
  { name: 'settings', url: `/settings${L}`, w: 1440, h: 900 },
  { name: 'updates', url: `/updates${L}`, w: 1440, h: 900 },
  { name: 'updates-drawer', url: `/updates${L}&new=1`, w: 1440, h: 900 },
  { name: 'licenses', url: `/licenses${L}`, w: 1440, h: 900 },
  { name: 'audit', url: `/audit${L}`, w: 1440, h: 900 },
  { name: 'audit-admins', url: `/audit${L}&sub=admins`, w: 1440, h: 900 },
  { name: 'overview-dark', url: '/?theme=dark', w: 1440, h: 900 },
  { name: 'terminal-kiosk-dark', url: `/terminals/FY-A3107?${DK}`, w: 1440, h: 900 },
];

/* ── Chrome 无头截图 ──
   每个受保护路由都经由 /_mock/login 302（同一次导航内 Set-Cookie + 重定向到目标），
   避免依赖跨进程启动的 Cookie 持久化。共享一个隔离临时 profile 以加速启动。 */
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'fy-console-shots-'));
const CHROME_BASE = [
  '--headless=new',
  `--user-data-dir=${prof}`,
  '--disable-gpu',
  '--hide-scrollbars',
  '--force-device-scale-factor=2',
  '--force-color-profile=srgb',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
];
function chromeShot(url, out, w, h, budget = 9000) {
  const r = spawnSync(chrome, [...CHROME_BASE,
    `--window-size=${w},${h}`,
    `--virtual-time-budget=${budget}`,
    `--screenshot=${out}`,
    url,
  ], { timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status;
}

// 1) 登录页（无需 Cookie）
let rc = chromeShot(`${base}/login`, path.join(SHOTS_DIR, 'login.png'), 1440, 900);
console.log(`[shoot] login → rc=${rc}`);

// 2) 其余路由：每次都走 mock 登录重定向链
let failed = [];
for (const s of shots.slice(1)) {
  const out = path.join(SHOTS_DIR, `${s.name}.png`);
  const target = s.url;
  const via = `${base}/_mock/login?to=${encodeURIComponent(target)}`;
  const code = chromeShot(via, out, s.w, s.h);
  const okPng = fs.existsSync(out) && fs.statSync(out).size > 20000;
  if (!okPng) failed.push(s.name);
  console.log(`[shoot] ${s.name} → rc=${code} ${okPng ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'MISSING'}`);
}

try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* tmp 清理尽力而为 */ }
await shutdown();
console.log('[shoot] mock server 已关闭，无残留进程');
if (failed.length) {
  console.error(`[shoot] 缺失截图: ${failed.join(', ')}`);
  process.exit(2);
}
console.log(`[shoot] 完成：${shots.length} 张 → ${SHOTS_DIR}`);
