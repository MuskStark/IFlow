---
title: 构建与部署
description: 将遵循约定的 FengYu 插件构建为原子写入的 .fyp 包及校验和。
lang: zh
---

# 构建与部署

Toolchain 2 从标准布局构建所有插件。旧版独立配置文件（已统一为 `manifest.json`）与任意构建命令数组已移除。

## 项目与包布局

Worker 源码插件包含 `manifest.base.json`、语言契约、可选 Flow/i18n 增量，以及位于
`ui-src/package.json` 的 UI。纯 UI 的 manifest-first 插件可改用 `manifest.json`。打包后的
`.fyp` 始终只有一份编译后的 `manifest.json`，以及：

```text
manifest.json
ui/
  index.html
backend/
  worker.jar | worker.py | worker[.exe]
```

UI 命令来自项目标准 scripts：`dev`、可选的 `test`、`build` —— 脚手架项目用 npm，仓库内官方插件用
Yarn 4（经 `packageManager` 锁定版本）。Worker 遵循各语言约定：Java 通过最近的 Maven
Wrapper，Python 运行测试并打包 `worker.py`，Go 运行测试并构建唯一的原生可执行文件。

## 生命周期

```bash
fengyu check .
fengyu build .
```

`build` 会按需安装 UI 依赖，运行测试（除非指定 `--skip-tests`），构建 UI 与 Worker，暂存
纯运行时文件，校验 manifest、UI 与 JAR，最后原子写入：

```text
dist/<plugin-id>-<version>.fyp
dist/<plugin-id>-<version>.fyp.sha256
```

使用 `--out <file>` 选择其他归档路径。构建失败会清理临时 staging 与归档文件。

外部 Java 插件通过生成的 `.mvn/settings.xml` 解析独立版本的 Worker SDK。设置具有
`read:packages` 权限的 `FENGYU_GITHUB_TOKEN` 或 `GITHUB_TOKEN`；凭据只经环境传递，绝不写入项目。

## 官方插件

```bash
node toolchain/cli/bin/fengyu.mjs build OfficialPlugins/plugin-markdown
node toolchain/cli/bin/fengyu.mjs build OfficialPlugins/plugin-excel
node toolchain/cli/bin/fengyu.mjs build OfficialPlugins/plugin-email
node toolchain/cli/bin/fengyu.mjs build OfficialPlugins/plugin-offlinepython
```

通过宿主插件市场 UI 或 `POST /api/plugin-packages/upload` 安装 `.fyp`（已弃用的
`/api/plugin-market/upload` 别名仍会转发）。宿主会在注册前校验归档
限制、路径、manifest、UI 入口和 Worker 结构。

## 发布者签名

官方 `.fyp` 包与 fleet `app` 包（便携版 zip）均使用生产 Ed25519 发布者密钥
`iflow-publisher-2026` 签名。对应的公钥随宿主捆绑在
`FengYu/src/main/resources/plugin/trusted-publishers.json`（namespaces 为 `fan.summer.`
和 `app`）；运维可通过运行时根目录的 overlay 文件 `trusted-plugin-publishers.json`
追加信任锚点。已部署的终端只信任捆绑密钥与该 overlay——信任锚点绝不通过 fleet
通道下发，因此无法通过这些锚点校验的签名会在安装时被拒绝。

- **签名插件** —— `scripts/sign-official-plugins.sh` 会为每个 `dist/*.fyp` 在旁边写入
  `<archive>.sig.json`，并在签名之后刷新 `.sha256` sidecar（顺序很重要：seeder 会校验
  checksum sidecar，过期则插件被跳过）。发布流水线自动执行；本地开发可用
  `PLUGIN_SIGNING=off` 跳过签名。
- **签名应用包** —— `scripts/sign-release-package.sh <zip>` 写出 `<zip>.sig.json`
  （与插件相同的 sidecar 格式：`{algorithm, keyId, sha256, signature}` —— 对原始字节
  的 base64 Ed25519 签名）以及 `<zip>.sha256`。本地构建的 Windows 便携版 zip 在上传到
  fleet 控制台前必须用它签名。
- **私钥** —— `release/publisher/iflow-publisher-2026.pem`（已 gitignore，权限 600）。
  CI 通过 `PLUGIN_PUBLISHER_KEY_B64` Actions secret 注入。绝不提交、打印或外发。
- **轮换** —— 生成新密钥（`openssl genpkey -algorithm ed25519`），把新公钥 PEM 作为新的
  `keys[]` 条目加入 `trusted-publishers.json`（并放到 license 服务器
  `<data-dir>/publishers/*.pem`），更新 secret，重建并重签，最后在旧密钥不再用于签名时
  将其 key id 加入 `revokedKeys[]`。
