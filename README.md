# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** —— 把聊天软件变成 DSH 的远程入口。

[![npm](https://img.shields.io/npm/v/@deepseek-harness-imi/dsh-imi.svg)](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![Status](https://img.shields.io/badge/status-early%20preview-orange.svg)](#项目状态)

> **DSH 在终端里很强。但你不总在终端前。**
>
> 用 QQ、微信、企业微信、钉钉、Discord、Slack、Telegram 或 WhatsApp，
> 完整操作跑在自己机器上的 DeepSeek Harness：
> 对话、工具、审批、问卷、会话、模型、preset 都在聊天窗口里完成。
> 不需要公网 IP，不需要浏览器，也不是另一个 agent runtime。

**一个 dsh 进程 = 一个 backend = 一个 bot 账号 = 一个前台窗口 = 最多一个会话。**

[核心设计](#核心设计理念) · [差异与特色](#和现有项目有什么不同) · [谁需要它](#谁需要它) · [谁不需要它](#谁不需要它) · [快速开始](#快速开始)

## 核心设计理念

dsh-imi 的出发点不是再做一个聊天机器人，而是**给 DSH 换一个界面**。围绕这个目标，设计上坚持六件事：

1. **只做界面，不做能力。** Agent、工具、会话、权限、模型路由、preset 全部来自 DSH 宿主；dsh-imi 不重写、不复制。
2. **能力完整，不是阉割版。** bash、文件读写、搜索、job、goal、subagent、skills、审批、问卷、会话切换都在；不是只做问答的玩具。IM 界面本身的限制（图片 / 附件 / 富文本 / 线程）见[限制](#限制)。
3. **只有文本过界。** core 不知道平台 message id、发送者、群 / 私聊；backend 不知道 DSH 会话和命令语义。一次用户气泡 = 一次 core 输入。
4. **单窗口、单 bot、单会话。** 一个进程 = 一个 backend = 一个 bot = 一个窗口 = 最多一个会话；边界清晰，行为可预测。
5. **默认照 dsh-tui。** 用户可见行为尽量对齐 dsh-tui；IM 映射不了的行为先记录再决定，不自行发明。
6. **异常从简，文档先行。** 正常路径优先；异常只保证用户知道；`docs/` 是唯一实现基线。

> 一句话：**在 agent 能力上，你在 DSH 里怎么干活，在 IM 里就怎么干活；变的只是入口。**

## 和现有项目有什么不同

DSH-IM 生态里已经有不少优秀项目。它们大多走“Web / Desktop 里的多账号、多会话、富媒体 IM 平台”路线；dsh-imi 选择的是另一条路：**CLI / profile、单 bot、单窗口、纯文本**，并把 dsh-tui 的行为和输出语义做深。

| 项目 | 强项 | 更适合 |
|---|---|---|
| [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im) | 10+ 渠道、多 bot、多会话、富媒体、图形化设置、活跃社区 | 要全渠道、多账号、图形化 |
| [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot) | 腾讯官方、QQ 单渠道、按用户 / 群独立会话、原生按钮 | 只要 QQ，要官方支持 |
| [MichengAI/dsh-im-connect](https://github.com/MichengAI/dsh-im-connect) | 9 渠道、多账号、图形化设置 | Web 用户、多平台 |
| [SoledadAki/dsh-im-qq-wechat](https://github.com/SoledadAki/dsh-im-qq-wechat) | 5 渠道、Web 插件、文本任务 | 微信 / QQ 文本任务 |
| [zhuiyueya/dsh-im-gateway](https://github.com/zhuiyueya/dsh-im-gateway) | 25+ 渠道、按聊天隔离会话 | 平台覆盖优先 |
| **dsh-imi（本项目）** | CLI / profile、单 bot / 单窗口 / 单会话、纯文本、dsh-tui 行为、可替换 backend | 一个人、单 bot、CLI / headless、要 dsh-tui 习惯 |

> 渠道、功能会变化，以各项目 README 为准；这里只比较形态，不比较“谁更强”。
> 群聊伙伴 / 客服方向可以看 [zaofan-make/dsh-qqbot](https://github.com/zaofan-make/dsh-qqbot)；dsh-imi 明确不做这个方向。

### 我们的取舍

- **不追求渠道数量**：当前做 QQ、微信、Telegram、飞书、企业微信、钉钉、Discord、Slack、WhatsApp 和 fake-tui；要 10–25+ 渠道，选上面的多平台项目。
- **不追求多账号 / 多会话**：一个进程一个 bot、一个窗口一个会话；要多人隔离、群聊伙伴、客服，选多会话 / 多账号项目。
- **不追求富媒体**：只处理文本；要图片、文件、语音、流式卡片，选对应项目。
- **追求的是**：CLI / headless 部署、dsh-tui 行为对齐、完整块 / FIFO / footer 的文本输出、极简 backend 合同、可复现验收。

### 特色

- **CLI / profile 优先**：不需要 Web / Desktop 设置页；一个 profile 启动一个 bot。
- **dsh-tui 行为对齐**：命令、preset、preset-patch 同形；输出和状态语义按 dsh-tui 建模。
- **单窗口模型**：一个 bot、一个窗口、最多一个会话，边界清晰。
- **文本输出工程**：完整块、FIFO、临时零间隔、footer，适合手机阅读。
- **可替换 backend**：三个导出函数加一个注入回调接一个平台；QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp / fake-tui 之外可以自己接。

## 从 dsh-tui 迁移：几乎无缝

如果你已经在用 dsh-tui，dsh-imi 可以沿用大部分命令、会话和 preset 配置；主要变化是输出窗口从终端变成 IM。

| 你在 dsh-tui 里的习惯 | 在 dsh-imi 里 |
|---|---|
| `standard` / `ptc` / `minimal` / `cordis` presets | 一样，`/preset` 切换 |
| 第一条会创建会话的消息建会话 | 一样 |
| `/new`、`/resume`、`/sessions`、`/status` | 一样 |
| `/model`、`/effort`、`/permission`、`/show-*`、`/output-interval` | 一样 |
| preset-patch 配置 | 同形，只改 `name` |
| 偏好文件的默认值语义 | 一样；当前会话的应用规则见[命令与配置](docs/requirements/commands-and-config.md) |

迁移三步：

1. 用源码创建 dsh-imi profile（见[快速开始](#快速开始)）。
2. 把 dsh-tui profile 里的 preset-patch 行复制过来，只改 `name`。
3. 选择 backend，启动。

```yaml
# dsh-tui:
#   name: '@deepseek-harness-tui/dsh-tui/preset-patch'
# dsh-imi: 只改这一行，config 完全不变
- insert:
    - id: my-preset-patch-standard
      name: '@deepseek-harness-imi/dsh-imi/preset-patch'
      config:
        preset: standard
        config:
          compaction-basic:
            headroomTokens: 0
```

需要适应的差异：

- 没有 TUI 面板、dock、可回滚 transcript；输出进入 IM。
- 没有 Ctrl+Enter“打断并立即发送”；用 `/esc` 分层取消。
- `/stop`、`/cancel` 不存在，统一用 `/esc`；`/whoami` 不提供。
- `/new`、`/resume` 会 dispose 旧会话，不保留后台会话；`/resume` 不重放历史。
- 只处理文本；图片、附件、富文本、线程暂不支持。
- dsh-tui 自带的 `liangshen` preset 不在 dsh-imi 名册中；依赖它的话需要换成官方四个 preset 之一。

这些差异不影响 agent 能力，只影响操作方式。

## 从 dsh web / desktop 迁移：极低学习成本

dsh-imi、DSH Web、DSH Desktop 都是 DSH 的前端；模型、工具、会话、权限、preset 是同一套。你不需要学新的 agent 概念，只需要把浏览器 / 桌面窗口换成聊天窗口。

| 你已经会 | 在 dsh-imi 里 |
|---|---|
| `/new`、`/resume`、`/sessions` | 一样 |
| 审批 | 回复 `允许` 或 `拒绝` |
| 问卷 | 回复选项序号，或 `/reply <自定义回答>` |
| `/model`、`/effort`、`/permission`、`/preset` | 一样 |
| 工具调用 / 结果 | 在聊天里按块显示 |

迁移只需要：装 profile、选 backend、配 `allowedUsers`、启动。没有新的 agent 配置，也没有新的会话格式；原来的 DSH 会话仍然可以 `/resume`。

需要适应的差异：

- 没有富卡片、文件上传、侧边面板；输出是纯文本 / markdown。
- 一个窗口只维护一个会话；没有后台会话面板。
- 窗口固定在某个聊天（首条有效消息自动固定，`/set-window-here` 可切换）；其它聊天的输入被忽略。

## 谁需要它

一句话：**需要在 IM（QQ、微信等）里完整操控 DSH（不是简化版 / 阉割版）、并且真的要用它干活的人。**

| 你需要它，如果你… | 为什么 |
|---|---|
| 只能用 QQ / 微信等 IM，或远程办公软件操作 DSH | 聊天窗口就是入口；不需要 SSH、公网 IP、浏览器 |
| 需要 DSH 的完整能力 | 不是问答玩具；bash、文件读写、job、goal、subagent、skills、审批、问卷都在 |
| 已经在用 dsh-tui / Web / Desktop | 命令、会话、preset 习惯可迁移 |
| 想把 DSH 接到自己的 IM | backend 合同只有三个导出函数加一个注入回调；换平台只换 backend |
| 需要“干活”而不是“陪聊” | 目标是完成真实任务，不是角色扮演 / 客服 |

典型场景：

- 通勤路上用手机让 agent 改代码、跑测试。
- 工作环境只允许 IM / 远程办公软件，不能开终端或浏览器。
- 出差时用手机审批危险操作、回答模型提问。
- 把家里机器上的 DSH 当成随时在线的远程开发助手。

## 谁不需要它

dsh-imi 不是通用的 IM 聊天机器人平台。下面这些需求，它不合适：

| 你的目标是… | 为什么 dsh-imi 不合适 |
|---|---|
| 群聊伙伴 / 角色扮演 bot | 单窗口单会话，不做多人隔离和长期群人格 |
| 客服 / 多用户机器人 | 没有多租户、按用户路由、工单 / 知识库；窗口固定在单一聊天 |
| 图片 / 附件 / 富文本 / 线程为主的交互 | 当前只处理文本 |
| 多账号 / 多会话并行 | 一个进程一个 bot、一个窗口一个会话 |
| 只需要普通问答 | 直接用普通聊天机器人更简单；dsh-imi 的价值在完整 DSH 能力 |

> 可以在群里 `@bot` 使用，但它是“一个人操作自己的 DSH”，不是群聊伴侣 / 客服系统。

## 在聊天里能做什么

| 你想做的事 | 在聊天里 |
|---|---|
| 让 DSH 改代码 / 跑命令 | 直接发消息；工具调用与结果按块显示 |
| 批准危险操作 | 回复 `允许` 或 `拒绝` |
| 回答模型提问 | 回复选项序号，或用 `/reply <自定义回答>` |
| 换项目目录 | `/new ~/code/project` |
| 回到之前的会话 | `/sessions` 查看，`/resume <序号>` 恢复 |
| 查看当前状态 | `/status`，或看每条输出的 footer |
| 中断当前回合 | `/esc` |
| 固定输出窗口 | 在目标聊天发 `/set-window-here`（启动后首条有效消息自动固定） |

## 聊天里的样子

> 示意；实际输出受 `/show-*`、`markdown`、工具和配置影响。

```text
你  帮我看看 README 里的命令有没有过时
bot [思考] · 1s
    我先对照命令目录检查一遍。
    [read] README.md
    ...
    ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s

bot [审批] bash
    原因：运行 npm test 验证命令
    回复：允许 / 拒绝；/esc 拒绝
你  允许
bot [bash] (npm test)
    ...
```

## 快速开始

### 环境

- Node.js >= 22
- 已安装 DeepSeek Harness，`dsh` 在 `PATH` 中（当前按 0.2.2-rc.5 与 0.3.0-rc.1 验证；preset 声明从宿主安装运行时读取，升级 DSH 无需重新构建）
- 一个可用的 IM backend：QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp 凭据，或本地 fake-tui

### 安装

从 npm 安装（推荐）：

```sh
dsh plugin --profile imi add @deepseek-harness-imi/dsh-imi
```

npm 方式不需要 clone、`npm install` 或 `setup-profile`；装完后直接看下面的
[选择 backend 并启动](#选择-backend-并启动)。DSH Web 也可以在 **Plugins → Add plugin**
里填入包名安装，效果相同。

从源码安装：

```sh
git clone https://github.com/atomic-kernel/dsh-imi.git
cd dsh-imi
# 源码方式：QQ/微信/飞书/企业微信/钉钉 backend 有运行时依赖，先在仓库根安装
# 环境设置了 NODE_ENV=production 时需加 --include=dev，否则 TypeScript 不会安装
npm install

# 从源码构建 dist（TypeScript 源码必须先构建；插件入口与命令目录都在 dist）
npm run build

# 创建 profile，并写入完整配置（默认 fake-tui）
node scripts/setup-profile.mjs imi

# 只看会写入什么，不执行安装
node scripts/setup-profile.mjs imi --dry-run
```

`setup-profile` 会调用 `dsh plugin --profile imi add <仓库路径>`，然后把完整配置写入
`~/.dsh/profiles/imi/cordis.patch.yml`；设置了 `DSH_HOME` 时使用
`$DSH_HOME/profiles/imi/`。

WhatsApp 的 Baileys 与飞书的 `@larksuiteoapi/node-sdk` 都不随 npm 包依赖发布（源码安装时
飞书 SDK 由仓库根 `npm install` 带上）；通过 npm 安装后，使用这两个 backend 前按
[WhatsApp 文档](backends/whatsapp/docs/README.md) / [飞书文档](backends/feishu/docs/README.md)
手动安装到包目录，WhatsApp 还需确认 GPL/native 风险。

### 选择 backend 并启动

编辑 profile 的 `cordis.patch.yml`，把 `backend` 改成
`qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` / `fake-tui`，
按对应 backend 文档替换 backend 专用键并填入凭据，然后：

```sh
dsh --profile imi
```

默认生成的 fake-tui 配置：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    outboundQuote: none
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    toolSettleDelayMs: 500
    argsLineWidth: 150
    toolResultsLineWidth: 500
    textResultsLineWidth: 10000
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
    markdown: false
    outputIntervalSec: 0
```

fake-tui 用于本地联调，需要先启动 fake chat server，并设置 `usernameEnv` / `passwordEnv`
指向的环境变量；QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp 按各自文档设置凭据。各 backend 的配置、
登录和限制见下方文档。

## Backends

| backend | 连接方式 | 场景 | 状态 |
|---|---|---|---|
| `fake-tui` | 本地 fake chat server | 开发、验收 | 内置 |
| `qq` | QQ 开放平台 Bot | 群聊 / 私聊，文本 | 已实现；真机联调进行中 |
| `wechat` | 微信个人号 iLink | 私聊，文本 | 已实现；真机联调进行中 |
| `telegram` | Telegram Bot API 长轮询 | 私聊 / 群聊，文本 + 引用 + forum topic | 已实现；真机联调进行中 |
| `feishu` | 飞书企业自建应用长连接 | 私聊 / 群聊，文本 + 引用 + 话题 | 已实现；SDK 需手动安装；真机联调进行中 |
| `wecom` | 企业微信智能机器人官方 WebSocket | 私聊 / 群聊 @，文本 + 引用 | 已实现；真机联调进行中 |
| `dingtalk` | 钉钉 Stream Mode 长连接 | 私聊 / 群聊 @，文本 + 引用 | 已实现；真机联调进行中 |
| `discord` | Discord Gateway v10 + REST v10 | 私聊 / 服务器频道 @，文本 + 引用 | 已实现；真机联调进行中 |
| `slack` | Slack Socket Mode + Web API | 私聊 / 频道 @，文本 + thread 输出点 | 已实现；真机联调进行中 |
| `whatsapp` | WhatsApp Web（Baileys QR） | 自聊 / 私聊 / 群 @，文本 + 引用 | 已实现；需手动装 Baileys；真机联调进行中 |

- 全部 backend 首版都只处理文本；暂不支持图片、附件、语音、富文本和交互卡片。
- Telegram forum topic 与飞书话题只作为**输出点路由**，不拆会话、不提供线程面板。
- 企业微信 / 钉钉 / Discord / Slack / WhatsApp 首版不实现卡片、按钮、流式编辑、
  Thread 创建、媒体、已读/typing；仅企业微信和钉钉分别依赖官方 SDK。
- 飞书 SDK `@larksuiteoapi/node-sdk` 不随 npm 包依赖发布：它的传递依赖 `protobufjs` 带
  install script，会让 DSH 的 pnpm 拒绝安装；npm 安装后按飞书文档手动装到包目录。
- QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp 都有平台额度或频率限制，多工具回合建议先用
  `/show-tools` 降低气泡数，或用 `/output-interval` 聚合输出。
- 新增平台只需要实现一个 backend：连接、过滤、引用、输出点与窗口固定、分段和发送。
- 配置、登录和限制见各自文档：[fake-tui](backends/fake-tui/docs/README.md)、
  [QQ](backends/qq/docs/README.md)、[WeChat](backends/wechat/docs/README.md)、
  [Telegram](backends/telegram/docs/README.md)、[Feishu](backends/feishu/docs/README.md)、
  [企业微信](backends/wecom/docs/README.md)、[钉钉](backends/dingtalk/docs/README.md)、
  [Discord](backends/discord/docs/README.md)、[Slack](backends/slack/docs/README.md)、
  [WhatsApp](backends/whatsapp/docs/README.md)。

## 它是怎么工作的

```text
IM 客户端 ◄──► IM 平台 / 网关
                    ▲
                    │ bot 连接 / 入站事件 / send
┌───────────────────┴──────────────────────────────┐
│ dsh 进程（一个进程 = 一个 bot = 一个窗口）        │
│                                                  │
│  ┌─────────────────┐   文本   ┌───────────────┐  │
│  │ dsh-imi 核心    │◄────────►│ backend       │  │
│  │ 窗口/命令/审批  │  回调    │ 连接/过滤/发送│  │
│  │ 输出/会话       │  注入    │ 分段/引用     │  │
│  └────────┬────────┘          └───────────────┘  │
│           │ DSH Host API（进程内）                │
│  ┌────────┴───────────────────────────────────┐   │
│  │ DeepSeek Harness：agent / tools / session  │   │
│  └────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────┘
```

前后端只通过文本和三个导出函数 + 一个注入回调互相调用（依赖方向单向：core → backend）：

```js
// backend -> core：一条有效用户气泡（core 在 start 时注入的回调）
input(text)

// core -> backend：生命周期与发送
imi_backend_start(config, { logger, input })
imi_backend_send(text)   // 串行：core 保证上一次 settle 后才发起下一次
imi_backend_stop()
```

- **只有文本过界**：core 不知道平台 message id、群 / 私聊、输出点；backend 不知道 DSH 会话和命令语义（唯一例外：`/set-window-here`）。
- **一次用户气泡 = 一次 `input()` 回调 = 一次 dsh-tui 输入框 Enter**，不拆不并。
- **一次 `send` = 一条逻辑消息**：backend 按平台限制分段、保序、有限时间返回。
- **窗口固定**：backend 在首条有效输入或 `/set-window-here` 时固定输出点；固定后其它聊天的输入在 backend 被静默过滤，core 无感知。
- 完整合同见 [backend 合同](docs/design/backend-contract.md)。

### 工程特色

- **文本协议**：三个导出函数加一个注入回调接一个平台；没有 RPC、没有平台对象泄漏。
- **可复现验收**：fake-tui（本地聊天）+ fake-gateway（模拟模型网关）+ L3 真实链路。
- **文档先行**：`requirements / design / research` 三层；行为改动先改需求文档。
- **为 IM 设计输出**：完整块、FIFO、临时零间隔、footer 指标，避免工具输出刷屏。

## 命令

```text
/help
/new [路径]
/resume <序号|id>
/sessions
/status
/model [provider/model]
/models
/effort <effort>
/permission [名称]
/preset [id|status]
/esc
/skills
/goal ...
/compact
/output-interval <秒>
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] [行数]
/show-compact-summary <行数>
/show-subagent-result [on/off]
/set-window-here
```

- `/esc` 替代 `/stop`、`/cancel`；一次 `/esc` = 按一次 Esc 键，分层处理：
  审批 > 问卷 > 中断 turn > 取消 idle 手动压缩 > 无动作。
- `/set-window-here` 是唯一由 backend 处理的命令（core 不感知，`/help` 不列）：把窗口固定到当前聊天；启动后首条有效消息也会自动固定，固定后其它聊天的输入被静默忽略。
- `/reply` 不是命令；只在问卷等待时作为自定义回答语法。
- 未注册的 `/xxx` 不报错：running 时作为插话，空闲时作为 followup 进入模型。
- running gate、参数、回复和失败文案见 [命令与配置](docs/requirements/commands-and-config.md)。

## 配置

常用通用键：

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | 必填 | backend 短名：`fake-tui` / `qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` |
| `provider` / `model` | DSH 默认 | 偏好缺失时的默认路由 |
| `reasoningEffort` | `max` | 偏好缺失时的默认推理强度 |
| `permissionPreset` | DSH 默认 | 偏好缺失时的默认权限 |
| `preset` | `standard` | 新会话的默认 agent preset |
| `markdown` | `false` | 输出使用 markdown 模式 |
| `separator` | `〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎` | plain 模式的段 / 块分隔行 |
| `toolSettleDelayMs` | `500` | 工具调用合并窗口 |
| `outputIntervalSec` | `0` | 输出聚合间隔；0 = 立即发送；`window.json` 有有效值时优先 |
| `argsLineWidth` / `toolResultsLineWidth` / `textResultsLineWidth` | `150` / `500` / `10000` | 单行最大字符数 |

偏好文件位于 `~/.dsh-imi/`：

```text
model.json           { provider, model }
effort.json          { reasoningEffort }
permission.json      { permissionPreset }
agent-preset.json    { preset }
window.json          { outputIntervalSec, showTools, showToolsResult,
                       showThinking, showCompactSummary, showSubagentResult }
```

model/effort/permission/preset 用户级共享，只保存“下一次新会话的默认值”，不会覆盖另一个 bot 进程的活动会话。
`window.json` 保存 `/output-interval` 与 `/show-*` 的窗口属性，启动时恢复；`last-used.json` 是 `/sessions` 的最近使用索引。
完整配置键与默认值见 [命令与配置 §5](docs/requirements/commands-and-config.md#5-配置键与默认值)。

## 项目状态

dsh-imi 处于 **early preview**：核心行为、配置和文档都可能调整。

- npm：[`@deepseek-harness-imi/dsh-imi`](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi) 已发布，全部 backend 随包发布；变更见 [CHANGELOG.md](CHANGELOG.md)。
- 核心模块（窗口 / 会话、输入、交互、输出流控、agent preset）已完成。
- 测试分层：核心单测、需求验收（L1/L2）、backend 单测、fake-gateway；L3 真实链路已通过（默认 opt-in，不阻塞普通测试）。
- QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp backend 已实现；真实账号联调（扫码 / token / 应用权限 / 长连接、被动回复、平台额度、`context_token`）仍在进行。WhatsApp 的 Baileys 与飞书的 SDK 依赖需按文档手动安装。
- 生产环境使用前请设置 `allowedUsers` 白名单，并先小范围验证。

## 限制

- 一个进程只跑一个 backend / 一个 bot / 一个窗口 / 最多一个会话；多 bot 用多个进程。
- 插件随 dsh 同一次启动加载（profile 方式）；不支持向已经运行的 dsh 热加载。
- 审批 / 问卷是模态：等待时普通消息、命令和插话暂停，只接受合法答案和 `/esc`（例外：`/set-window-here` 由 backend 处理，模态期间可切换窗口）。
- `/new`、`/resume` 切换会 dispose 旧会话，不保留后台会话；`/resume` 不重放历史。
- 暂不支持图片、附件、语音、富文本和交互卡片；只处理文本。
- 窗口固定在聊天上：启动后首条有效消息自动固定；之后只有 `/set-window-here` 能切换（任何聊天都可用，受 `allowedUsers` 约束），其它聊天的输入被静默忽略。固定后输出不再串到别的聊天框；切换瞬间已在途的消息仍送达旧窗口。**`allowedUsers` 为空时任何群成员都可抢窗口，生产环境必须填白名单。**
- 已经开始第一个 turn 的会话不能原地切换 preset，只能保存为下一次新会话默认。
- L3 真实链路默认不跑，需要显式开启。
- Telegram forum topic 与飞书话题只作为**输出点路由**，不拆会话、不提供线程面板。
- 平台额度或频率限制：QQ 被动回复约 C2C 4 条/60 分钟、群 5 条/5 分钟；微信约 10 条 `sendmessage`/每个 `context_token`；Telegram 群约 20 条/分钟；飞书参考约 5 条/秒/chat；Discord 按 429/`Retry-After`；Slack 约 1 条/秒/频道；钉钉 `sessionWebhook` 有时效；企业微信有主动消息时效。多工具回合建议用 `/show-tools` 降低气泡数，或用 `/output-interval` 聚合输出。
- 新 backend 首版只发纯文本，不渲染 Markdown 富文本，也不提供审批/问卷按钮卡片；审批/问卷仍用 core 的文本模态。
- WhatsApp 使用 Baileys（非官方 WhatsApp Web 协议），有账号风控/ToS 风险；默认只响应自己的 self-chat，`open` 模式会把 agent 与审批能力开放给能私聊该账号的人。Baileys 需手动安装，且其传递依赖含 GPL/native 组件。

## 文档

- [文档索引](docs/README.md)
- [CHANGELOG.md](CHANGELOG.md)：版本与变更记录。
- [需求](docs/requirements/README.md)：窗口 / 会话、输入 / 插话 / `/esc`、审批 / 问卷、输出流控、状态、footer、工具渲染、命令、preset。
- [设计](docs/design/README.md)：设计原则 / 边界、backend 合同、FIFO / 流控 / 发送链。
- [研究](docs/research/README.md)：DSH / dsh-tui 的事件序列、异步、压缩、输入、输出通道、思考、工具、指标。
- [fake-tui backend](backends/fake-tui/docs/README.md)：本地 fake chat server / TUI，配置与验证。
- [QQ backend](backends/qq/docs/README.md)：QQ 开放平台 Bot 配置、登录、额度与限制。
- [WeChat backend](backends/wechat/docs/README.md)：微信个人号 iLink 扫码登录、私聊与限制。
- [AGENTS.md](AGENTS.md)：仓库协作与编码原则。
- [fake-tui 协议](backends/fake-tui/docs/protocol.md)：fake chat server / TUI 的帧、认证、群组、消息、事件、错误码。
- [QQ 协议](backends/qq/docs/protocol.md)、[WeChat 协议](backends/wechat/docs/protocol.md)。
- [Telegram backend](backends/telegram/docs/README.md)：BotFather token、长轮询、群 @ / 引用 / topic；协议见 [protocol.md](backends/telegram/docs/protocol.md)，登录检查见 [login/README.md](backends/telegram/login/README.md)。
- [Feishu backend](backends/feishu/docs/README.md)：企业自建应用、长连接、权限、引用 / 话题；协议见 [protocol.md](backends/feishu/docs/protocol.md)，凭据检查见 [login/README.md](backends/feishu/login/README.md)。
- [企业微信 backend](backends/wecom/docs/README.md)：智能机器人 WebSocket、botId/Secret、群 @ 与引用；协议见 [protocol.md](backends/wecom/docs/protocol.md)。
- [钉钉 backend](backends/dingtalk/docs/README.md)：企业内部应用 Stream Mode、Client ID/Secret、sessionWebhook；协议见 [protocol.md](backends/dingtalk/docs/protocol.md)。
- [Discord backend](backends/discord/docs/README.md)：Gateway v10 + REST v10、MESSAGE_CONTENT、群 @ 与引用；协议见 [protocol.md](backends/discord/docs/protocol.md)。
- [Slack backend](backends/slack/docs/README.md)：Socket Mode、Bot/App Token、DM / app_mention / thread；协议见 [protocol.md](backends/slack/docs/protocol.md)。
- [WhatsApp backend](backends/whatsapp/docs/README.md)：Baileys QR 登录、self-only/allowlist/open、引用；需手动安装依赖；协议见 [protocol.md](backends/whatsapp/docs/protocol.md)。

## 参与贡献

欢迎 issue、PR 和新的 backend。开始之前：

- 先读 [docs/README.md](docs/README.md)；需求文档是行为基线，改动用户可见行为时请同步更新。
- 跑测试：`npm test`。
- L3 真实链路（opt-in）：`DSH_IMI_REAL_CHAIN=1 DSH_IMI_REAL_CHAIN_READY=1 npm test`，需要本地 DSH 环境。
- 不要提交凭据、token、`~/.dsh-imi` 偏好文件或真实聊天记录。
- 新增 backend 请附带 `docs/`、测试和配置说明；用户可见格式以 [backend 合同](docs/design/backend-contract.md) 为准。
- PR 尽量小而聚焦；行为和文档不一致时，先讨论再改。

## 参考与致谢

设计与 API 参考了 `xmanrui/dsh-im`、`tencent-connect/dsh-qqbot` 等项目的设计与 DSH 自带文档；
代码为独立实现，未复制上述项目的源码。

如果 dsh-imi 对你有帮助，欢迎 star；也欢迎把新的 backend 接进来。

## License

[MIT](LICENSE) © 2026 dsh-imi contributors
