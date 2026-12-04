---
title: 官方插件 —— 网页大屏浏览器
description: fan.summer.webkiosk（v4.0.5）详解 —— 一个纯 UI 的官方插件，把网页大屏常驻在无人值守的全屏显示上：独立的大屏浏览器窗口配持久登录档案，在页签崩溃前自动刷新泄漏页面的内存守卫，以及自动重启看门狗。仅做展示，没有 AI 工具，也不是浏览器自动化。
lang: zh-CN
---

# 官方插件 —— 网页大屏浏览器

`fan.summer.webkiosk` 把一个网页——通常是需要登录的数据大屏——常驻在**无人值守的全屏大屏**上。你从工具页面打开该插件，输入系统的网址，点击「启动大屏」，worker 便以 kiosk 模式启动本机已安装的 Chromium 系浏览器。此后，内存守卫会在泄漏的大屏拖垮页签之前自动刷新页面，可选的登录助手让你在多次刷新之间保持登录，看门狗则在浏览器意外退出时把窗口拉回来。它**仅由用户操作**：插件不暴露任何 AI 工具。

## 它是什么（以及它不是什么）

- 它在一个**独立的常驻全屏窗口**中展示网页系统——**不会**把页面嵌入应用窗口内部。
- 它**不是浏览器自动化**。为智能体程序化驱动页面仍然是宿主内嵌的[浏览器能力](/zh/plugins/official-browser)；大屏只是让一个页面为观看者保持常驻。
- 它是一个**纯 UI 插件**：七个 worker RPC 供面板调用，清单中没有 `aiTools`。

## 为什么是独立的全屏窗口

插件页面运行在由 `default-src 'self'` 锁定的沙箱 iframe 中，而一个嵌入跨站 iframe 的真实系统处于**第三方上下文**——Chromium 在那里不发送 `SameSite=Lax` cookie，基于 cookie 的登录状态根本保不住。让页面在自己的浏览器窗口中打开，它就是带自己持久档案的**第一方**页面，这正是「保持登录」得以实现的原因。

## 清单

```json
{
  "schemaVersion": 2,
  "id": "fan.summer.webkiosk",
  "name": "Web Kiosk",
  "version": "4.0.5",
  "engines": { "fengyu": ">=4.0.0-rc.2 <5.0.0" },
  "category": "network",
  "ui": { "entry": "ui/index.html" },
  "backend": { "runtime": "java", "protocolVersion": 1, "callTimeoutSeconds": 60 },
  "permissions": ["network"],
  "official": true
}
```

要点：

- **没有 `aiTools`** —— 大屏只从面板操作，从不从对话驱动。
- **仅需 `permissions: ["network"]`** —— 其余一切都发生在插件的私有数据目录和本地浏览器之内。
- worker 是标准的 Java `backend/worker.jar`，通过 stdio 上的 JSON-RPC 驱动。

## 工作原理

### 浏览器启动与 DevTools 连接

worker 会寻找本机已安装的 Chromium 系浏览器——优先 Microsoft Edge，然后是 Google Chrome、Chromium，以及 UOS 浏览器、360 浏览器等常见国产浏览器（探测覆盖 Windows、macOS 与 Linux/UOS 布局；也可以显式配置可执行文件路径）。Firefox 及其他非 Chromium 内核浏览器不受支持。浏览器以如下方式启动：

- `--kiosk` —— 全屏锁定（Esc 和 F11 都无法退出）；
- 插件私有数据目录下专用的持久 `--user-data-dir`（`browser-profile/`）—— cookie 与存储在每次刷新和重启后都保留；
- `--remote-debugging-port=0` —— Chromium 每次启动自行挑选一个空闲的**回环**端口，并写入档案目录内的 `DevToolsActivePort`。

随后 worker 通过回环上的 Chrome DevTools 协议与浏览器通信，只使用 JDK 内置的 WebSocket——没有自动化库，也不下载额外组件。它附着到第一个 http(s) 页面，并关闭浏览器额外打开的页面，因此大屏恰好只显示一个页面。

### 内存守卫

worker 每隔 `checkIntervalSeconds`（默认 15）秒通过 `Performance.getMetrics` 采样页面的 JavaScript 堆与 DOM 节点数，任一阈值达到即刷新页面：

- 堆 ≥ `heapLimitMb`（默认 1536 MB）；
- DOM 节点 ≥ `nodeLimit`（默认 600,000）；
- 或距上次刷新/启动已过 `maxSessionMinutes`（默认 360；`0` = 关闭）分钟。

每次加载后有 **10 秒沉降窗口**（堆指标滞后于刷新），且两次守卫刷新至少间隔 `minReloadIntervalSeconds`（默认 60）秒，因此恰好长期贴着阈值运行的页面不会引发刷新风暴。大屏运行时保存的阈值**立即生效**。

### 保持登录

持久档案让 cookie 与存储在刷新和重启之间保留。每次加载若落在登录页——通过将页面 URL 与 `loginUrlPattern` 匹配识别，默认正则要求关键字完整成词（`login`、`sign-in`、`auth`、`sso` 等，因此 `/cascade` 不会被误判为登录页）——可选的自动登录会像真实编辑那样填写用户名与密码输入框（原生 value setter 加 `input`/`change` 事件，React/Vue 受控输入也能接受）并提交表单——点击提交按钮，页面没有按钮时按回车——然后导航回配置的大屏地址。最近在配置站点内访问的页面会被记住并在重启时重新打开，大屏不会退回入口页。

自动登录**开启**时，无法在大屏内退出系统——它会被直接重新登录。切换账号请先关闭自动登录（关闭时也会丢弃已保存的密码）。

### 全屏与看门狗

窗口始终以 kiosk 模式运行。浏览器进程退出或页面渲染进程崩溃时，看门狗会把窗口拉回来——自动重启默认开启——退避从 2 秒逐次加倍、封顶 60 秒，无法启动的浏览器不会空转 CPU（一次存活满一分钟的启动会重置退避）。关闭大屏的正确方式是在插件面板中停止；登录档案会为下次启动保留。

## 设置参考

保存的值按合并语义处理：null 或空白字段保留当前值。守卫阈值（堆、节点、会话时长、间隔）对运行中的大屏立即生效；大屏地址、浏览器与额外参数在下次启动时生效。

| 字段 | 默认值 | 范围 | 含义 |
| --- | --- | --- | --- |
| `url` | —（必填） | 绝对 http(s) | 要展示的页面。非 ASCII 字符会被百分号编码，带未编码参数的大屏地址也能使用。 |
| `browserPath` | 空 = 自动探测 | 路径 | 浏览器可执行文件；为空时选用 `detectBrowsers` 找到的第一个浏览器。 |
| `heapLimitMb` | 1536 | 128–8192 | 页面 JavaScript 堆达到该 MB 数即刷新。 |
| `nodeLimit` | 600000 | 10000–5000000 | DOM 持有该数量的节点即刷新。 |
| `maxSessionMinutes` | 360 | 0–10080 | 至少每隔该分钟数刷新一次；`0` 关闭按会话时长的刷新。 |
| `checkIntervalSeconds` | 15 | 5–600 | 两次内存采样之间的秒数。 |
| `minReloadIntervalSeconds` | 60 | 10–3600 | 两次守卫刷新之间的最小秒数——防刷新风暴的冷却。 |
| `autoRelaunch` | 开 | 开 / 关 | 浏览器进程退出或崩溃时自动重启窗口。 |
| `extraArgs` | 空 | 文本 | 额外的浏览器命令行参数，每行一个或以空白分隔（双引号可合并单词）。保留开关会被过滤——见[安全说明](#安全说明)。 |

自动登录（启用后使用）：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `autoLogin.enabled` | 关 | 每当大屏落在登录页时自动填写登录表单。 |
| `autoLogin.username` | 空 | 登录用户名。 |
| `autoLogin.password` | 未保存 | 只写：新值替换已存值，留空保持不变，已存值永不返回（仅 `hasPassword`）。自动登录关闭时保存，或勾选「清除已保存的密码」，都会丢弃密码。 |
| `autoLogin.userSelector` | 空 = 自动识别 | 用户名输入框的 CSS 选择器。 |
| `autoLogin.passwordSelector` | 空 = 自动识别 | 密码输入框的 CSS 选择器。 |
| `autoLogin.submitSelector` | 空 = 自动识别 | 提交按钮的 CSS 选择器；不填时点击第一个可见的提交按钮，页面没有按钮时按回车。 |
| `autoLogin.loginUrlPattern` | 内置默认 | 与页面 URL 匹配以识别登录页的正则。默认要求关键字边界（见下），因此 `/cascade` 不会被误判为 `cas` 登录页。 |

内置默认正则——每个关键字必须位于非字母数字字符之间：

```regex
(?i)(^|[^a-z0-9])(login|log[-_]?in|sign[-_]?in|auth|passport|sso|cas)([^a-z0-9]|$)
```

## 状态参考

大屏运行时面板每 3 秒轮询一次 `status`：

| 字段 | 取值 / 含义 |
| --- | --- |
| `state` | `running` \| `stopped` \| `error`。 |
| `url` / `title` | 当前显示在浏览器中的页面。 |
| `loggedIn` | `logged-in` \| `login-page` \| `unknown` —— 由页面 URL 与登录匹配规则推导。 |
| 内存表 | `heapUsedMb` 相对配置的 `heapLimitMb`，外加浏览器自身的页签堆上限（`heapSizeLimitMb`，未知时为 `0`）。 |
| `nodes` | 页面当前持有的 DOM 节点数。 |
| `uptimeSeconds` | 距大屏窗口上次启动的秒数。 |
| `reloadCount` | worker 启动以来的刷新次数（自动 + 手动）。 |
| `lastReloadAt` / `lastReloadReason` | 最近一次刷新的 ISO-8601 时间与原因：`heap`、`nodes`、`age`、`manual`、`renderer-crashed`。 |
| `lastError` | 最近一次启动/守卫错误。 |
| `config` | 当前生效的设置。 |

## 方法

worker 注册了七个 JSON-RPC 方法——全部面向 UI。**没有 AI 工具**，清单也只申请 `network` 权限：

| 方法 | 用途 |
| --- | --- |
| `start` | 在大屏窗口打开已保存的网址（传入的 `url` 会先被保存）。启动失败通过返回的状态报告，而不是抛错。 |
| `stop` | 关闭大屏窗口并停止守卫；登录档案为下次启动保留。 |
| `status` | 报告上文描述的状态快照。 |
| `reload` | 立即刷新页面，可携带自由文本 `reason`（面板的刷新按钮记录为 `manual`）。大屏未运行时为空操作。 |
| `getSettings` | 返回已保存的设置；密码永不包含在内（仅 `hasPassword`）。 |
| `saveSettings` | 校验并持久化设置（合并语义见上）；返回生效后的配置。 |
| `detectBrowsers` | 列出本机找到的 Chromium 系浏览器，按优先级排序。 |

传输方式参见 [Worker（JSON-RPC）](/zh/plugins/worker)，清单 schema 参见[清单](/zh/plugins/manifest)。

## 安全说明

- **登录密码只保存在插件的私有数据目录**（`settings.json`）中，支持 POSIX 权限的文件系统上按仅属主可读写创建；Windows 上以数据目录所属用户配置文件的 ACL 为边界。
- **密码永不通过 RPC API 返回**（仅 `hasPassword`），永不写日志，也永不出现在错误消息里——即使 DevTools 错误负载会回显登录脚本，也只报告不含文本的失败原因。密码只在发往回环浏览器的 DevTools 消息内部传输。
- **DevTools 端口仅回环可达，且每次启动随机。** 刻意不传 `--remote-allow-origins`，因此页面无法通过 DevTools 驱动大屏。
- **`extraArgs` 无法覆盖大屏自身的接线。** `--user-data-dir`、调试端口/管道，以及会削弱或击穿大屏的开关（`--remote-allow-origins`、`--enable-automation`、`--disable-web-security`、`--disable-site-isolation-trials`、`--headless`、`--incognito`、`--guest`）都会被过滤。
- **kiosk 模式不是操作系统级锁定。** Alt+F4 与操作系统组合键仍然可达桌面；自动重启开启时，关闭窗口只会让它重新出现。真正的锁定请使用操作系统的 kiosk / 指定访问（assigned-access）功能。

## 局限

- 机器上必须已安装 Chromium 系浏览器（不支持 Firefox）。
- 泄漏速度快于采样间隔的大屏仍可能拖垮页签——守卫会刷新它，看门狗会恢复窗口，但崩溃本身无法预防。
- 停止宿主应用也会停止守卫：worker 的 shutdown hook 会关闭大屏浏览器，大屏绝不会在无守卫状态下继续运行。
- Web（浏览器）模式下，大屏窗口打开在运行**后端**的机器上——该插件面向安装在显示大屏的电脑上的桌面端。
- 自动登录无法处理验证码、短信验证码或 SSO 弹窗。非标准登录表单请配置字段选择器；否则应依赖持久档案保持会话存活，而不是依赖重新登录。

## 本地验证

```bash
./mvnw -B -pl OfficialPlugins/plugin-webkiosk test
```

针对真实（无头）浏览器的端到端套件需要显式开启——默认构建从不启动浏览器，任何测试都不会打开可见的大屏窗口：

```bash
./mvnw -B -pl OfficialPlugins/plugin-webkiosk test \
  -Dfengyu.kiosk.liveTest=true -Dtest=KioskSessionLiveTest
```

## 后续步骤

- [插件概述](/zh/plugins/overview) —— 随产品发布的官方插件集合。
- [内置浏览器能力](/zh/plugins/official-browser) —— 自动化能力，职责不同。
- [UI 微前端](/zh/plugins/ui-microfrontend) —— 面板如何加载在沙箱 iframe 中。
