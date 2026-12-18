// 授权管理 — GET /api/admin/grants；GET/POST/DELETE /api/admin/bans
// 契约未定义 grants/bans 条目字段 → 按现有字段防御性渲染（缺口见交付报告）。
import { h, icon, pill, stamp, fmtDate, fmtDateTime, relPast, fmtNum, now, qs } from '../util.js';
import { api } from '../api.js';
import { errorBlock, loadingBlock, emptyBlock, panelH, noteStrip, toast, confirmDialog, searchBox } from '../components.js';
import { state } from '../app.js';

export const title = '授权管理';

export async function render(el, ctx) {
  document.title = '授权管理 · iFlow 智流平台 云控中心';
  ctx.setTitle('授权管理', '终端授权在每次联系时校验');
  el.replaceChildren(loadingBlock('正在加载授权数据…'));

  let grants, bans;
  try {
    [grants, bans] = await Promise.all([
      api.get('/api/admin/grants', { calibrate: true }),
      api.get('/api/admin/bans', { calibrate: true }).catch(() => ({ items: [] })),
    ]);
  } catch (e) {
    if (e.status === 401) return;
    el.replaceChildren(errorBlock(e, { retry: () => ctx.rerender() }));
    return;
  }
  const gItems = grants.items || grants.grants || [];
  const bItems = bans.items || bans.bans || [];
  const n = now();
  const termName = (g) => g.name || g.clientId || g.deviceId || g.machineCode || '—';

  /* 到期提醒 */
  const expiring = gItems.filter((g) => g.expiry && g.expiry - n < 30 * 86400000 && g.expiry > n)
    .sort((a, b) => a.expiry - b.expiry);

  /* 台账表（搜索过滤客户端执行） */
  const qBox = searchBox('搜索终端或机器码', '', () => paintRows(), { min: '190px' });
  const gBody = h('tbody');
  const grantRow = (g) => {
    const days = g.expiry ? Math.round((g.expiry - n) / 86400000) : null;
    return h('tr', {},
      h('td', { class: 'cell-main' }, h('b', {}, String(termName(g))), h('div', { class: 'cell-id mono' }, String(g.clientId || g.deviceId || '—'))),
      h('td', { class: 'mono t-num' }, String(g.machineCode || '—')),
      h('td', {}, days != null && days < 30
        ? pill('warn', `${days} 天后到期`)
        : h('span', { class: 't-num' }, g.expiry ? fmtDate(g.expiry) : '—')),
      h('td', { class: 't-num mono' }, g.lastIssuedAt ? fmtDateTime(g.lastIssuedAt, n) : '—'),
      h('td', { class: 'mono' }, String(g.lastIp || g.ip || '—')),
      h('td', { style: 'text-align:right' },
        h('button', {
          class: 'btn btn-danger btn-sm',
          onclick: async () => {
            const ok = await confirmDialog({
              title: `封禁 ${termName(g)}`,
              message: `将按机器码 ${g.machineCode || '—'} 封禁该终端：封禁立即生效于下次联系，解封后需重新签发授权。`,
              confirmText: '封禁', danger: true,
            });
            if (!ok) return;
            try {
              await api.post('/api/admin/bans', { machineCode: g.machineCode, clientId: g.clientId, reason: '手动封禁（授权页）' }, { calibrate: true });
              toast('已封禁', 'ok');
              ctx.rerender();
            } catch (e) { toast(`封禁失败：${e.message}`, 'err'); }
          },
        }, '封禁')));
  };
  function paintRows() {
    const q = qBox.getValue().toLowerCase();
    const rows = gItems.filter((g) => !q
      || String(termName(g)).toLowerCase().includes(q)
      || String(g.machineCode || '').toLowerCase().includes(q)
      || String(g.clientId || '').toLowerCase().includes(q));
    gBody.replaceChildren(...(rows.length ? rows.map(grantRow)
      : [h('tr', {}, h('td', { colspan: '6' }, h('div', { class: 'd', style: 'padding:24px;text-align:center;color:var(--faint)' }, '没有匹配的授权记录')))]));
  }
  paintRows();

  /* 服务状态条（契约未提供服务健康端点 → 仅渲染可推导项，缺口见报告） */
  const statusStrip = h('section', { class: 'panel', style: 'margin-bottom:14px' },
    h('div', { class: 'kpi-row', style: 'padding:14px 0 12px' },
      h('div', { class: 'kpi' },
        h('div', { class: 'k-label' }, h('span', { class: 'dot ok' }), '授权服务'),
        h('div', { class: 'k-value', style: 'font-size:19px;font-weight:640' }, '运行中'),
        h('div', { class: 'k-foot' }, h('span', { class: 'stamp' }, '由台账接口可访问推导 · 服务器未提供健康端点'))),
      h('div', { class: 'kpi' },
        h('div', { class: 'k-label' }, icon('i-shield', 'ic ic-s'), '加密传输'),
        h('div', { class: 'k-value', style: 'font-size:19px;font-weight:640' }, location.protocol === 'https:' ? '已启用' : '未加密'),
        h('div', { class: 'k-foot' }, h('span', { class: 'stamp' }, location.protocol === 'https:' ? 'TLS（由当前连接推导）' : '当前为 HTTP 连接'))),
      h('div', { class: 'kpi' },
        h('div', { class: 'k-label' }, icon('i-list', 'ic ic-s'), '授权记录'),
        h('div', { class: 'k-value num', style: 'font-size:19px;font-weight:640' }, fmtNum(gItems.length)),
        h('div', { class: 'k-foot' }, h('span', { class: 'stamp' }, '台账条目总数'))),
      h('div', { class: 'kpi' },
        h('div', { class: 'k-label' }, icon('i-warn', 'ic ic-s'), '已封禁'),
        h('div', { class: 'k-value num', style: `font-size:19px;font-weight:640;${bItems.length ? 'color:var(--red)' : ''}` }, fmtNum(bItems.length)),
        h('div', { class: 'k-foot' }, h('span', { class: 'stamp' }, '按机器码封禁')))));

  /* 台账 */
  const ledgerPanel = h('section', { class: 'panel tbl-wrap', style: 'margin-top:0' },
    panelH('授权台账', h('span', { class: 'sub' }, '按最近签发排列'), 'SP', qBox),
    h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {},
        h('th', {}, '终端'), h('th', {}, '机器码'), h('th', {}, '到期时间'), h('th', {}, '最近签发'), h('th', {}, '来源 IP'), h('th', {}, ''))),
      gBody),
    h('div', { class: 'tbl-foot' },
      h('span', {}, '共 ', h('b', { class: 'num', style: 'color:var(--ink)' }, fmtNum(gItems.length)), ' 条授权记录')));

  /* 到期提醒 + 封禁列表 */
  const expPanel = h('section', { class: 'panel', style: 'margin-top:0' },
    panelH('到期提醒', 'SP', h('span', { class: 'pill warn' }, `30 天内 ${fmtNum(expiring.length)} 台`)),
    h('div', { class: 'rows' },
      expiring.length ? expiring.map((g) => {
        const days = Math.round((g.expiry - n) / 86400000);
        return h('div', { class: 'row-line' },
          h('span', { class: 'badge-ic warn', style: 'width:26px;height:26px' }, icon('i-clock', 'ic ic-s')),
          h('div', { class: 'grow' },
            h('div', { class: 't' }, h('b', {}, String(termName(g))), ` · ${days} 天`),
            h('div', { class: 'd' }, `到期 ${fmtDate(g.expiry)}${g.lastSeenAt ? ` · 最近联系 ${relPast(g.lastSeenAt, n)}` : ''}`)));
      }) : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '30 天内没有到期授权')),
      h('div', { class: 'row-line', style: 'padding-top:9px;padding-bottom:11px' },
        h('span', { class: 'd', style: 'font-size:11.5px' }, '到期后终端保留 7 天宽限期；宽限期内大屏照常运行，超期后应用停止进入大屏模式（普通终端功能受限）。'))));

  const banPanel = h('section', { class: 'panel' },
    panelH('封禁列表', 'SP', h('span', { class: `pill ${bItems.length ? 'err' : 'ok'}` }, `${fmtNum(bItems.length)} 台被封禁`)),
    h('div', { class: 'rows' },
      bItems.length ? bItems.map((b) => h('div', { class: 'row-line' },
        h('span', { class: 'badge-ic err', style: 'width:26px;height:26px' }, icon('i-x', 'ic ic-s')),
        h('div', { class: 'grow' },
          h('div', { class: 't' }, h('b', {}, String(b.clientId || b.machineCode || b.id || '—')), b.machineCode ? h('span', { class: 'mono cell-id' }, ` ${b.machineCode}`) : null),
          h('div', { class: 'd' }, `${b.reason ? `原因：${String(b.reason)} · ` : ''}${b.createdAt ? `${fmtDateTime(b.createdAt, n)} 由 ${String(b.createdBy || '授权服务')}` : ''}`)),
        h('button', {
          class: 'btn btn-ghost btn-sm',
          onclick: async () => {
            const ok = await confirmDialog({
              title: '解除封禁',
              message: `解除 ${b.clientId || b.machineCode || b.id} 的封禁？解封后终端需重新签发授权。`,
              confirmText: '解除封禁',
            });
            if (!ok) return;
            try {
              await api.del(`/api/admin/bans/${encodeURIComponent(b.id || b.machineCode)}`, { calibrate: true });
              toast('已解除封禁', 'ok');
              ctx.rerender();
            } catch (e) { toast(`解封失败：${e.message}`, 'err'); }
          },
        }, '解除封禁')))
        : h('div', { class: 'row-line' }, h('span', { class: 'd' }, '当前没有封禁记录')),
      h('div', { class: 'row-line', style: 'padding-top:9px;padding-bottom:11px' },
        h('span', { class: 'd', style: 'font-size:11.5px' }, '封禁针对机器码：重装应用或更换网络不会绕过；解封后终端需重新签发授权。'))));

  /* 手动封禁（新增） */
  const addBanBtn = h('button', {
    class: 'btn btn-danger btn-sm',
    onclick: async () => {
      const { openDrawer } = await import('../components.js');
      const mcInp = h('input', { class: 'inp mono', placeholder: '机器码，如 7C2F-9A-44E1', 'aria-label': '机器码' });
      const cidInp = h('input', { class: 'inp mono', placeholder: '客户端 ID（可选）', 'aria-label': '客户端 ID' });
      const rsInp = h('input', { class: 'inp', placeholder: '封禁原因', 'aria-label': '封禁原因' });
      const d = openDrawer({
        title: '新增封禁',
        sub: 'POST /api/admin/bans · 下次联系时生效',
        body: h('div', {},
          h('div', { class: 'field' }, h('label', {}, '机器码'), mcInp),
          h('div', { class: 'field' }, h('label', {}, '客户端 ID（可选）'), cidInp),
          h('div', { class: 'field' }, h('label', {}, '原因'), rsInp),
          noteStrip('封禁立即阻断授权签发；请确认机器码无误，封禁会影响该设备的全部授权。', 'red', 'i-warn')),
        footer: [
          h('button', { class: 'btn btn-ghost', onclick: () => d.close() }, '取消'),
          h('button', {
            class: 'btn btn-danger', onclick: async () => {
              if (!mcInp.value.trim() && !cidInp.value.trim()) { toast('机器码与客户端 ID 至少填一项', 'err'); return; }
              try {
                await api.post('/api/admin/bans', {
                  machineCode: mcInp.value.trim() || undefined,
                  clientId: cidInp.value.trim() || undefined,
                  reason: rsInp.value.trim() || '手动封禁',
                }, { calibrate: true });
                d.close(); toast('已封禁', 'ok'); ctx.rerender();
              } catch (e) { toast(`封禁失败：${e.message}`, 'err'); }
            },
          }, '确认封禁'),
        ],
      });
    },
  }, icon('i-plus'), '新增封禁');
  banPanel.querySelector('.panel-h').append(h('span', { class: 'sp' }), addBanBtn);

  el.replaceChildren(statusStrip,
    h('div', { class: 'grid-main' },
      h('div', { class: 'col' }, ledgerPanel, noteStrip('授权到期后终端保留 7 天宽限期并提示人工续期；封禁立即生效于终端下次联系。')),
      h('div', { class: 'col' }, expPanel, banPanel)));
}
