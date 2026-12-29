// API 访问层。契约: license-server/docs/fleet-protocol.md §3。
// - Cookie 会话（fleet_session, HttpOnly）——JS 永远看不到令牌。
// - 401 → 通知路由切到登录视图（保留目标路由）。
// - 429 → 登录锁定，返回结构化错误。
// - 错误体: { "error": { "code", "message" } }。

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.status = status;
    this.code = code || '';
  }
}

const listeners = { unauthorized: [], passwordChangeRequired: [] };
export function onUnauthorized(fn) { listeners.unauthorized.push(fn); }
// 首次运行密码门（契约 §3）：除 POST /api/admin/password 自身外，任何
// 403 password-change-required 都会通知监听者弹出强制改密界面。
export function onPasswordChangeRequired(fn) { listeners.passwordChangeRequired.push(fn); }

async function request(method, path, body, opts = {}) {
  const init = {
    method,
    credentials: 'same-origin',
    headers: {},
    redirect: 'manual',
  };
  if (body !== undefined && !(body instanceof FormData)) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  } else if (body instanceof FormData) {
    init.body = body;
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    throw new ApiError(0, 'network', '无法连接云控服务器，请检查网络与服务器地址。');
  }
  if (res.status === 401) {
    // POST /api/admin/password 的 401 表示"当前密码不正确"，不是会话失效：
    // 不能按未认证处理，否则改密抽屉里敲错当前密码会把操作者踢回登录页。
    if (path.startsWith('/api/admin/password')) {
      throw new ApiError(401, 'invalid-credentials', '当前密码不正确，请重试。');
    }
    // 被拒绝的「登录尝试」同样不是会话失效（§3）：登录接口的 401 若触发
    // 未认证重渲染，会在 catch 把错误写进抽离的旧节点之前就把整个登录视图
    // 重建 —— 操作者输入的账号与内联错误提示都会被清空（真实环境复现：
    // 密码敲错后表单无故清空且无任何提示）。交给调用方按错误码渲染中文提示。
    if (!path.startsWith('/api/admin/login')) {
      for (const fn of listeners.unauthorized) fn(path);
      throw new ApiError(401, 'unauthorized', '登录状态已失效，请重新登录。');
    }
  }
  if (res.status === 429) {
    let code = 'rate-limited', msg = '尝试次数过多，账号已临时锁定，请稍后再试。';
    try { const j = await res.json(); if (j?.error) { code = j.error.code; msg = j.error.message || msg; } } catch { /* keep default */ }
    throw new ApiError(429, code, msg);
  }
  if (res.status === 204) return null;
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json')) { try { data = await res.json(); } catch { data = null; } }
  if (!res.ok) {
    let err = data?.error || {};
    // 防御：契约 §3 之外的历史形状（error 为纯字符串）也能归一化出 message。
    if (typeof err === 'string') err = { message: err };
    // 首改密码门（§3）：优先匹配 error.code；无 code 时退回按 message 识别，
    // 兼容旧实现只回英文文案不回 code 的情况。
    const msgLooksGated = typeof err.message === 'string'
      && /change the bootstrap password|password-change-required/i.test(err.message);
    const gated = res.status === 403 && (err.code === 'password-change-required' || (!err.code && msgLooksGated));
    if (gated && !path.startsWith('/api/admin/password') && !path.startsWith('/api/admin/login')) {
      for (const fn of listeners.passwordChangeRequired) fn();
      // 面向操作者的文案必须是中文：绝不让服务器的英文提示直接冒到页面上。
      throw new ApiError(403, 'password-change-required', '首次登录：请先设置新的管理员密码（至少 10 位），然后重新登录。');
    }
    throw new ApiError(res.status, err.code || `http-${res.status}`, err.message || `请求失败（HTTP ${res.status}）`);
  }
  if (opts.calibrate && data && typeof data === 'object') {
    const st = data.serverTime ?? data.now;
    if (typeof st === 'number') {
      // 延迟加载 util 会有循环依赖风险；此处直接 require util 的 calibrate —— 改为动态注入。
      if (apiHooks.calibrate) apiHooks.calibrate(st);
    }
  }
  return data;
}

// 由 app.js 注入（避免与 util.js 的循环依赖）。
export const apiHooks = { calibrate: null };

export const api = {
  get: (path, opts) => request('GET', path, undefined, opts),
  post: (path, body, opts) => request('POST', path, body, opts),
  put: (path, body, opts) => request('PUT', path, body, opts),
  patch: (path, body, opts) => request('PATCH', path, body, opts),
  del: (path, opts) => request('DELETE', path, undefined, opts),
  postForm: (path, formData, opts) => request('POST', path, formData, opts),
};

export { ApiError };
