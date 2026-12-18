/*
 * Web Kiosk plugin UI — the page half of the `webkiosk.ui` injection owned by the
 * fan.summer.webkiosk plugin worker (the desktop shell only carries it; this file owns the
 * behaviour). Injected into the kiosk page's MAIN world on every real page load, so every
 * step below must be idempotent per document and must survive re-installation with a NEW
 * config (a settings change re-runs this script with a different `CFG.version`).
 *
 * Three features, one script (they share the event listeners and the locale):
 *
 *  - MONITORING PANEL — a translucent card in a CLOSED shadow root pinned top-left, scaled
 *    by 1/zoomFactor to a constant on-screen size. Toggled with Ctrl/Cmd + Alt + M (handled
 *    HERE, no longer by the shell); the on/off state persists in the page's localStorage
 *    under CFG.monitorKey so it survives reloads and restarts. Refreshed every second ONLY
 *    while visible — while hidden there is no timer at all. Numbers come from page-side
 *    sampling (performance.memory, document node count) plus the limits/reload info baked
 *    into CFG and the live `fengyu:kiosk` events; unavailable numbers render as "—".
 *
 *  - ZOOM BADGE — a "110 %" pill below the shell's exit overlay (top-right), shown on every
 *    live `fengyu:kiosk` zoom event and faded after ~1.5 s.
 *
 *  - AUTO-ENTER STEPS — CFG.enter.steps drive the kiosk back to its presentation state
 *    after a guard reload, crash relaunch or re-login: on every load and SPA navigation the
 *    script walks the steps in order (wait waitMs, click the first visible match); a
 *    required step whose selector never appears within 15 s aborts the run. An SPA navigation
 *    restarts the walk only when the URL actually moved away from what the last run already
 *    handled, capped at 5 auto-restarts per page load (only an explicit retry re-runs after
 *    that) so a sticky SPA tab can never click-loop. Selectors are
 *    used ONLY through querySelector and are embedded as JSON literals — page contents are
 *    never recorded. The run result is published as window.__fengyuKioskEnterResult
 *    ({state, step, reason}) for the worker to surface in `status`, and
 *    window.__fengyuKioskUiRetryEnter() re-runs the steps on demand (kiosk_eval).
 *
 * The assembler replaces the single token below with the JSON config literal:
 *   __FENGYU_UI_CONFIG__
 */
(function () {
  var CFG = __FENGYU_UI_CONFIG__;
  if (window.__fengyuKioskUiVersion === CFG.version) return; // same config already installed
  // A previous install of THIS script (older fingerprint) may still hold timers/hosts.
  if (typeof window.__fengyuKioskUiDispose === 'function') window.__fengyuKioskUiDispose();
  window.__fengyuKioskUiVersion = CFG.version;

  // ── install-scoped teardown bookkeeping ─────────────────────────────────────
  // Every listener this install registers goes through on() so the dispose hook can remove
  // the whole set (a re-install with a new config must leave exactly ONE live listener set,
  // not N). disposed flips true in dispose and is re-checked at the top of every handler so
  // a late event can never re-arm timers or touch a dead install.
  var listeners = [];
  var disposed = false;
  function on(target, type, fn, capture) {
    target.addEventListener(type, fn, capture === true);
    listeners.push({ target: target, type: type, fn: fn, capture: capture === true });
  }
  function removeAllListeners() {
    for (var i = 0; i < listeners.length; i++) {
      var entry = listeners[i];
      try { entry.target.removeEventListener(entry.type, entry.fn, entry.capture); } catch (e) { /* target gone */ }
    }
    listeners = [];
  }

  // ── locale ──────────────────────────────────────────────────────────────────
  var zh = /^zh/i.test((navigator && navigator.language) || 'en');
  var W = zh
    ? {
        title: '大屏监控', state: '状态', page: '页面', memory: '内存', nodes: 'DOM 节点',
        reloads: '刷新', lastReload: '上次刷新', zoom: '缩放',
        stale: '数据未更新，显示上次数值',
        running: '运行中', restarting: '重启中', stopped: '已停止',
        justNow: '刚刚', agoSuffix: '前', minute: '分钟', hour: '小时',
        waitLogin: '等待自动登录完成', selectorMiss: '15 秒内未找到元素',
      }
    : {
        title: 'Kiosk monitor', state: 'State', page: 'Page', memory: 'Memory', nodes: 'DOM nodes',
        reloads: 'Reloads', lastReload: 'Last reload', zoom: 'Zoom',
        stale: 'Stale — last known values',
        running: 'Running', restarting: 'Restarting', stopped: 'Stopped',
        justNow: 'just now', agoSuffix: 'ago', minute: 'min', hour: 'h',
        waitLogin: 'waiting for automatic login', selectorMiss: 'element not found within 15 s',
      };
  var REASONS = zh
    ? { heap: '内存阈值', nodes: 'DOM 上限', session: '定时', age: '定时', crash: '崩溃', manual: '手动' }
    : { heap: 'memory limit', nodes: 'DOM limit', session: 'scheduled', age: 'scheduled', crash: 'crash', manual: 'manual' };

  // ── small helpers (no framework assumptions; untrusted data never meets innerHTML) ──
  var MB = 1024 * 1024;
  var WARN_RATIO = 0.75;
  var BAD_RATIO = 0.9;
  var COLOR = { ok: '#81c995', warn: '#fbbc04', bad: '#f28b82' };

  function num(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }
  function fmt(n) {
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function hostOf(url) {
    try { return new URL(url).host || url; } catch (e) { return url; }
  }
  function reasonText(reason) {
    if (!reason) return '—';
    return REASONS[reason] || reason;
  }
  function sinceText(at) {
    if (!at || at <= 0) return '—';
    var seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (seconds < 60) return W.justNow;
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return zh ? minutes + ' ' + W.minute + W.agoSuffix : minutes + ' min ' + W.agoSuffix;
    var hours = Math.floor(minutes / 60);
    return zh ? hours + ' ' + W.hour + W.agoSuffix : hours + ' ' + W.hour + ' ' + W.agoSuffix;
  }
  function scaleFor(factor) {
    var scale = Math.abs(factor - 1) > 0.001 ? Math.round((1 / factor) * 10000) / 10000 : 1;
    return scale > 0.999 ? '' : 'scale(' + scale + ')';
  }
  function matches(pattern, url) {
    if (!pattern) return false;
    try { return new RegExp(pattern).test(url); } catch (e) { return false; }
  }
  function currentUrl() {
    try { return location.href; } catch (e) { return ''; }
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // ── state seeded from the baked config + the replay of events we missed ─────
  var RELOAD_KEY = 'webkiosk.ui.reloads';
  var state = {
    kioskState: 'running',
    zoomFactor: Math.max(num(CFG.zoomFactor, 1), 0.01),
    heapMb: null,
    nodes: null,
    stale: false,
    reload: null, // { count, reason, at } — seeded below
  };
  function seedReloads() {
    var baked = {
      count: Math.max(0, Math.round(num(CFG.reloadCount, 0))),
      reason: typeof CFG.lastReloadReason === 'string' ? CFG.lastReloadReason : '',
      at: Math.max(0, Math.round(num(CFG.lastReloadAt, 0))),
    };
    var stored = null;
    try { stored = JSON.parse(sessionStorage.getItem(RELOAD_KEY)); } catch (e) { stored = null; }
    if (stored && typeof stored.count === 'number' && stored.count >= baked.count) {
      state.reload = stored;
    } else {
      state.reload = baked;
    }
    try { sessionStorage.setItem(RELOAD_KEY, JSON.stringify(state.reload)); } catch (e) { /* best effort */ }
  }
  function noteReload(reason) {
    state.reload = {
      count: (state.reload ? state.reload.count : 0) + 1,
      reason: typeof reason === 'string' ? reason : '',
      at: Date.now(),
    };
    try { sessionStorage.setItem(RELOAD_KEY, JSON.stringify(state.reload)); } catch (e) { /* best effort */ }
    if (refs.reloadsValue) renderPanel();
  }
  seedReloads();
  try {
    var replay = window.__fengyuKioskEvents || [];
    for (var i = 0; i < replay.length; i++) {
      var ev = replay[i];
      if (ev && ev.type === 'zoom') state.zoomFactor = Math.max(num(ev.detail && ev.detail.factor, state.zoomFactor), 0.01);
      else if (ev && ev.type === 'state' && ev.detail && ev.detail.state) state.kioskState = ev.detail.state;
    }
  } catch (e) { /* replay is best-effort */ }

  // ── monitoring panel (closed shadow root, hidden by default) ────────────────
  var HOST_ID = 'webkiosk-ui-host';
  var BADGE_ID = 'webkiosk-ui-badge';
  var host = document.getElementById(HOST_ID);
  if (host) host.remove();
  var badgeHost = document.getElementById(BADGE_ID);
  if (badgeHost) badgeHost.remove();

  host = document.createElement('div');
  host.id = HOST_ID;
  document.documentElement.appendChild(host);
  var shadow = host.attachShadow({ mode: 'closed' });
  var style = el('style');
  style.textContent = [
    ':host{all:initial}',
    ':host{position:fixed;top:12px;left:12px;z-index:2147483647;pointer-events:none;',
      'transform-origin:top left;',
      'font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
    '#webkiosk-ui-card{background:rgba(17,24,39,.78);color:#e8eaed;border-radius:10px;',
      'padding:10px 12px;min-width:220px;max-width:340px;font-size:12px;line-height:1.55;',
      'box-shadow:0 2px 10px rgba(0,0,0,.35)}',
    '#webkiosk-ui-title{font-weight:600;font-size:12px;margin-bottom:6px;color:#e8eaed}',
    '.wku-row{display:flex;justify-content:space-between;gap:14px;min-width:0}',
    '.wku-label{color:#9aa0a6;flex:0 0 auto}',
    '.wku-value{margin-left:auto;text-align:right;font-variant-numeric:tabular-nums;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px}',
    '.wku-bar{height:3px;border-radius:2px;background:rgba(255,255,255,.18);margin:3px 0 6px}',
    '.wku-bar > div{height:100%;border-radius:2px;width:0%}',
    '#webkiosk-ui-stale{color:#fbbc04;font-size:11px;margin-top:4px;display:none}',
  ].join('\n');
  shadow.appendChild(style);
  var card = el('div');
  card.id = 'webkiosk-ui-card';
  var title = el('div');
  title.id = 'webkiosk-ui-title';
  title.textContent = W.title;
  card.appendChild(title);

  function row(labelText) {
    var line = el('div', 'wku-row');
    line.appendChild(el('span', 'wku-label', labelText));
    var value = el('span', 'wku-value');
    line.appendChild(value);
    card.appendChild(line);
    return value;
  }
  function bar() {
    var b = el('div', 'wku-bar');
    var fill = el('div');
    b.appendChild(fill);
    card.appendChild(b);
    return { bar: b, fill: fill };
  }
  var refs = {
    stateValue: row(W.state),
    pageValue: row(W.page),
    memoryValue: row(W.memory),
  };
  var memoryBar = bar();
  var nodesBar = bar();
  refs.nodesValue = row(W.nodes);
  refs.reloadsValue = row(W.reloads);
  refs.lastReloadValue = row(W.lastReload);
  refs.zoomValue = row(W.zoom);
  var staleChip = el('div');
  staleChip.id = 'webkiosk-ui-stale';
  staleChip.textContent = W.stale;
  card.appendChild(staleChip);
  shadow.appendChild(card);

  function applyBar(pair, used, limit) {
    var has = used != null && limit > 0;
    var ratio = has ? Math.min(1, used / limit) : 0;
    pair.bar.style.display = limit > 0 ? '' : 'none';
    pair.fill.style.width = Math.round(ratio * 100) + '%';
    var tone = COLOR.ok;
    if (has) tone = ratio >= BAD_RATIO ? COLOR.bad : ratio >= WARN_RATIO ? COLOR.warn : COLOR.ok;
    pair.fill.style.background = tone;
  }
  function renderPanel() {
    refs.stateValue.textContent = state.kioskState === 'running' ? W.running
      : state.kioskState === 'restarting' ? W.restarting : W.stopped;
    refs.stateValue.style.color = state.kioskState === 'running' ? COLOR.ok
      : state.kioskState === 'restarting' ? COLOR.warn : COLOR.bad;
    var url = currentUrl();
    refs.pageValue.textContent = hostOf(url) || '—';
    refs.pageValue.title = url;
    refs.memoryValue.textContent = state.heapMb != null
      ? fmt(state.heapMb) + ' / ' + fmt(num(CFG.heapLimitMb, 0)) + ' MB' : '—';
    applyBar(memoryBar, state.heapMb, num(CFG.heapLimitMb, 0));
    refs.nodesValue.textContent = state.nodes != null
      ? fmt(state.nodes) + ' / ' + fmt(num(CFG.nodeLimit, 0)) : '—';
    applyBar(nodesBar, state.nodes, num(CFG.nodeLimit, 0));
    var count = state.reload ? state.reload.count : 0;
    var reason = state.reload ? state.reload.reason : '';
    refs.reloadsValue.textContent = count > 0 && reason ? count + ' · ' + reasonText(reason) : String(count);
    refs.lastReloadValue.textContent = sinceText(state.reload ? state.reload.at : 0);
    refs.zoomValue.textContent = Math.round(state.zoomFactor * 100) + '%';
    staleChip.style.display = state.stale ? '' : 'none';
    var transform = scaleFor(state.zoomFactor);
    host.style.transformOrigin = 'top left';
    host.style.transform = transform;
    syncMirror();
  }
  // Page-global mirror of the closed-shadow UI (the shell's chrome exposes the same trust
  // level through __fengyuKioskAction) so automated runs can assert without reaching in.
  function syncMirror() {
    try {
      window.__fengyuKioskUiPanel = { visible: panelVisible(), text: String(card.textContent) };
    } catch (e) { /* a dying document cannot mirror */ }
  }

  // Sampling runs ONLY while the panel is visible (no timers when hidden).
  var sampleTimer = null;
  function sample() {
    var heapOk = true;
    var nodesOk = true;
    var heap = null;
    var nodes = null;
    try {
      if (window.performance && performance.memory && Number.isFinite(performance.memory.usedJSHeapSize)) {
        heap = performance.memory.usedJSHeapSize / MB;
      }
    } catch (e) { heapOk = false; }
    try { nodes = document.querySelectorAll('*').length; } catch (e) { nodesOk = false; }
    state.heapMb = heap == null ? null : Math.max(0, Math.round(heap));
    state.nodes = nodes == null ? null : Math.max(0, nodes);
    state.stale = !heapOk && !nodesOk;
    renderPanel();
  }
  function setPanelVisible(visible) {
    host.style.display = visible ? '' : 'none';
    if (sampleTimer !== null) { clearInterval(sampleTimer); sampleTimer = null; }
    if (visible) {
      sample();
      sampleTimer = setInterval(sample, 1000);
    }
    syncMirror();
  }
  function panelVisible() {
    return host.style.display !== 'none';
  }
  function readVisibleFlag() {
    try { return localStorage.getItem(CFG.monitorKey) === '1'; } catch (e) { return false; }
  }
  function writeVisibleFlag(visible) {
    try { localStorage.setItem(CFG.monitorKey, visible ? '1' : '0'); } catch (e) { /* best effort */ }
  }
  on(window, 'keydown', function (e) {
    if (disposed) return;
    if (!(e.ctrlKey || e.metaKey) || !e.altKey) return;
    if (!(e.key === 'm' || e.key === 'M')) return;
    e.preventDefault();
    var next = !panelVisible();
    writeVisibleFlag(next);
    setPanelVisible(next);
  }, true);

  // ── zoom badge (top-right, below the shell's exit overlay) ──────────────────
  badgeHost = document.createElement('div');
  badgeHost.id = BADGE_ID;
  document.documentElement.appendChild(badgeHost);
  var badgeShadow = badgeHost.attachShadow({ mode: 'closed' });
  var badgeStyle = el('style');
  badgeStyle.textContent = [
    ':host{all:initial}',
    ':host{position:fixed;top:64px;right:12px;z-index:2147483647;pointer-events:none;',
      'transform-origin:top right;display:none;',
      'font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
    '#webkiosk-ui-badge-pill{background:rgba(17,24,39,.78);color:#e8eaed;border-radius:999px;',
      'padding:4px 12px;font-size:12px;line-height:1.4;box-shadow:0 2px 10px rgba(0,0,0,.35);',
      'font-variant-numeric:tabular-nums;opacity:1;transition:opacity .4s ease}',
    '#webkiosk-ui-badge-pill.fade{opacity:0}',
  ].join('\n');
  badgeShadow.appendChild(badgeStyle);
  var pill = el('div');
  pill.id = 'webkiosk-ui-badge-pill';
  badgeShadow.appendChild(pill);
  try { window.__fengyuKioskUiBadge = { visible: false, text: '' }; } catch (e) { /* mirror only */ }
  var badgeTimer = null;
  function showZoomBadge() {
    pill.textContent = Math.round(state.zoomFactor * 100) + '%';
    pill.classList.remove('fade');
    badgeHost.style.display = '';
    badgeHost.style.transformOrigin = 'top right';
    badgeHost.style.transform = scaleFor(state.zoomFactor);
    try { window.__fengyuKioskUiBadge = { visible: true, text: String(pill.textContent) }; } catch (e) { /* mirror only */ }
    if (badgeTimer !== null) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(function () {
      badgeTimer = null;
      pill.classList.add('fade');
      // keep the pill mounted through the fade, then hide it
      badgeTimer = setTimeout(function () {
        badgeTimer = null;
        badgeHost.style.display = 'none';
        try { window.__fengyuKioskUiBadge = { visible: false, text: String(pill.textContent) }; } catch (e) { /* mirror only */ }
      }, 400);
    }, 1500);
  }

  // ── live event channel ──────────────────────────────────────────────────────
  on(window, 'fengyu:kiosk', function (e) {
    if (disposed) return;
    var detail = e && e.detail;
    if (!detail || !detail.type) return;
    if (detail.type === 'zoom') {
      state.zoomFactor = Math.max(num(detail.factor, state.zoomFactor), 0.01);
      showZoomBadge();
      if (panelVisible()) renderPanel();
    } else if (detail.type === 'reload') {
      noteReload(typeof detail.reason === 'string' ? detail.reason : '');
    } else if (detail.type === 'state' && detail.state) {
      state.kioskState = detail.state;
      if (panelVisible()) renderPanel();
    }
  });

  // ── auto-enter steps ────────────────────────────────────────────────────────
  var enter = CFG.enter || {};
  var steps = Array.isArray(enter.steps) ? enter.steps : [];
  var APPEAR_MS = Math.max(1000, num(enter.appearanceTimeoutMs, 15000));
  var POLL_MS = Math.max(50, num(enter.pollMs, 250));
  // Hard cap on SPA-navigation restarts per page load: a dashboard whose step clicks keep
  // pushing NEW routes would otherwise restart forever (click → navigation → re-run). After
  // the cap only an explicit retry (window.__fengyuKioskUiRetryEnter) runs the steps again.
  var MAX_AUTO_RESTARTS = 5;
  var run = {
    token: 0, pollTimer: null, waitTimer: null, navTimer: null,
    // URL the current/last run started on and the URL it settled on — the navigation
    // handler restarts only when the URL moved away from BOTH (a click that re-pushes the
    // URL the walk already handled must not restart the walk).
    startUrl: '',
    endUrl: '',
    autoRestarts: 0,
  };

  function report(newState, step, reason) {
    try {
      window.__fengyuKioskEnterResult = { state: newState, step: step, reason: reason || '' };
    } catch (e) { /* a dying document cannot report */ }
    if (newState === 'done' || newState === 'failed' || newState === 'not-run') {
      // Remember where this run ENDED: the SPA-navigation handler compares against it.
      run.endUrl = currentUrl();
    }
  }
  function cancelRun() {
    run.token += 1;
    if (run.pollTimer !== null) { clearInterval(run.pollTimer); run.pollTimer = null; }
    if (run.waitTimer !== null) { clearTimeout(run.waitTimer); run.waitTimer = null; }
  }
  function onLoginPage() {
    var login = CFG.login || {};
    return login.enabled === true && matches(login.urlPattern, currentUrl());
  }
  function doneReached() {
    return typeof enter.doneUrlPattern === 'string' && enter.doneUrlPattern
      && matches(enter.doneUrlPattern, currentUrl());
  }
  function visibleElement(selector) {
    var target = null;
    try { target = document.querySelector(selector); } catch (e) { return null; }
    if (!target) return null;
    var rect = null;
    try { rect = target.getBoundingClientRect(); } catch (e) { return null; }
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    try {
      var styleNow = window.getComputedStyle(target);
      if (styleNow && (styleNow.visibility === 'hidden' || styleNow.display === 'none')) return null;
    } catch (e) { /* keep the element */ }
    return target;
  }
  function click(target) {
    var opts = { bubbles: true, cancelable: true, view: window };
    try {
      target.dispatchEvent(new MouseEvent('mousedown', opts));
      target.dispatchEvent(new MouseEvent('mouseup', opts));
      target.dispatchEvent(new MouseEvent('click', opts));
    } catch (e) { /* the element may have gone mid-click */ }
  }
  function walk(index, token) {
    if (token !== run.token) return;
    if (doneReached()) { report('done', -1, ''); return; }
    if (index >= steps.length) { report('done', -1, ''); return; }
    var step = steps[index] || {};
    var waitMs = Math.max(0, Math.min(60000, num(step.waitMs, 500)));
    report('running', index, '');
    run.waitTimer = setTimeout(function () {
      run.waitTimer = null;
      if (token !== run.token) return;
      var deadline = Date.now() + APPEAR_MS;
      run.pollTimer = setInterval(function () {
        if (token !== run.token) { clearInterval(run.pollTimer); run.pollTimer = null; return; }
        var target = visibleElement(step.selector);
        if (target) {
          clearInterval(run.pollTimer);
          run.pollTimer = null;
          click(target);
          walk(index + 1, token);
        } else if (Date.now() >= deadline) {
          clearInterval(run.pollTimer);
          run.pollTimer = null;
          if (step.required === true) {
            cancelRun(); // abort the run for this load
            report('failed', index, W.selectorMiss);
          } else {
            walk(index + 1, token);
          }
        }
      }, POLL_MS);
    }, waitMs);
  }
  function startRun(trigger) {
    cancelRun();
    if (steps.length === 0) { report('not-run', -1, ''); return; }
    if (onLoginPage()) { report('not-run', -1, W.waitLogin); return; }
    if (doneReached()) { report('done', -1, ''); return; }
    var token = ++run.token;
    run.startUrl = currentUrl();
    report('running', -1, trigger === 'manual' ? 'manual' : '');
    walk(0, token);
  }
  // The one seam the worker's kiosk_eval uses to re-run the steps without a reload.
  window.__fengyuKioskUiRetryEnter = function () { startRun('manual'); };

  // SPA navigation detection: wrapped history methods + popstate/hashchange, all idempotent
  // (the wrap survives re-installation because it calls the CURRENT handler through a global).
  // A navigation restarts the walk ONLY for a real URL move: if the navigation's URL equals
  // the URL the last run started on (an SPA tab whose click re-pushes its own route) or the
  // URL the last run settled on (the walk's own click already landed here), restarting would
  // re-click the same step forever — the click → navigation → re-run → click loop.
  window.__fengyuKioskUiUrlChanged = function () {
    if (run.navTimer !== null) clearTimeout(run.navTimer);
    run.navTimer = setTimeout(function () {
      run.navTimer = null;
      var url = currentUrl();
      if (url === run.startUrl || url === run.endUrl) return;
      if (run.autoRestarts >= MAX_AUTO_RESTARTS) return; // capped; only an explicit retry works
      run.autoRestarts += 1;
      startRun('navigation');
    }, 250);
  };
  ['pushState', 'replaceState'].forEach(function (name) {
    var orig = history[name];
    if (typeof orig !== 'function' || orig.__fengyuKioskUiWrapped) return;
    var wrapped = function () {
      var out = orig.apply(this, arguments);
      if (typeof window.__fengyuKioskUiUrlChanged === 'function') window.__fengyuKioskUiUrlChanged();
      return out;
    };
    wrapped.__fengyuKioskUiWrapped = true;
    history[name] = wrapped;
  });
  on(window, 'popstate', function () {
    if (disposed) return;
    window.__fengyuKioskUiUrlChanged();
  });
  on(window, 'hashchange', function () {
    if (disposed) return;
    window.__fengyuKioskUiUrlChanged();
  });

  // ── dispose hook (a re-install with a new config tears the old one down) ────
  window.__fengyuKioskUiDispose = function () {
    disposed = true; // late events hitting this closure's handlers become no-ops
    cancelRun();
    if (run.navTimer !== null) { clearTimeout(run.navTimer); run.navTimer = null; }
    if (sampleTimer !== null) { clearInterval(sampleTimer); sampleTimer = null; }
    if (badgeTimer !== null) { clearTimeout(badgeTimer); badgeTimer = null; }
    removeAllListeners();
    if (host.parentNode) host.parentNode.removeChild(host);
    if (badgeHost.parentNode) badgeHost.parentNode.removeChild(badgeHost);
  };

  // ── boot ────────────────────────────────────────────────────────────────────
  setPanelVisible(readVisibleFlag());
  // This script's own installation IS the "page loaded" signal (the shell runs injections
  // after the load event of every real page, including after guard reloads and relaunches).
  startRun('load');
})();
