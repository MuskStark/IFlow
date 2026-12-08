---
title: 官方插件 —— 网页大屏浏览器
description: fan.summer.webkiosk（v4.0.6）详解 —— 一个纯 UI 的官方插件，把网页大屏常驻在智流平台桌面版的无人值守全屏显示上：应用自带的大屏窗口配持久登录档案，在页面崩溃前自动刷新泄漏页面的内存守卫，以及自动重开看门狗。仅做展示，没有 AI 工具，也不是浏览器自动化。
lang: zh-CN
---

# 官方插件 —— 网页大屏浏览器

`fan.summer.webkiosk` 把一个网页——通常是需要登录的数据大屏——常驻在**无人值守的全屏大屏**上。你从工具页面打开该插件，输入系统的网址，点击「启动大屏」，智流平台桌面版便会为该页面打开自己自带的大屏窗口。此后，应用会守护页面内存、在泄漏的大屏拖垮页面之前自动刷新，在多次刷新之间保持登录档案，可选地自动重放登录表单，并在窗口关闭或崩溃时把它重新拉起。它**仅由用户操作**：插件不暴露任何 AI 工具。

## 它是什么（以及它不是什么）

- 它在**桌面应用自带的锁定全屏窗口**中展示网页系统——**不会**把页面嵌入插件面板，也**不再**启动外部浏览器。
- 它**只能在桌面版中使用**。未经桌面外壳启动的后端（纯浏览器或 IDE）没有可控制的大屏窗口；此时插件会返回本地化的「网页大屏仅在智流平台桌面版中可用」错误，而不是一串堆栈。
- 它**不是浏览器自动化**。为智能体程序化驱动页面仍然是宿主内嵌的[浏览器能力](/zh/plugins/official-browser)；大屏只是让一个页面为观看者保持常驻。
- 它是一个**纯 UI 插件**：六个 worker RPC 供面板调用，清单中没有 `aiTools`。

## 为什么是单独的全屏窗口

插件页面运行在由 `default-src 'self'` 锁定的沙箱 iframe 中，而一个嵌入跨站 iframe 的真实系统处于**第三方上下文**——Chromium 在那里不发送 `SameSite=Lax` cookie，基于 cookie 的登录状态根本保不住。桌面应用把页面打开在**自己的**窗口里、使用**自己的持久档案**，页面因此保持**第一方**身份——这正是「保持登录」得以实现的原因。

## 清单

```json
{
  "schemaVersion": 2,
  "id": "fan.summer.webkiosk",
  "name": "Web Kiosk",
  "version": "4.0.6",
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
- **仅需 `permissions: ["network"]`** —— 其余一切都发生在插件的私有数据目录和桌面应用自带的大屏窗口之内。
- worker 是标准的 Java `backend/worker.jar`，通过 stdio 上的 JSON-RPC 驱动。

## 工作原理

### 插件是薄代理，窗口归应用所有

worker 自己什么都不启动。面板的每一次调用都会转发给**后端 kiosk broker**，由**桌面外壳**通过它的桥接执行以下四个操作：

| 桥接操作 | 面板触发时机 |
| --- | --- |
| `kiosk_open {id, url, limits, autoRelaunch, login}` | 「启动大屏」（操作幂等；重复 open 会重新套用配置） |
| `kiosk_close {id}` | 「停止」 |
| `kiosk_status {id}` | 「状态」（面板可见期间每约 3 秒轮询一次） |
| `kiosk_reload {id, reason}` | 「立即刷新」 |

外壳拥有全屏窗口、持久登录分区、内存守卫、定时刷新、崩溃/重开看门狗以及自动登录。由于窗口的生命周期长于 worker 进程，插件更新重启 worker 时大屏也照常运行——外壳的守护不会中断。

### 内存守卫

外壳每隔 `checkIntervalSeconds`（默认 15）秒采样页面的 JavaScript 堆与 DOM 节点数，任一阈值达到即刷新页面：

- 堆 ≥ `heapLimitMb`（默认 1536 MB）；
- DOM 节点 ≥ `nodeLimit`（默认 600,000）；
- 或距上次刷新/启动已过 `maxSessionMinutes`（默认 360；`0` = 关闭）分钟。

两次守卫刷新之间至少间隔 `minReloadIntervalSeconds`（默认 60）秒，因此恰好长期贴着阈值运行的页面不会引发刷新风暴。

### 保持登录

大屏窗口使用**桌面应用自有的持久登录分区**，cookie 与存储在每次刷新和重启之间都保留。可选的**自动登录**由外壳执行：每当加载落在登录页——通过将页面 URL 与 `loginUrlPattern` 匹配识别——就填写用户名与密码输入框并提交表单，然后回到配置的大屏地址。

自动登录凭据保存在插件的私有数据目录中，并且**只在**打开窗口时随 `kiosk_open` 的 `login` 对象发送一次。自动登录**开启**时，无法在大屏内退出系统——页面会被直接重新登录。切换账号请先关闭自动登录（关闭时保存，或勾选「清除已保存的密码」，都会丢弃已存密码）。

### 全屏与看门狗

窗口始终全屏。当外壳观察到窗口消失或页面崩溃时，看门狗会把它重新打开——默认开启（`autoRelaunch`）。关闭大屏的正确方式是在插件面板中「停止」；登录分区会为下次启动保留。

## 设置参考

保存的值按合并语义处理：null 或空白字段保留当前值。**所有设置在大屏窗口下次启动时生效**（外壳从 `kiosk_open` 调用中读取它们）。

| 字段 | 默认值 | 范围 | 含义 |
| --- | --- | --- | --- |
| `url` | —（必填） | 绝对 http(s) | 要展示的页面。非 ASCII 字符会被百分号编码，带未编码参数的大屏地址也能直接使用。 |
| `heapLimitMb` | 1536 | 128–8192 | 页面 JavaScript 堆达到该 MB 数即刷新。 |
| `nodeLimit` | 600000 | 10000–5000000 | DOM 持有该数量的节点即刷新。 |
| `maxSessionMinutes` | 360 | 0–10080 | 至少每隔该分钟数刷新一次；`0` 关闭按会话时长的刷新。 |
| `checkIntervalSeconds` | 15 | 5–600 | 两次内存采样之间的秒数。 |
| `minReloadIntervalSeconds` | 60 | 10–3600 | 两次守卫刷新之间的最小秒数——防刷新风暴的冷却。 |
| `autoRelaunch` | 开 | 开 / 关 | 外壳观察到窗口关闭或崩溃时重新打开。 |

自动登录（启用后使用）：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `autoLogin.enabled` | 关 | 每当大屏落在登录页时自动填写登录表单。 |
| `autoLogin.username` | 空 | 登录用户名。 |
| `autoLogin.password` | 未保存 | 只写：新值替换已存值，留空保持不变，已存值永不返回（仅 `hasPassword`）。自动登录关闭时保存，或勾选「清除已保存的密码」，都会丢弃密码。 |
| `autoLogin.userSelector` | 空 = 自动识别 | 用户名输入框的 CSS 选择器。 |
| `autoLogin.passwordSelector` | 空 = 自动识别 | 密码输入框的 CSS 选择器。 |
| `autoLogin.submitSelector` | 空 = 自动识别 | 提交按钮的 CSS 选择器；不填时外壳点击第一个可见的提交按钮，页面没有按钮时按回车。 |
| `autoLogin.loginUrlPattern` | 内置默认 | 与页面 URL 匹配以识别登录页的正则。默认要求关键字边界，因此 `/cascade` 不会被误判为 `cas` 登录页。 |

内置默认正则——每个关键字必须位于非字母数字字符之间：

```regex
(?i)(^|[^a-z0-9])(login|log[-_]?in|sign[-_]?in|auth|passport|sso|cas)([^a-z0-9]|$)
```

## 状态参考

面板可见期间每约 3 秒轮询一次 `status`：

| 字段 | 取值 / 含义 |
| --- | --- |
| `state` | `running` \| `stopped` \| `restarting` —— 由桌面外壳上报。 |
| `url` / `title` | 当前显示在大屏窗口中的页面。 |
| `loggedIn` | `yes` \| `no` \| `unknown` —— 大屏页面的登录状态。 |
| 内存表 | `heapUsedMb` 相对配置的 `heapLimitMb`。 |
| `nodes` | 页面当前持有的 DOM 节点数，相对配置的 `nodeLimit`。 |
| `reloadCount` | 外壳为此大屏执行的刷新次数（自动 + 手动）。 |
| `lastReloadReason` | 最近一次刷新的原因，如 `heap`、`nodes`、`session`（定时刷新）、`manual`、`crash`。 |
| `lastError` | 外壳上报的最近一次守护/重开错误（或最近一次 broker 失败）。 |
| `config` | 当前为大屏保存的设置。 |

## 方法

worker 注册了六个 JSON-RPC 方法——全部面向 UI。**没有 AI 工具**，清单也只申请 `network` 权限：

| 方法 | 用途 |
| --- | --- |
| `start` | 在外壳的大屏窗口中打开已保存的网址（传入的 `url` 会先被保存）。需要桌面版：没有桌面版时该调用以本地化的 `INVALID_ARGUMENT` 错误失败；其他失败通过返回的状态报告，而不是抛错。 |
| `stop` | 关闭大屏窗口；登录分区保留。 |
| `status` | 上述状态快照，由外壳的回答与本地保存的设置合并而成。 |
| `reload` | 立即刷新页面，可携带自由文本 `reason`（面板按钮记录为 `manual`）。未运行时为空操作。 |
| `getSettings` | 已保存的设置；密码永不包含在内（仅 `hasPassword`）。 |
| `saveSettings` | 校验并持久化设置（合并语义见上）；返回生效后的配置。 |

传输方式参见 [Worker（JSON-RPC）](/zh/plugins/worker)，清单 schema 参见[清单](/zh/plugins/manifest)。

## 安全说明

- **登录密码只保存在插件的私有数据目录**（`settings.json`）中，支持 POSIX 权限的文件系统上按仅属主可读写创建；Windows 上以数据目录所属用户配置文件的 ACL 为边界。
- **密码永不通过 RPC API 返回**（仅 `hasPassword`），永不写日志，也永不出现在错误消息里。每次打开窗口时密码只随 `kiosk_open` 的 `login` 对象离场一次，此后只在桌面应用内部使用。
- **大屏窗口不是操作系统级锁定。** Alt+F4 与操作系统组合键仍然可达桌面；`autoRelaunch` 开启时，关闭窗口只会让它重新出现。真正的锁定请使用操作系统的 kiosk / 指定访问（assigned-access）功能。

## 局限

- **必须有智流平台桌面版。** Web（浏览器）模式无法打开大屏窗口；该插件面向安装在显示大屏的电脑上的桌面端。
- 泄漏速度快于采样间隔的大屏仍可能拖垮页面——守卫会刷新它，看门狗会重开窗口，但崩溃本身无法预防。
- 自动登录无法处理验证码、短信验证码或 SSO 弹窗。非标准登录表单请配置字段选择器；否则应依赖持久分区保持会话存活，而不是依赖重新登录。

## 本地验证

```bash
./mvnw -B -pl OfficialPlugins/plugin-webkiosk test
```

测试完全运行在内存中的 broker 替身与本地 HTTP 桩之上——**任何测试都不会启动浏览器，也不会触碰真实的大屏窗口**。

## 后续步骤

- [插件概述](/zh/plugins/overview) —— 随产品发布的官方插件集合。
- [内置浏览器能力](/zh/plugins/official-browser) —— 自动化能力，职责不同。
- [UI 微前端](/zh/plugins/ui-microfrontend) —— 面板如何加载在沙箱 iframe 中。
