// 首改密码门无头冒烟：mock --password-gate → 本机 Chrome 无头跑完整链路
// 登录 → 强制抽屉自动弹出（Esc/遮罩关不掉）→ 校验错误 → 改密成功
// → “密码已更新，请重新登录” → 回登录页 → 新密码重登 → 控制台可用。
// 仅无头（--headless=new）、隔离临时用户目录、临时端口；不访问 24056/5173/8443。
// 用法: node _mock/smoke-gate.mjs   （mock 是本脚本的子进程，与 Chrome 互为兄弟）
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  console.error('[smoke-gate] 未找到本机 Chrome/Chromium');
  process.exit(1);
}

const BOOT_PW = 'admin123';           // mock 门禁模式的引导密码
const NEW_PW = 'Gate-Smoke-2026!x';   // 改密后的新密码（仅本机 mock，非敏感）

/* 选空闲端口，mock 作为子进程（与 Chrome 互为兄弟进程） */
const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});
const mock = spawn(process.execPath, [path.join(HERE, 'server.mjs'), `--port=${port}`, '--password-gate'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
const base = `http://127.0.0.1:${port}`;
let mockLog = '';
mock.stdout.on('data', (d) => { mockLog += d; });
mock.stderr.on('data', (d) => { mockLog += d; });
let killed = false;
const shutdown = async () => {
  if (killed) return;
  killed = true;
  try { mock.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 300));
  try { mock.kill('SIGKILL'); } catch { /* ignore */ }
};
process.on('exit', () => { try { mock.kill('SIGKILL'); } catch { /* ignore */ } });

let healthy = false;
for (let i = 0; i < 40; i++) {
  try {
    const r = await fetch(`${base}/_mock/health`);
    if (r.ok) { healthy = true; break; }
  } catch { /* retry */ }
  await new Promise((r) => setTimeout(r, 250));
}
if (!healthy) {
  console.error('[smoke-gate] mock 未就绪:', mockLog.slice(0, 400));
  await shutdown();
  process.exit(1);
}

/* 契约预检：门禁 403 形状 + health 放行（未认证也应 401） */
{
  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ username: 'admin', password: BOOT_PW }),
  });
  const setCookie = login.headers.get('set-cookie') || '';
  const cookie = /fleet_session=[^;]+/.exec(setCookie)?.[0] || '';
  const ov = await fetch(`${base}/api/admin/overview`, { headers: { cookie } });
  const ovBody = await ov.json().catch(() => null);
  const health = await fetch(`${base}/api/admin/health`, { headers: { cookie } });
  const anon = await fetch(`${base}/api/admin/overview`);
  const ok = ov.status === 403
    && ovBody?.error?.code === 'password-change-required'
    && typeof ovBody?.error?.message === 'string'
    && health.status === 200
    && anon.status === 401;
  console.log(`[smoke-gate] 预检: login=${login.status} gate=${ov.status}(${ovBody?.error?.code}) health=${health.status} anon=${anon.status}`);
  if (!ok) {
    console.error('[smoke-gate] 契约预检失败');
    await shutdown();
    process.exit(2);
  }
}

/* ── Chrome 无头 + CDP ── */
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'fy-gate-smoke-'));
const proc = spawn(chrome, [
  '--headless=new', `--user-data-dir=${prof}`, '--remote-debugging-port=0',
  '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-gpu',
  '--window-size=1440,900', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });
let chromeErr = '';
proc.stderr.on('data', (d) => { chromeErr += d; });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) {
  await new Promise((r) => setTimeout(r, 250));
  wsUrl = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/.exec(chromeErr)?.[1];
}
if (!wsUrl) {
  console.error('[smoke-gate] Chrome 未就绪\n' + chromeErr.slice(0, 400));
  await shutdown();
  process.exit(1);
}
const httpPort = /127\.0\.0\.1:(\d+)\/devtools/.exec(wsUrl)[1];
let page = null;
for (let i = 0; i < 40 && !page; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${httpPort}/json/list`);
    page = (await r.json()).find((t) => t.type === 'page');
  } catch { /* retry */ }
  await new Promise((r) => setTimeout(r, 250));
}
if (!page) { console.error('[smoke-gate] 无页面目标'); await shutdown(); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let msgId = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
function send(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, (msg) => msg.error ? reject(new Error(method + ': ' + JSON.stringify(msg.error))) : resolve(msg.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
}
await send('Page.enable');
await send('Runtime.enable');
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('page eval: ' + (r.exceptionDetails.exception?.description || '?'));
  return r.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(SHOTS_DIR, name);
  fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
  return out;
};
const shotByName = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(SHOTS_DIR, `${name}.png`);
  fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
  return out;
};
const setVal = (sel, value) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const el = document.querySelector(sel);
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const drawerPw = (idx, value) => evalJs(`(() => {
  const ins = document.querySelectorAll('.drawer input[type=password]');
  if (ins.length !== 3) return 'inputs=' + ins.length;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(ins[${idx}], ${JSON.stringify(value)});
  ins[${idx}].dispatchEvent(new Event('input', { bubbles: true }));
  return 'ok'; })()`);
const confirmBtn = () => evalJs(`[...document.querySelectorAll('.drawer .d-f .btn')].find(b => b.textContent.includes('确认修改')).click(); 'ok'`);

const checks = [];
const check = (name, cond, detail) => {
  checks.push({ name, ok: !!cond, detail: detail || '' });
  console.log(`[smoke-gate] ${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' — ' + (detail || '')}`);
};
let shotLog = [];

try {
  // 1) 登录页 → 提交引导密码
  await send('Page.navigate', { url: `${base}/login` });
  await sleep(1400);
  await evalJs(`(${setVal})('#acc', 'admin')`);
  await evalJs(`(${setVal})('#pwd', ${JSON.stringify(BOOT_PW)})`);
  await evalJs(`document.querySelector('.login-card .btn-primary').click(); 'ok'`);
  await sleep(2400);
  check('登录后强制抽屉自动弹出', await evalJs(`!!document.querySelector('.drawer')`));
  check('抽屉含首次登录中文说明', await evalJs(`document.querySelector('.drawer .note-strip.gold span')?.textContent || ''`).then((t) => String(t).includes('首次登录')));
  check('页面不出现英文原始报错', await evalJs(`(document.getElementById('view')||document.body).innerText`).then((t) => !String(t).includes('change the bootstrap password')));
  shotLog.push(['gate-1-forced-drawer', await shotByName('gate-1-forced-drawer')]);

  // 2) Esc / 遮罩关不掉
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 'ok'`);
  await sleep(250);
  check('Escape 无法关闭强制抽屉', await evalJs(`!!document.querySelector('.drawer')`));
  await evalJs(`document.querySelector('.drawer-veil').click(); 'ok'`);
  await sleep(250);
  const stillOpen = await evalJs(`!!document.querySelector('.drawer')`);
  check('点击遮罩无法关闭强制抽屉', stillOpen);
  // 抽屉仍开着时，侧栏按钮不再依赖（抽屉本身在）——再点一次按钮也保持打开
  await evalJs(`[...document.querySelectorAll('.side-foot button')].find(x => x.textContent.includes('修改密码'))?.click(); 'ok'`);
  await sleep(250);
  check('侧栏「修改密码」按钮可用（抽屉保持打开）', await evalJs(`!!document.querySelector('.drawer')`));

  // 3) 客户端校验：长度 / 两次一致
  await drawerPw(0, BOOT_PW);
  await drawerPw(1, 'short');
  await drawerPw(2, 'short');
  await confirmBtn();
  await sleep(400);
  check('短密码给出中文提示', await evalJs(`document.querySelector('.drawer .note-strip.red span')?.textContent || ''`).then((t) => String(t).includes('至少 10 位')));
  await drawerPw(1, NEW_PW);
  await drawerPw(2, 'Not-The-Same-999');
  await confirmBtn();
  await sleep(400);
  check('两次不一致给出中文提示', await evalJs(`document.querySelector('.drawer .note-strip.red span')?.textContent || ''`).then((t) => String(t).includes('不一致')));
  shotLog.push(['gate-2-validation', await shotByName('gate-2-validation')]);

  // 4) 正确改密 → toast + 回登录页
  await drawerPw(2, NEW_PW);
  await confirmBtn();
  await sleep(1800);
  check('成功提示「密码已更新，请重新登录」', await evalJs(`document.querySelector('.live-region .toast')?.textContent || ''`).then((t) => String(t).includes('密码已更新，请重新登录')));
  check('回到登录页', await evalJs(`location.pathname`).then((p) => p === '/login'));
  check('抽屉已关闭', await evalJs(`!document.querySelector('.drawer')`));
  shotLog.push(['gate-3-back-at-login', await shotByName('gate-3-back-at-login')]);

  // 5) 旧密码失效
  const oldLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ username: 'admin', password: BOOT_PW }),
  });
  check('旧密码重新登录被拒绝（401）', oldLogin.status === 401, `status=${oldLogin.status}`);

  // 6) 新密码重登 → 控制台可用
  await sleep(400);
  await evalJs(`(${setVal})('#acc', 'admin')`);
  await evalJs(`(${setVal})('#pwd', ${JSON.stringify(NEW_PW)})`);
  await evalJs(`document.querySelector('.login-card .btn-primary').click(); 'ok'`);
  await sleep(2600);
  check('新密码登录进入总览', await evalJs(`location.pathname`).then((p) => p === '/'));
  check('总览正常渲染（无加载失败）', await evalJs(`(document.getElementById('view')||document.body).innerText`).then((t) => String(t).includes('联系节奏') && !String(t).includes('加载失败')));
  check('不再弹改密抽屉', await evalJs(`!document.querySelector('.drawer')`));
  // 侧栏按钮在已解锁状态下仍可用（手动抽屉 + 取消 + 再开）
  await evalJs(`[...document.querySelectorAll('.side-foot button')].find(x => x.textContent.includes('修改密码')).click(); 'ok'`);
  await sleep(300);
  const manualOpen = await evalJs(`!!document.querySelector('.drawer')`);
  check('侧栏「修改密码」打开手动抽屉', manualOpen);
  await evalJs(`[...document.querySelectorAll('.drawer .d-f .btn')].find(b => b.textContent === '取消')?.click(); 'ok'`);
  await sleep(250);
  await evalJs(`[...document.querySelectorAll('.side-foot button')].find(x => x.textContent.includes('修改密码')).click(); 'ok'`);
  await sleep(250);
  check('手动抽屉关闭后按钮可再次打开', await evalJs(`!!document.querySelector('.drawer')`));
  shotLog.push(['gate-4-console-ok', await shotByName('gate-4-console-ok')]);
} catch (e) {
  console.error('[smoke-gate] 异常中断:', e.message);
  checks.push({ name: '(异常中断)', ok: false, detail: e.message });
} finally {
  try { ws.close(); } catch { /* ignore */ }
  proc.kill('SIGKILL');
  await shutdown();
  try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* best effort */ }
}

const failed = checks.filter((c) => !c.ok);
console.log(`[smoke-gate] ${checks.length - failed.length}/${checks.length} 项通过`);
for (const [name, file] of shotLog) console.log(`[smoke-gate] 截图 ${name} → ${file}`);
if (failed.length) process.exit(3);
console.log('[smoke-gate] 全部通过；mock 与 Chrome 已关闭');
