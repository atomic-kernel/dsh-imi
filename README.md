# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** —— 把聊天软件窗口变成 DSH 的操作界面。

**简体中文** · [English](README.en.md)

[![npm](https://img.shields.io/npm/v/@deepseek-harness-imi/dsh-imi.svg)](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![Status](https://img.shields.io/badge/status-early%20preview-orange.svg)](#项目状态)

**核心理念——只做界面，不做能力：**`dsh-imi` 的 `i`，与 cli/tui/gui 的 `i` 是一个含义。

它的定位与 [dsh-web](https://github.com/deepseek-ai/deepseek-harness)/[dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI)/[dsh-desktop](https://github.com/deepseek-ai/deepseek-harness)/[dsh-go](https://github.com/ccch1mneyyy/dsh-go) 完全一致：给用户提供一个**完整、无阉割、无添加**的dsh操作界面。与上述软件唯一的区别是：这个界面长在聊天软件（IM）里。

> 一句话：**你在 [dsh-web](https://github.com/deepseek-ai/deepseek-harness)/[dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI)/[dsh-desktop](https://github.com/deepseek-ai/deepseek-harness)/[dsh-go](https://github.com/ccch1mneyyy/dsh-go) 里怎么干活，在 微信/飞书/QQ等 里就怎么干活**

[特色与异同](#项目特色与现有项目的异同) · [快速开始](#快速开始) · [使用](#使用) · [配置](#配置)

## 项目特色与现有项目的异同

### 核心特色

- **全信息输出**：全部工具调用与结果、思考过程、子 agent 结论、压缩摘要、异步通知、状态指标（`ctx · 状态 · tps · ttft` footer）都进聊天窗口。
- **全操作能力**：会话管理、preset、permission、goal、plan、思考深度设置、问卷、审批、手动压缩、模型切换、插话、中断。
- **不做记忆和人格**：只做dsh核心的能力，不额外加功能
- **不做额外的管理面板**：以上操作均在IM软件内完成

从 [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) 迁移：几乎无缝，[preset-patch 同形迁移](#从-dsh-tui-迁移)；从 [dsh-web](https://github.com/deepseek-ai/deepseek-harness) / [dsh-desktop](https://github.com/deepseek-ai/deepseek-harness) / [dsh-go](https://github.com/ccch1mneyyy/dsh-go) 迁移：极低学习成本。

### 同类项目对比

图例：**✓** 支持（含默认关闭、可开启的功能） · **◐** 部分支持（仅部分渠道 / 只实现一部分） · **—** 文档未提及（不等于不支持） · **TODO** 暂未支持（计划中） · **✗** 不提供。前 6 列为**输出**能力，后 16 列为**操控**能力。

| 类型 | 项目 | 全工具 | 思考 | 子agent | 压缩摘要 | 异步通知 | 状态指标 | 会话创建 | 会话加载 | 回退 | fork | preset | permission | goal | plan | 思考深度 | 问卷 | 审批 | 插话 | 中断 | 手动压缩 | 模型切换 | 供应商管理 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 本项目 | **dsh-imi** | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ |
| 界面家族 | [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 界面家族 | [dsh-web / desktop](https://github.com/deepseek-ai/deepseek-harness) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 界面家族 | [dsh-go](https://github.com/ccch1mneyyy/dsh-go) | ✓ | ✓ | ✓ | — | ✓ | ◐ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| IM 生态 | [dsh-im][1] | ✓ | ◐ | — | — | ✓ | — | ✓ | ✓ | — | — | ✓ | ◐ | — | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| IM 生态 | [dsh-qqbot][2] | ✓ | — | — | — | ✓ | — | ✓ | ◐ | — | — | ✓ | — | — | — | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| IM 生态 | [dsh-im-connect][3] | ◐ | ◐ | — | — | ✓ | — | ✓ | ✓ | — | ✓ | ✓ | ✓ | ◐ | — | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | — |
| IM 生态 | [dsh-im-qq-wechat][4] | — | — | — | — | — | — | ✓ | ✓ | — | — | — | ◐ | — | — | ✓ | — | ✓ | — | ✓ | — | ✓ | — |
| IM 生态 | [dsh-im-gateway][5] | — | — | — | — | ✓ | — | ✓ | ✓ | — | — | — | — | — | — | — | ✓ | ✓ | — | — | — | — | — |

[1]: https://github.com/xmanrui/dsh-im
[2]: https://github.com/tencent-connect/dsh-qqbot
[3]: https://github.com/MichengAI/dsh-im-connect
[4]: https://github.com/SoledadAki/dsh-im-qq-wechat
[5]: https://github.com/zhuiyueya/dsh-im-gateway

dsh-imi 行里的 ✗ 只有一格：**供应商与模型管理刻意不做**（✗）——账号、API key、自定义端点属于配置中心，在宿主或其它前端完成，IM 窗口不做配置中心。回退（`/rewind` / `/tree`）与 fork（`/fork`）已支持。

## 快速开始

### 环境

- Node.js >= 22
- 已安装 DeepSeek Harness，`dsh` 在 `PATH` 中（当前按 0.2.2-rc.5 与 0.3.0-rc.2 验证；preset 声明从宿主安装运行时读取，升级 DSH 无需重新构建；`/pending` 依赖 `ctx.agents.turnBoundaryOf`，DSH 0.2.1-rc.2 起提供，缺失时恒拒绝）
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

WhatsApp 与飞书 backend 的 SDK 不随 npm 包发布，安装方式与风险见各自文档：[WhatsApp](backends/whatsapp/docs/README.md)、[飞书](backends/feishu/docs/README.md)。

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

fake-tui 是默认 backend，用于本地联调：先启动 [fake chat server](backends/fake-tui/docs/README.md) 并设置 `usernameEnv` / `passwordEnv` 环境变量；其余 backend 的登录与凭据配置见各自文档。

### 首次运行

`dsh --profile imi` 启动后，在目标聊天发第一条消息即可：窗口自动固定到该聊天，会话自动创建。

- 私聊直接发消息；群聊需要 `@bot`。
- `/status` 可确认会话、模型与权限。
- **生产环境先填 `allowedUsers` 白名单**：为空时任何群成员都能抢占窗口，见[限制](#限制)。

### 消息过滤与聚合

消息太多怎么办？两种办法，可单独用、也可叠加：

1. **方法一（过滤）**：`/show-tools ^$ 0` + `/show-thinking off`——正则 `^$` 匹配不到任何工具名，工具调用与结果全部隐藏（调用不可见时结果也不渲染），思考一并关闭；恢复用 `/show-tools .* 1` 与 `/show-thinking on`，只想隐藏部分工具就换成对应的工具名正则。
2. **方法二（聚合）**：`/output-interval <秒>`——攒下的输出按间隔合并发送，而不是逐条刷屏；`0` = 立即发送。

两类设置即时生效，并写入 `~/.dsh-imi/window.json`，重启后保留。

### 从 dsh-tui 迁移

preset、命令、偏好语义与 dsh-tui 同形：把 dsh-tui profile 里的 preset-patch 行复制过来，只改 `name`，`config` 完全不变：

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

`/model`、`/effort`、`/permission`、`/preset` 的偏好语义一致（共享“下一次新会话的默认值”），当前会话的应用规则见[命令与配置](docs/requirements/commands-and-config.md)。主要差异：`/esc` 替代 `/stop` / `/cancel`；`/new` / `/resume` 切换会 dispose 旧会话；`/rewind` / `/fork` / `/tree` 已支持——回退/分叉用序号与行号寻址（无选择器），原消息由“输入框编辑气泡”退回（IM 版回填输入框），详见[命令与配置](docs/requirements/commands-and-config.md)。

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

全部 backend 首版只处理文本；配置、登录与额度限制见[各 backend 文档](#文档)。

## 使用

### 日常交互

- **对话**：普通消息就是输入——空闲时开启新一轮对话；agent 运行中发消息是**插话**，进入当前回合、不打断正在执行的工具。
- **审批**：危险操作收到 `[审批]` 提示后，回复 `允许` 或 `拒绝`。
- **问卷**：模型提问时回复选项序号；自定义答案用 `/reply <回答>`。
- **中断**：`/esc`，一次等于按一次 Esc，分层处理：先取消当前审批 / 问卷面板，再中断当前回合，再取消进行中的手动压缩。
- **排队**：agent 运行中 `/pending <消息>` 把消息排到当前回合之后（dsh-tui 的 Tab）；`/pending list` 查看、`/pending remove <编号>` 撤回。
- **输出**：工具调用、结果、思考、子 agent 结论按块进入聊天窗口，每条气泡 footer 带 `ctx · 状态 · tps · ttft`；嫌气泡多用 `/show-tools` 过滤、`/output-interval` 聚合。

聊天里的样子（示意；实际输出受 `/show-*` 与 `markdown` 配置影响）：

```text
你  帮我看看 README 里的命令有没有过时
bot [思考（共1行）] · 1s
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

### 命令

```text
/help
/new [路径]
/resume <序号|id>
/sessions [<数量>|<开始> <结束>]
/status
/model [provider/model]
/models
/effort <effort>
/permission [名称]
/preset [id|status]
/esc
/pending [add <消息内容> | list | remove <编号>]
/skills
/goal ...
/compact
/rewind [序号]
/fork
/trees [abs <起> <止>|<起> <止>]
/tree <行号>
/output-interval <秒>
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] [行数] [宽度]
/show-compact-summary <行数>
/show-subagent-result [on/off]
/set-window-here
```

- `/esc` 替代 `/stop`、`/cancel`；一次 `/esc` = 按一次 Esc 键，分层处理：
  审批 > 问卷 > 中断 turn > 取消 idle 手动压缩 > 无动作。
- `/pending` 对应 dsh-tui 的 Tab：只在回合运行中可用；排队的消息是普通用户消息（开计数格、被拉起时发 `[排队消息] 已拉起新回合`），但不触发临时零间隔。
- `/set-window-here` 是唯一由 backend 处理的命令（core 不感知，`/help` 不列）：把窗口固定到当前聊天；启动后首条有效消息也会自动固定，固定后其它聊天的输入被静默忽略。
- `/reply` 不是命令；只在问卷等待时作为自定义回答语法。
- 未注册的 `/xxx` 不报错：running 时作为插话，空闲时作为 followup 进入模型。
- running gate、参数、回复和失败文案见 [命令与配置](docs/requirements/commands-and-config.md)。

## 配置

常用通用键：

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | 必填 | backend 短名：`fake-tui` / `qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` |
| `allowedUsers` | `[]` | 可操作 bot 的用户白名单；空 = 不限制（**生产环境必须填写**，见[限制](#限制)） |
| `provider` / `model` | DSH 默认 | 偏好缺失时的默认路由 |
| `reasoningEffort` | `max` | 偏好缺失时的默认推理强度 |
| `permissionPreset` | DSH 默认 | 偏好缺失时的默认权限 |
| `preset` | `standard` | 新会话的默认 agent preset |
| `markdown` | `false` | 输出使用 markdown 模式 |
| `separator` | `〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎` | plain 模式的段 / 块分隔行 |
| `toolSettleDelayMs` | `500` | 工具调用合并窗口 |
| `outputIntervalSec` | `0` | 输出聚合间隔；0 = 立即发送；`window.json` 有有效值时优先 |
| `argsLineWidth` / `toolResultsLineWidth` / `textResultsLineWidth` | `150` / `500` / `10000` | 单行最大字符数：`argsLineWidth` 管调用参数与调用头里的短字段，`toolResultsLineWidth` 管工具结果/错误文本及按结果规则渲染的输入内容；`textResultsLineWidth` 只管正文，思考宽度由 `/show-thinking` 的宽度参数控制（默认 80） |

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
