# 变更记录

记录 dsh-imi 的用户可见变更；格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循语义化版本。

## [0.2.1] - 2026-12-14

### 变更

- 兼容 DSH 0.2.2-rc.5 与 0.3.0-rc.1 两个版本：`sessionProjections` 消费改为按方法
  feature-detect（`getProjections` 优先，0.2.2-rc.5 回落 `snapshot`）。
- agent preset 官方声明改为启动时从宿主 DSH 安装运行时读取
  （`@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`），不再携带离线生成的静态声明
  数据——升级或切换 DSH 版本无需重新发布 dsh-imi；`yaml` 成为运行时依赖。

### 修复

- 静态 preset 声明与 DSH 版本错配导致默认配置建不了会话（首条消息只回
  `[INFO] 消息已丢弃。`）的问题从根上消除。

## [0.2.0] - 2026-12-14

### 新增

- backend：企业微信（`wecom`）、钉钉（`dingtalk`）、Discord（`discord`）、Slack（`slack`）、
  WhatsApp（`whatsapp`），以及仅测试用的 `manual`。
- 窗口固定：输出点固定在启动后首条有效输入所在的聊天，之后仅 `/set-window-here`
  （backend 自有命令）可切换；其它聊天的输入静默忽略。
- 输出：回合结束提示（`turn/end` 非 `completed`）、压缩块 K 实时输出与
  `/show-compact-summary <行数>`（取代 `/show-compact`）、非预期工具事件的 `[WARNING]`
  提示、工具调用 `callId` 标注。
- 状态：`running → idle` 时撤回尚未被领取的输入；状态判定以未结算消息计数为准。
- `/show-thinking [on/off] [行数]` 支持指定行数。
- 包导出新增 `@deepseek-harness-imi/dsh-imi/command-catalog`。

### 变更

- 核心改为 TypeScript：入口与导出从 `src/*.mjs` 改为 `dist/*.js`（`main` / `exports`
  已更新；直接 import 内部路径的用法需改为包导出）。
- 核心架构改为单一事件队列 + 单串行处理循环 + 独立 send actor；审批/问卷交互事件化，
  提示投递失败按 fail-closed 处理。
- 对齐 DSH 0.3.0-rc.1：`sessionProjections.getProjections()` 取代已废弃的 `snapshot()`；
  agent preset 声明按新版重新生成。
- 飞书 SDK `@larksuiteoapi/node-sdk` 改为 devDependency：它的传递依赖 `protobufjs` 带
  install script，会让 DSH 的 pnpm 拒绝 `dsh plugin add`。npm 安装后使用飞书 backend 需按
  [飞书文档](backends/feishu/docs/README.md)手动安装到包目录；源码安装不受影响。

### 修复

- Discord backend 接受宿主注入的可调用 `ctx.logger`（之前按 `typeof === 'object'`
  判断会拒绝启动）。
- `setup-profile` 在仓库没有 `dist/` 时提前给出构建提示，而不是在 `--dump-config`
  深处报错。

## [0.1.0] - 2026-12-08

- 首个 npm 版本：核心（窗口/会话、输入、交互、输出流控、agent preset）与
  fake-tui / QQ / 微信 / Telegram / 飞书 backend。

[0.2.0]: https://github.com/atomic-kernel/dsh-imi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/atomic-kernel/dsh-imi/releases/tag/v0.1.0
