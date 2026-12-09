/**
 * Floating monitoring panel for the kiosk window (pure page-script builders + display
 * payload — no Electron import, unit-testable without a window):
 *
 * A small translucent card pinned to the top-left of the kiosk page, rendered in a CLOSED
 * shadow-DOM host at the highest z-index so page CSS cannot restyle, move or cover it.
 * The MAIN process refreshes it every second while it is visible with ONE cheap
 * executeJavaScript ({@link buildMonitorUpdateScript}): the script samples the page
 * (JS heap + DOM node count) and feeds the sample together with the main-process state
 * (run state, page host, limits, reload bookkeeping, zoom factor) into the page renderer.
 * While hidden, no script runs at all. The panel is deliberately omitted from the in-app
 * error page — the error page itself is the status surface while the dashboard is down
 * (its Retry/Exit buttons and countdown); the panel comes back with the next real load.
 *
 * Like the exit overlay, the panel scales itself by 1/zoomFactor so it keeps a constant
 * on-screen size while the page layout zooms.
 */

/** Memory/DOM bar tones: amber at ≥75 % of the limit, red at ≥90 %. */
export const MONITOR_WARN_RATIO = 0.75
export const MONITOR_BAD_RATIO = 0.9

/** Sampling/refresh cadence while the panel is visible. */
export const MONITOR_POLL_MS = 1_000

/** The panel bar colours (Google palette, matching the error page accents). */
export const MONITOR_TONE_COLORS = { ok: '#81c995', warn: '#fbbc04', bad: '#f28b82' } as const
export type MonitorTone = keyof typeof MONITOR_TONE_COLORS

/** Bar tone for a used/limit ratio: ok below 75 %, amber below 90 %, red at or above. */
export function monitorBarTone(used: number | null, limit: number): MonitorTone {
  if (used == null || !Number.isFinite(used) || limit <= 0 || used <= 0) return 'ok'
  const ratio = used / limit
  if (ratio >= MONITOR_BAD_RATIO) return 'bad'
  if (ratio >= MONITOR_WARN_RATIO) return 'warn'
  return 'ok'
}

const MB = 1024 * 1024

/** Everything the panel displays, in both locales. */
export interface MonitorPanelInput {
  /** Kiosk lifecycle state ('running' | 'restarting' | 'stopped'). */
  state: string
  /** Page currently shown; '' when none. Host is displayed, the full URL goes to the tooltip. */
  url: string
  heapLimitMb: number
  nodeLimit: number
  reloadCount: number
  /** Last reload reason as recorded by the shell ('' = never reloaded). */
  lastReloadReason: string
  /** Epoch ms of the last reload; 0 = never. */
  lastReloadAt: number
  /** Effective page zoom factor (1 = 100 %). */
  zoomFactor: number
  /** true → the shown sample is old (the last sampling tick failed). */
  stale: boolean
  /** true → Chinese copy, false → English copy. */
  zh: boolean
  /** Sampling clock (Date.now() in production; injectable for tests). */
  now: number
  /** Last known sample, for the initial render before the first tick lands. */
  heapUsedMb: number | null
  nodes: number | null
}

export interface MonitorPanelPayload {
  labels: {
    title: string
    state: string
    page: string
    memory: string
    nodes: string
    reloads: string
    lastReload: string
    zoom: string
    stale: string
  }
  stateText: string
  /** 'ok' | 'warn' | 'bad' — colours the state value. */
  stateTone: MonitorTone
  host: string
  url: string
  heapLimitMb: number
  nodeLimit: number
  heapMb: number | null
  nodes: number | null
  reloadsText: string
  lastReloadText: string
  zoomText: string
  stale: boolean
  /** 1 / zoomFactor — the panel's self-compensation transform scale. */
  scale: number
}

const WORDS = {
  zh: {
    title: '大屏监控',
    state: '状态',
    page: '页面',
    memory: '内存',
    nodes: 'DOM 节点',
    reloads: '刷新',
    lastReload: '上次刷新',
    zoom: '缩放',
    stale: '数据未更新，显示上次数值',
    running: '运行中',
    restarting: '重启中',
    stopped: '已停止',
    memoryUnit: 'MB',
    justNow: '刚刚',
    agoSuffix: '前',
    minute: '分钟',
    hour: '小时',
    never: '—',
  },
  en: {
    title: 'Kiosk monitor',
    state: 'State',
    page: 'Page',
    memory: 'Memory',
    nodes: 'DOM nodes',
    reloads: 'Reloads',
    lastReload: 'Last reload',
    zoom: 'Zoom',
    stale: 'Stale — last known values',
    running: 'Running',
    restarting: 'Restarting',
    stopped: 'Stopped',
    memoryUnit: 'MB',
    justNow: 'just now',
    agoSuffix: 'ago',
    minute: 'min',
    hour: 'h',
    never: '—',
  },
} as const

const REASONS: Record<string, { zh: string; en: string }> = {
  heap: { zh: '内存阈值', en: 'memory limit' },
  nodes: { zh: 'DOM 上限', en: 'DOM limit' },
  session: { zh: '定时', en: 'scheduled' },
  age: { zh: '定时', en: 'scheduled' },
  crash: { zh: '崩溃', en: 'crash' },
  manual: { zh: '手动', en: 'manual' },
}

/** Human-readable reload reason; unknown reasons are shown raw, '' becomes '—'. */
export function monitorReasonText(reason: string, zh: boolean): string {
  if (!reason) return zh ? WORDS.zh.never : WORDS.en.never
  const mapped = REASONS[reason]
  if (mapped) return zh ? mapped.zh : mapped.en
  return reason
}

/** Time since the last reload, human-readable ("5 min ago" / "5 分钟前"). */
export function monitorSinceText(lastReloadAt: number, now: number, zh: boolean): string {
  const w = zh ? WORDS.zh : WORDS.en
  if (lastReloadAt <= 0 || now < lastReloadAt) return w.never
  const seconds = Math.max(0, Math.round((now - lastReloadAt) / 1000))
  if (seconds < 60) return w.justNow
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return zh ? `${minutes} ${w.minute}${w.agoSuffix}` : `${minutes} min ${w.agoSuffix}`
  const hours = Math.floor(minutes / 60)
  return zh ? `${hours} ${w.hour}${w.agoSuffix}` : `${hours} ${w.hour} ${w.agoSuffix}`
}

/**
 * Build the display payload the panel scripts embed. Pure — the locale, threshold colour
 * picks and relative times are all resolved HERE so the page side only renders strings.
 */
export function buildMonitorPayload(input: MonitorPanelInput): MonitorPanelPayload {
  const zh = input.zh
  const w = zh ? WORDS.zh : WORDS.en
  const stateText = input.state === 'running' ? w.running : input.state === 'restarting' ? w.restarting : w.stopped
  const host = hostOf(input.url)
  const reason = monitorReasonText(input.lastReloadReason, zh)
  const reloadsText = input.reloadCount > 0 && input.lastReloadReason
    ? `${input.reloadCount} · ${reason}`
    : String(input.reloadCount)
  return {
    labels: {
      title: w.title,
      state: w.state,
      page: w.page,
      memory: w.memory,
      nodes: w.nodes,
      reloads: w.reloads,
      lastReload: w.lastReload,
      zoom: w.zoom,
      stale: w.stale,
    },
    stateText,
    stateTone: input.state === 'running' ? 'ok' : input.state === 'restarting' ? 'warn' : 'bad',
    host,
    url: input.url,
    heapLimitMb: input.heapLimitMb,
    nodeLimit: input.nodeLimit,
    heapMb: input.heapUsedMb,
    nodes: input.nodes,
    reloadsText,
    lastReloadText: monitorSinceText(input.lastReloadAt, input.now, zh),
    zoomText: `${Math.round(input.zoomFactor * 100)}%`,
    stale: input.stale,
    // Compensate in BOTH directions so the panel keeps a constant on-screen size while
    // the page layout zooms (page at 50 % → panel scale 2, page at 200 % → panel scale 0.5).
    scale: Math.abs(input.zoomFactor - 1) > 0.001 ? Math.round((1 / input.zoomFactor) * 10_000) / 10_000 : 1,
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** Shared renderer source: updates value texts, bars and the stale chip from a payload. */
const RENDER_SOURCE = `
  var fmt = function (n) { return String(Math.round(n)).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ','); };
  var setBar = function (bar, fill, used, limit) {
    var ratio = (used != null && limit > 0) ? Math.min(1, used / limit) : 0;
    var pct = Math.round(ratio * 100);
    fill.style.width = pct + '%';
    var tone = 'ok';
    if (used != null && limit > 0) {
      var r = used / limit;
      tone = r >= ${MONITOR_BAD_RATIO} ? 'bad' : (r >= ${MONITOR_WARN_RATIO} ? 'warn' : 'ok');
    }
    fill.style.background = tone === 'bad' ? '#f28b82' : (tone === 'warn' ? '#fbbc04' : '#81c995');
    bar.style.display = limit > 0 ? '' : 'none';
  };
  window.__fengyuKioskMonitorUpdate = function (p) {
    if (!p || typeof p !== 'object') return;
    window.__fengyuKioskMonitorState = p;
    refs.stateValue.textContent = p.stateText;
    refs.stateValue.style.color = p.stateTone === 'ok' ? '#81c995' : (p.stateTone === 'warn' ? '#fbbc04' : '#f28b82');
    refs.pageValue.textContent = p.host || '—';
    refs.pageValue.title = p.url || '';
    refs.memoryValue.textContent = (p.heapMb != null)
      ? fmt(p.heapMb) + ' / ' + fmt(p.heapLimitMb) + ' MB'
      : '—';
    setBar(refs.memoryBar, refs.memoryFill, p.heapMb, p.heapLimitMb);
    refs.nodesValue.textContent = (p.nodes != null)
      ? fmt(p.nodes) + ' / ' + fmt(p.nodeLimit)
      : '—';
    setBar(refs.nodesBar, refs.nodesFill, p.nodes, p.nodeLimit);
    refs.reloadsValue.textContent = p.reloadsText;
    refs.lastReloadValue.textContent = p.lastReloadText;
    refs.zoomValue.textContent = p.zoomText;
    refs.staleRow.style.display = p.stale ? '' : 'none';
    if (p.scale && p.scale > 0.001) {
      host.style.transform = p.scale > 0.999 ? '' : 'scale(' + p.scale + ')';
    }
  };
`

/**
 * The panel skeleton, injected once per document when the panel is shown. The labels ride
 * in with the (initial) payload; later ticks only push fresh values through
 * {@link buildMonitorUpdateScript}. `window.__fengyuKioskMonitorState` mirrors the last
 * payload into the page world so automated runs can assert on the panel contents without
 * reaching into the closed shadow root (same trust level as `__fengyuKioskAction`).
 */
export function buildMonitorPanelScript(payload: MonitorPanelPayload): string {
  return `(function () {
  if (window.__fengyuKioskMonitorHost) return;
  window.__fengyuKioskMonitorHost = true;
  var host = document.createElement('div');
  host.id = 'fengyu-kiosk-monitor-host';
  document.documentElement.appendChild(host);
  var shadow = host.attachShadow({ mode: 'closed' });
  var style = document.createElement('style');
  style.textContent = [
    ':host{all:initial}',
    ':host{position:fixed;top:12px;left:12px;z-index:2147483647;pointer-events:none;'
      + 'transform-origin:top left;'
      + 'font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
    '#fengyu-kiosk-monitor-card{background:rgba(17,24,39,.78);color:#e8eaed;border-radius:10px;'
      + 'padding:10px 12px;min-width:220px;max-width:340px;font-size:12px;line-height:1.55;'
      + 'box-shadow:0 2px 10px rgba(0,0,0,.35)}',
    '#fengyu-kiosk-monitor-title{font-weight:600;font-size:12px;margin-bottom:6px;color:#e8eaed}',
    '.fkm-row{display:flex;justify-content:space-between;gap:14px;min-width:0}',
    '.fkm-label{color:#9aa0a6;flex:0 0 auto}',
    '.fkm-value{margin-left:auto;text-align:right;font-variant-numeric:tabular-nums;'
      + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px}',
    '.fkm-bar{height:3px;border-radius:2px;background:rgba(255,255,255,.18);margin:3px 0 6px}',
    '.fkm-bar > div{height:100%;border-radius:2px;width:0%}',
    '#fengyu-kiosk-monitor-stale{color:#fbbc04;font-size:11px;margin-top:4px;display:none}',
  ].join('\\n');
  shadow.appendChild(style);
  var card = document.createElement('div');
  card.id = 'fengyu-kiosk-monitor-card';
  var title = document.createElement('div');
  title.id = 'fengyu-kiosk-monitor-title';
  title.textContent = ${JSON.stringify(payload.labels.title)};
  card.appendChild(title);
  var row = function (labelText, id) {
    var r = document.createElement('div');
    r.className = 'fkm-row';
    var l = document.createElement('span');
    l.className = 'fkm-label';
    l.textContent = labelText;
    var v = document.createElement('span');
    v.className = 'fkm-value';
    if (id) v.id = id;
    r.appendChild(l);
    r.appendChild(v);
    card.appendChild(r);
    return v;
  };
  var bar = function (id) {
    var b = document.createElement('div');
    b.className = 'fkm-bar';
    if (id) b.id = id;
    var fill = document.createElement('div');
    b.appendChild(fill);
    card.appendChild(b);
    return { bar: b, fill: fill };
  };
  var refs = {
    stateValue: row(${JSON.stringify(payload.labels.state)}),
    pageValue: row(${JSON.stringify(payload.labels.page)}, 'fengyu-kiosk-monitor-page'),
  };
  refs.memoryValue = row(${JSON.stringify(payload.labels.memory)});
  var memory = bar('fengyu-kiosk-monitor-memory-bar');
  refs.memoryBar = memory.bar; refs.memoryFill = memory.fill;
  refs.nodesValue = row(${JSON.stringify(payload.labels.nodes)});
  var nodes = bar('fengyu-kiosk-monitor-nodes-bar');
  refs.nodesBar = nodes.bar; refs.nodesFill = nodes.fill;
  refs.reloadsValue = row(${JSON.stringify(payload.labels.reloads)});
  refs.lastReloadValue = row(${JSON.stringify(payload.labels.lastReload)});
  refs.zoomValue = row(${JSON.stringify(payload.labels.zoom)});
  refs.staleRow = document.createElement('div');
  refs.staleRow.id = 'fengyu-kiosk-monitor-stale';
  refs.staleRow.textContent = ${JSON.stringify(payload.labels.stale)};
  card.appendChild(refs.staleRow);
  shadow.appendChild(card);
  ${RENDER_SOURCE}
  window.__fengyuKioskMonitorUpdate(${JSON.stringify(payload)});
})();`
}

/**
 * The ONE script per second while the panel is visible: samples the page and immediately
 * re-renders the panel with the fresh sample merged into the main-process payload.
 * Returns the raw sample so the main process keeps the last known values (for the stale
 * marker and the kiosk_status fields). Heap fallback note: when the page does not expose
 * `performance.memory` the panel shows '—' — the guard's own sampling has its separate
 * renderer-process fallback, and the panel never spends a second script on it.
 */
export function buildMonitorUpdateScript(payload: MonitorPanelPayload): string {
  return `(function () {
  var p = ${JSON.stringify(payload)};
  var heap = null;
  var nodes = 0;
  try {
    if (window.performance && performance.memory && Number.isFinite(performance.memory.usedJSHeapSize)) {
      heap = performance.memory.usedJSHeapSize;
    }
  } catch (e) { heap = null; }
  try { nodes = document.querySelectorAll('*').length; } catch (e) { nodes = 0; }
  if (typeof window.__fengyuKioskMonitorUpdate === 'function') {
    var merged = {};
    for (var k in p) merged[k] = p[k];
    merged.heapMb = heap == null ? null : heap / ${MB};
    merged.nodes = nodes;
    window.__fengyuKioskMonitorUpdate(merged);
  }
  return { heap: heap, nodes: nodes };
})();`
}

/** Remove the panel from the current document (monitor toggled off). */
export const MONITOR_REMOVE_SCRIPT
  = `(function () {
  var host = document.getElementById('fengyu-kiosk-monitor-host');
  if (host) host.remove();
  window.__fengyuKioskMonitorHost = false;
  window.__fengyuKioskMonitorState = null;
})();`
