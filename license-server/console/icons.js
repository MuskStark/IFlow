// 内联 SVG 图标精灵（来自设计稿 assets 页脚符号表；仅静态内容，无服务器数据）。
// 用法: mountIcons() 在应用根部注入一次；模板里 <svg class="ic"><use href="#i-xxx"/></svg>。

export const MARK = '<svg class="mark" viewBox="0 0 40 40" style="color:var(--ink)" aria-hidden="true"><path d="M20 2.6 35 11.3v17.4L20 37.4 5 28.7V11.3Z" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M20 12.2l7 4v8l-7 4-7-4v-8Z" fill="var(--gold)"/></svg>';

const SYMBOLS = `
<symbol id="m-hex" viewBox="0 0 40 40"><path d="M20 2.6 35 11.3v17.4L20 37.4 5 28.7V11.3Z" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M20 12.2l7 4v8l-7 4-7-4v-8Z" fill="var(--gold)"/></symbol>
<symbol id="i-grid" viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></symbol>
<symbol id="i-screen" viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="12" rx="2"/><path d="M9 20h6M12 16.5V20"/></symbol>
<symbol id="i-bolt" viewBox="0 0 24 24"><path d="M13 3 5 13.5h5.5L11 21l8-10.5h-5.5Z"/></symbol>
<symbol id="i-sliders" viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2.2"/><circle cx="10" cy="17" r="2.2"/></symbol>
<symbol id="i-box" viewBox="0 0 24 24"><path d="M4 8.2 12 4l8 4.2v7.6L12 20l-8-4.2Z"/><path d="M4 8.2 12 12l8-3.8M12 12v8"/></symbol>
<symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3.5 19 6v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6Z"/><circle cx="12" cy="11" r="1.6"/><path d="M12 12.6v3"/></symbol>
<symbol id="i-list" viewBox="0 0 24 24"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1"/><circle cx="5" cy="12" r="1"/><circle cx="5" cy="18" r="1"/></symbol>
<symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></symbol>
<symbol id="i-doc" viewBox="0 0 24 24"><path d="M6.5 3.5h8L19 8v12.5h-12.5Z"/><path d="M14 3.5V8h4.5M9.5 12h5M9.5 16h5"/></symbol>
<symbol id="i-mail" viewBox="0 0 24 24"><rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4.5 7.5 7.5 5.5 7.5-5.5"/></symbol>
<symbol id="i-script" viewBox="0 0 24 24"><path d="m6 8 4 4-4 4M12.5 17H19"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 8v4.4l3 2"/></symbol>
<symbol id="i-arrow-r" viewBox="0 0 24 24"><path d="M4 12h15M14 7l5 5-5 5"/></symbol>
<symbol id="i-arrow-l" viewBox="0 0 24 24"><path d="M20 12H5M10 7l-5 5 5 5"/></symbol>
<symbol id="i-chev-r" viewBox="0 0 24 24"><path d="m10 7 5 5-5 5"/></symbol>
<symbol id="i-chev-d" viewBox="0 0 24 24"><path d="m7 10 5 5 5-5"/></symbol>
<symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></symbol>
<symbol id="i-x" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></symbol>
<symbol id="i-warn" viewBox="0 0 24 24"><path d="M12 4 21 19H3Z"/><path d="M12 10v3.6M12 16.4v.2"/></symbol>
<symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 11v5M12 8v.2"/></symbol>
<symbol id="i-refresh" viewBox="0 0 24 24"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 3.5v3.7h-3.7"/></symbol>
<symbol id="i-link" viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 6 .4l2.5-2.5a4 4 0 1 0-5.7-5.7L11.6 7.4"/><path d="M14 10a4 4 0 0 0-6-.4L5.5 12.1a4 4 0 1 0 5.7 5.7l1.2-1.2"/></symbol>
<symbol id="i-power" viewBox="0 0 24 24"><path d="M12 4v7"/><path d="M7 6.5a7.5 7.5 0 1 0 10 0"/></symbol>
<symbol id="i-filter" viewBox="0 0 24 24"><path d="M4 6h16l-6.2 7.2v5L10.2 20v-6.8Z"/></symbol>
<symbol id="i-lock" viewBox="0 0 24 24"><rect x="5.5" y="10.5" width="13" height="9" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></symbol>
<symbol id="i-eye-off" viewBox="0 0 24 24"><path d="M4 12c2.5-4 5.5-6 8-6s5.5 2 8 6c-2.5 4-5.5 6-8 6s-5.5-2-8-6Z"/><circle cx="12" cy="12" r="2.4"/><path d="M5 19 19 5"/></symbol>
<symbol id="i-cal" viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="14" rx="2"/><path d="M4 10h16M8.5 4v3.5M15.5 4v3.5"/></symbol>
<symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.3 2.5 13.7 0 16M12 4c-2.5 2.3-2.5 13.7 0 16"/></symbol>
<symbol id="i-zoom" viewBox="0 0 24 24"><path d="M9 4.5H4.5V9M15 4.5h4.5V9M9 19.5H4.5V15M15 19.5h4.5V15"/></symbol>
<symbol id="i-play" viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5Z"/></symbol>
<symbol id="i-stop" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5"/></symbol>
<symbol id="i-download" viewBox="0 0 24 24"><path d="M12 4v10M8 10.5l4 4 4-4M4.5 19.5h15"/></symbol>
<symbol id="i-upload" viewBox="0 0 24 24"><path d="M12 14V4M8 7.5l4-4 4 4M4.5 19.5h15"/></symbol>
<symbol id="i-send" viewBox="0 0 24 24"><path d="M5 12 20 5l-3.5 15-5-6.5ZM11.5 13.5 20 5"/></symbol>
<symbol id="i-key" viewBox="0 0 24 24"><circle cx="8.5" cy="12" r="3.8"/><path d="M12.3 12H20M17 12v3M20 12v2.4"/></symbol>
<symbol id="i-user" viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c1.2-3.4 3.9-5 7-5s5.8 1.6 7 5"/></symbol>
<symbol id="i-login" viewBox="0 0 24 24"><path d="M10 4H5v16h5"/><path d="M15 8l4 4-4 4M19 12H9"/></symbol>
<symbol id="i-logout" viewBox="0 0 24 24"><path d="M14 4h5v16h-5"/><path d="m9 8-4 4 4 4M5 12h10"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.2 5.2 7 7M17 17l1.8 1.8M18.8 5.2 17 7M7 17l-1.8 1.8"/></symbol>
`;

let mounted = false;
export function mountIcons() {
  if (mounted) return;
  const holder = document.createElement('div');
  holder.setAttribute('aria-hidden', 'true');
  holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  holder.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg">${SYMBOLS}</svg>`;
  document.body.prepend(holder);
  mounted = true;
}
