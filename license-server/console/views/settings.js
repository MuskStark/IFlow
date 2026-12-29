// 默认设置（全局文档）— GET/PUT /api/admin/settings/defaults
// 分组级默认值不在契约内 → 分组栏只读提示「分组级默认值将在后续版本提供」。
import { h, icon, pill, modchip, modName, fmtNum, relPast, fmtDateTime, now } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, panelH, noteStrip, toast, openDrawer } from '../components.js';
import { editorFor, settingsLabel } from './terminal-detail.js';

export const title = '默认设置';

// Only keys the TERMINAL actually applies (FleetDefaults platform vocabulary). lang/
// theme/channel/autoUpdate were offered before but every terminal acked them
// unknown-key — offering them again would be dead UI.
const PLATFORM_KEYS = [
  ['logLevel', 'INFO'],
  ['checkIntervalSeconds', 3600],
  ['autoStart', true],
];
const WEBBOARD_KEYS = [
  ['url', 'https://'],
  ['memLimit', 2560],
  ['domLimit', 5000],
  ['refreshMin', 15],
  ['autoRestart', true],
  ['loginUser', ''],
  ['loginPwd', ''],
  ['steps', ['打开浏览器', '进入全屏', '等待登录完成']],
  ['allowZoom', '关（固定 100%）'],
  ['showExitButton', false],
];
const WEBBOARD_ID = 'fan.summer.webkiosk';
// NOTE: the terminal merges plugin defaults into <pluginData>/<id>/cloud-defaults.json;
// the webkiosk plugin does not consume that file yet (documented as a later task in
// fleet-protocol.md §2.4), so these values are staged, not applied today.

export async function render(el, ctx) {
  document.title = '默认设置 · iFlow 智流平台 云控中心';
  ctx.setTitle('默认设置', '云端保存默认值 · 随终端下次联系下发');
  el.replaceChildren(loadingBlock('正在加载默认设置…'));

  let doc, groups;
  try {
    doc = await api.get('/api/admin/settings/defaults', { calibrate: true });
    groups = await api.get('/api/admin/groups').catch(() => ({ items: [] }));
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  doc.platform = doc.platform || {};
  doc.plugins = doc.plugins || {};
  doc.locks = doc.locks || [];
  const n = now();

  /* 编辑状态 */
  const edits = new Map();        // dottedKey -> value
  const removedKeys = new Set();  // dottedKey -> 恢复“未设置”
  const locks = new Set(doc.locks);

  const isLocked = (dotted) => locks.has(dotted);
  const currentValue = (dotted, fallback) => {
    if (edits.has(dotted)) return edits.get(dotted);
    if (removedKeys.has(dotted)) return undefined;
    return fallback;
  };

  const dirtyInfo = h('span', { class: 'stamp set-dirty', dataset: { dirty: '' } });
  const sendBtn = h('button', { class: 'btn btn-primary btn-sm', disabled: true }, icon('i-send'), '下发修改');

  function paintDirty() {
    const count = edits.size + removedKeys.size
      + [...locks].filter((k) => !doc.locks.includes(k)).length;
    dirtyInfo.textContent = count ? `${count} 项修改待下发` : '';
    sendBtn.disabled = count === 0;
  }

  function row(platformKey, pluginId, defaultValue) {
    const dotted = pluginId ? `plugins.${pluginId}.${platformKey}` : `platform.${platformKey}`;
    const val = currentValue(dotted, defaultValue);

    const pillEl = h('span', { class: 'st' });
    const paintPill = () => {
      pillEl.replaceChildren(
        edits.has(dotted) ? pill('warn', '已修改·未下发')
          : removedKeys.has(dotted) ? pill('warn', '将移除')
            : isLocked(dotted) ? pill('ink', '锁定', 'i-lock')
              : pill('neutral', '默认值'));
    };
    paintPill();

    const valEl = h('div', { class: 'v' });
    const repaint = () => {
      valEl.replaceChildren(editorFor(pluginId, platformKey, currentValue(dotted, defaultValue), (v) => {
        const orig = defaultValue;
        if (v === orig) edits.delete(dotted); else edits.set(dotted, v);
        removedKeys.delete(dotted);
        paintPill(); paintDirty();
      }));
    };
    repaint();

    const lockBtn = h('button', {
      class: 'btn btn-quiet btn-sm',
      onclick: () => {
        if (isLocked(dotted)) locks.delete(dotted); else locks.add(dotted);
        paintPill(); paintLock(); paintDirty();
      },
    });
    const paintLock = () => { lockBtn.textContent = ''; lockBtn.append(isLocked(dotted) ? '解除锁定' : '锁定'); };
    paintLock();

    return h('div', { class: 'set-row' },
      h('div', { class: 'k' }, settingsLabel(platformKey), h('span', { class: 'd mono' }, dotted)),
      valEl, pillEl, h('span', { class: 'op' }, lockBtn));
  }

  /* 平台设置区 */
  const platformKeys = [...new Set([...PLATFORM_KEYS.map(([k]) => k), ...Object.keys(doc.platform)])];
  const platformRows = platformKeys.map((k) => row(k, null, doc.platform[k]));

  /* 插件折叠节（doc.plugins 里已有的 + 网页大屏小编辑器） */
  const pluginIds = [...new Set([...Object.keys(doc.plugins), WEBBOARD_ID])];
  const pluginSecs = pluginIds.map((pid) => {
    const existing = doc.plugins[pid] || {};
    const isKiosk = pid === WEBBOARD_ID;
    const keys = isKiosk
      ? [...new Set([...WEBBOARD_KEYS.map(([k]) => k), ...Object.keys(existing)])]
      : Object.keys(existing);
    const sec = h('details', { class: 'plugsec', open: isKiosk ? null : true },
      h('summary', {},
        icon('i-chev-r', 'ic chev'),
        modchip({ id: pid }, { gold: false }),
        h('span', { class: 'ttl' }, modName(pid), h('span', { class: 'slug' }, ` ${pid}`)),
        h('span', { class: 'cnt stamp' }, isKiosk ? `${keys.length} 项 · 激活后生效` : `${keys.length} 项`)),
      h('div', { class: 'p-body' }, keys.map((k) => row(k, pid, existing[k]))));
    return sec;
  });

  sendBtn.addEventListener('click', () => {
    const changedRows = [];
    for (const [dotted, v] of edits) changedRows.push([dotted, typeof v === 'string' && v === '' ? '（空字符串）' : Array.isArray(v) ? `${v.length} 个步骤` : JSON.stringify(v)]);
    for (const dotted of removedKeys) changedRows.push([dotted, '移除该项默认值']);
    for (const dotted of locks) if (!doc.locks.includes(dotted)) changedRows.push([dotted, '锁定，终端不可修改']);
    for (const dotted of doc.locks) if (!locks.has(dotted)) changedRows.push([dotted, '解除锁定']);

    const d = openDrawer({
      title: '下发默认设置',
      sub: 'PUT /api/admin/settings/defaults · 对全平台终端生效，终端下次联系时应用',
      body: h('div', {},
        h('div', { class: 'kv' }, h('span', { class: 'k' }, '变更项'), h('span', { class: 'v num' }, `${changedRows.length} 项`)),
        h('div', { style: 'border:1px solid var(--hairline-2);border-radius:12px;padding:10px 12px;margin-top:4px;max-height:280px;overflow:auto' },
          changedRows.map(([k, v]) => h('div', { class: 'kv', style: 'padding:3px 0' }, h('span', { class: 'k' }, k), h('span', { class: 'v mono' }, String(v))))),
        noteStrip('锁定项终端本地不可修改；其余默认值仅在终端本地未改动时生效。', 'gold', 'i-warn')),
      footer: [
        h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
        h('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            const next = JSON.parse(JSON.stringify({ platform: doc.platform, plugins: doc.plugins }));
            for (const [dotted, v] of edits) {
              const parts = dotted.split('.');
              if (parts[0] === 'platform') next.platform[parts[1]] = v;
              else if (parts[0] === 'plugins') {
                next.plugins[parts[1]] = next.plugins[parts[1]] || {};
                next.plugins[parts[1]][parts.slice(2).join('.')] = v;
              }
            }
            for (const dotted of removedKeys) {
              const parts = dotted.split('.');
              if (parts[0] === 'platform') delete next.platform[parts[1]];
              else if (parts[0] === 'plugins' && next.plugins[parts[1]]) delete next.plugins[parts[1]][parts.slice(2).join('.')];
            }
            next.locks = [...locks];
            try {
              await api.put('/api/admin/settings/defaults', next, { calibrate: true });
              d.close();
              toast(`默认设置已下发（${changedRows.length} 项变更），终端下次联系时生效`, 'ok');
              ctx.rerender();
            } catch (e) { toast(`下发失败：${e.message}`, 'err'); }
          },
        }, icon('i-send'), '确认下发'),
      ],
    });
  });

  /* 分组栏（只读） */
  const rail = h('div', { class: 'grp-rail' },
    h('a', { class: 'on', href: '/settings', onclick: (e) => e.preventDefault() }, '全局默认', h('span', { class: 'n' }, '基线')),
    (groups.items || []).map((g) => h('a', { href: '/settings', style: 'opacity:.55;cursor:not-allowed', title: '分组级默认值将在后续版本提供' },
      String(g.name), h('span', { class: 'n' }, fmtNum(g.total ?? g.count ?? 0)))));

  el.replaceChildren(h('div', { class: 'term-layout' },
    h('aside', { class: 'rail-col' },
      h('div', { class: 'panel', style: 'padding:10px' },
        h('div', { style: 'font-size:11px;color:var(--faint);letter-spacing:.1em;padding:2px 8px 8px' }, '作用范围'),
        rail,
        noteStrip('分组级默认值将在后续版本提供；当前仅支持平台级全局默认值。终端本地改动优先于云端，锁定项除外。'))),
    h('section', { class: 'col' },
      h('section', { class: 'panel' },
        panelH('全局默认设置', h('span', { class: 'sub' }, `修订于服务端 · 终端按各自周期拉取`), 'SP',
          dirtyInfo, sendBtn),
        h('div', { class: 'sect-cap', style: 'display:flex;align-items:center;gap:8px;padding:12px 18px 8px;font-size:12px;font-weight:650;color:var(--muted)' },
          h('span', { style: 'width:20px;height:20px;border-radius:7px;background:var(--panel-3);display:grid;place-items:center;color:var(--ink-2)' }, icon('i-grid', 'ic')),
          '平台设置 · platform',
          h('span', { class: 'stamp', style: 'flex:1;text-align:right' }, `${platformRows.length} 项 · ${[...locks].filter((k) => k.startsWith('platform.')).length} 项锁定`)),
        platformRows,
        pluginSecs),
      h('p', { style: 'margin-top:10px;font-size:11.5px;color:var(--faint)' },
        '平台设置与各模块设置互相独立；「锁定」项终端本地不可修改。网页大屏设置仅对已安装该模块并激活大屏的终端生效。',
        ' 密码字段加密存储、不在此回显。检查间隔可被终端策略调大但不会调小。')),
  ));
}
