// 更新与分发视图无头冒烟（契约 §5）：mock → 本机 Chrome 无头（CDP）。
// 覆盖：包库「已验证」chip、空信任列表横幅、上传抽屉的内联中文错误
// （signature-required / signature-invalid）、分发向导符合性预览、
// 进度 chip（applying / not-eligible）。
// 仅无头（--headless=new）、隔离临时用户目录、临时回环端口；不访问 24056/5173/8443。
// 用法: node _mock/smoke-updates.mjs （mock 是本脚本的子进程，与 Chrome 互为兄弟）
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
  console.error('[smoke-updates] 未找到本机 Chrome/Chromium');
  process.exit(1);
}

/* 选空闲端口，mock 作为子进程（与 Chrome 互为兄弟进程） */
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
  console.error('[smoke-updates] mock 未就绪:', mockLog.slice(0, 400));
  await shutdown();
  process.exit(1);
}

/* ── 契约预检（纯 HTTP）：publishers 形状 + 三类上传拒绝码 + 空信任列表 ── */
const cookieHeader = { cookie: 'fleet_session=mock-session-token' };
const jpost = async (p, body, headers = {}) => {
  const r = await fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...cookieHeader, ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const upload = async (fields) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  if (!fields.noFile) fd.append('file', new Blob([new Uint8Array(64).fill(7)]), 'demo-1.0.0.fyp');
  const r = await fetch(`${base}/api/admin/packages`, { method: 'POST', body: fd, headers: { Origin: base, ...cookieHeader } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const checks = [];
const check = (name, cond, detail) => {
  checks.push({ name, ok: !!cond, detail: detail || '' });
  console.log(`[smoke-updates] ${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' — ' + (detail || '')}`);
};
{
  const pub = await fetch(`${base}/api/admin/publishers`, { headers: cookieHeader });
  const pubBody = await pub.json().catch(() => null);
  const item = pubBody?.items?.[0];
  check('publishers 接口返回信任锚', pub.status === 200 && item?.keyId === 'FY-PUB-7C'
    && Array.isArray(item?.namespaces) && String(item?.fingerprint || '').startsWith('sha256:'),
    JSON.stringify(pubBody));

  const missing = await upload({ kind: 'plugin', keyId: 'FY-PUB-7C' });
  check('缺签名上传 → signature-required', missing.status === 400 && missing.body?.error?.code === 'signature-required',
    JSON.stringify(missing.body));
  const ghost = await upload({ kind: 'plugin', signature: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', keyId: 'GHOST' });
  check('未知密钥 → unknown-publisher', ghost.status === 400 && ghost.body?.error?.code === 'unknown-publisher',
    JSON.stringify(ghost.body));
  const bad = await upload({ kind: 'plugin', signature: 'bogus', keyId: 'FY-PUB-7C' });
  check('坏签名 → signature-invalid', bad.status === 400 && bad.body?.error?.code === 'signature-invalid',
    JSON.stringify(bad.body));

  await jpost('/_mock/set-publishers', { empty: true });
  const none = await upload({ kind: 'plugin', signature: 'bogus', keyId: 'FY-PUB-7C' });
  check('空信任列表 → no-publishers-configured', none.status === 400 && none.body?.error?.code === 'no-publishers-configured',
    JSON.stringify(none.body));
  const pubEmpty = await fetch(`${base}/api/admin/publishers`, { headers: cookieHeader });
  check('空信任列表时 publishers 为空数组', (await pubEmpty.json())?.items?.length === 0);
  await jpost('/_mock/set-publishers', { empty: false });

  const pv = await jpost('/api/admin/rollouts/preview', { packageId: 'pkg-email-313', targets: { groups: ['城西支行'] } });
  const pvBody = pv.body;
  check('preview 返回符合性计数与逐台原因', pv.status === 200
    && typeof pvBody?.eligible === 'number' && typeof pvBody?.notEligible === 'number'
    && Array.isArray(pvBody?.items) && pvBody.items.every((x) => typeof x.eligible === 'boolean' && 'reason' in x),
    JSON.stringify(pvBody?.eligible) + '/' + JSON.stringify(pvBody?.notEligible));
}

/* ── Chrome 无头 + CDP ── */
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'fy-upd-smoke-'));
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
  console.error('[smoke-updates] Chrome 未就绪\n' + chromeErr.slice(0, 400));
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
if (!page) { console.error('[smoke-updates] 无页面目标'); await shutdown(); process.exit(1); }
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
  const out = path.join(SHOTS_DIR, `${name}.png`);
  fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
  return out;
};
const goto = async (route) => {
  await send('Page.navigate', { url: `${base}/_mock/login?to=${encodeURIComponent(route)}` });
  await sleep(1600);
};
const bodyText = () => evalJs(`(document.getElementById('view')||document.body).innerText`);
const drawerText = () => evalJs(`document.querySelector('.drawer')?.innerText || ''`);
const drawerOpen = () => evalJs(`!!document.querySelector('.drawer')`);
const clickBtn = (label, scope = 'document') => evalJs(`[...${scope}.querySelectorAll('button')].find(b => b.textContent.includes(${JSON.stringify(label)}))?.click(); 'ok'`);
const setVal = (el, value) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

const shotLog = [];
try {
  /* 1) 更新与分发总览：已验证 chip + 空横幅不出现 + 进度 chip */
  await goto('/updates?theme=light');
  const txt = await bodyText();
  check('包库显示「已验证」chip', txt.includes('已验证'));
  check('配置了发布者时无空横幅', !txt.includes('尚未配置发布者公钥'));
  check('应用任务渲染「应用中」chip（applying）', txt.includes('应用中'));
  check('任务渲染「不符合条件」chip（not-eligible）', txt.includes('不符合条件'));
  shotLog.push(['upd-1-library', await shot('upd-1-library')]);

  /* 2) 空信任列表横幅 */
  await jpost('/_mock/set-publishers', { empty: true });
  await goto('/updates?theme=light');
  check('空信任列表出现红色横幅', (await bodyText()).includes('尚未配置发布者公钥，无法上传任何包'));
  shotLog.push(['upd-2-empty-publishers', await shot('upd-2-empty-publishers')]);
  await jpost('/_mock/set-publishers', { empty: false });

  /* 3) 上传抽屉：内联中文错误 */
  await goto('/updates?theme=light');
  await clickBtn('上传包');
  await sleep(400);
  check('上传抽屉打开', await drawerOpen());
  // 直接提交：无文件 → 内联错误
  await clickBtn('上传并验证', 'document.querySelector(".drawer")');
  await sleep(350);
  let err = await evalJs(`document.querySelector('.drawer .note-strip.red span')?.textContent || ''`);
  check('无文件提交给出内联提示', err.includes('请先选择包文件'), err);
  // 填签名 'bogus' + 选密钥 → 服务器 signature-invalid 的内联中文
  await evalJs(`(() => {
    const ins = document.querySelectorAll('.drawer input.inp.mono');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(ins[0], 'bogus');
    ins[0].dispatchEvent(new Event('input', { bubbles: true }));
    const sel = document.querySelectorAll('.drawer select')[1];
    if (sel && sel.options.length) sel.value = sel.options[0].value;
    // 注入一个假文件对象走完“有文件”分支
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(32).fill(1)], 'demo-1.0.0.fyp'));
    const inp = document.querySelector('.drawer input[type=file]:not(.sr-only), .drawer input.sr-only[type=file]');
    if (inp) { inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true })); }
    return 'ok'; })()`);
  await sleep(250);
  await clickBtn('上传并验证', 'document.querySelector(".drawer")');
  await sleep(600);
  err = await evalJs(`document.querySelector('.drawer .note-strip.red span')?.textContent || ''`);
  check('坏签名给出 signature-invalid 中文内联错误', err.includes('签名校验失败'), err);
  shotLog.push(['upd-3-upload-errors', await shot('upd-3-upload-errors')]);
  await evalJs(`document.querySelector('.drawer .btn.btn-ghost')?.click(); 'ok'`); // 取消
  await sleep(250);

  /* 4) 分发向导：五步 + 符合性预览 */
  await goto('/updates?new=1&theme=light');
  await sleep(600);
  check('向导抽屉自动打开', await drawerOpen());
  await evalJs(`document.querySelectorAll('.drawer input[name=pkg]')[0].click(); 'ok'`);
  await sleep(250);
  await clickBtn('下一步', 'document.querySelector(".drawer")');
  await sleep(350);
  // 目标：勾「城西-营业部工作站」（已装邮件，符合）+「高新-综合工作站」（无邮件，不符合）
  const picked = await evalJs(`(() => {
    const n = [];
    for (const lb of document.querySelectorAll('.drawer .check-list label')) {
      if (lb.textContent.includes('FY-C1130') || lb.textContent.includes('FY-D0902')) { lb.querySelector('input').click(); n.push(lb.textContent.trim().slice(0, 12)); }
    }
    return n.join('|'); })()`);
  check('勾选目标终端（含一台不符合）', String(picked).includes('|'), picked);
  await sleep(200);
  const amBefore = await evalJs(`[...document.querySelectorAll('.drawer label')].some(l => l.textContent.includes('允许向未安装该插件的终端分发'))`);
  check('插件分发出现「允许未安装」开关', amBefore);
  await clickBtn('下一步', 'document.querySelector(".drawer")');
  await sleep(300);
  await clickBtn('下一步', 'document.querySelector(".drawer")'); // 维护窗口 → 分批
  await sleep(300);
  await clickBtn('下一步', 'document.querySelector(".drawer")'); // 分批 → 确认
  await sleep(300);
  for (let i = 0; i < 20; i++) {
    if ((await drawerText()).includes('符合性预览')) break;
    await sleep(300);
  }
  const confirmTxt = await drawerText();
  check('确认页出现符合性预览计数', confirmTxt.includes('符合条件') && confirmTxt.includes('不符合'), '');
  check('预览给出中文原因徽标', confirmTxt.includes('未安装该插件'), '无「未安装该插件」原因徽标');
  shotLog.push(['upd-4-wizard-preview', await shot('upd-4-wizard-preview')]);
} catch (e) {
  console.error('[smoke-updates] 异常中断:', e.message);
  checks.push({ name: '(异常中断)', ok: false, detail: e.message });
} finally {
  try { ws.close(); } catch { /* ignore */ }
  proc.kill('SIGKILL');
  await shutdown();
  try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* best effort */ }
}

const failed = checks.filter((c) => !c.ok);
console.log(`[smoke-updates] ${checks.length - failed.length}/${checks.length} 项通过`);
for (const [name, file] of shotLog) console.log(`[smoke-updates] 截图 ${name} → ${file}`);
if (failed.length) process.exit(3);
console.log('[smoke-updates] 全部通过；mock 与 Chrome 已关闭');
