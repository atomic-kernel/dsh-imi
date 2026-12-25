# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** —— 把聊天软件窗口变成 DSH 的操作界面。

**简体中文** · [English](README.en.md)

[![npm](https://img.shields.io/npm/v/@deepseek-harness-imi/dsh-imi.svg)](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933.svg)](package.json)
[![Status](https://img.shields.io/badge/status-early%20preview-orange.svg)](#项目状态)

**核心理念——只做界面，不做能力：**`dsh-imi` 的 `i`，与 cli/tui/gui 的 `i` 是一个含义。

它的定位与 [dsh-web](https://github.com/deepseek-ai/deepseek-harness)/[dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI)/[dsh-desktop](https://github.com/deepseek-ai/deepseek-harness)/[dsh-go](https://github.com/ccch1mneyyy/dsh-go) 完全一致：给用户提供一个**完整、无阉割、无添加**的dsh操作界面。与上述软件唯一的区别是：这个界面长在聊天软件（IM）里。

> 一句话：**你在 [dsh-web](https://github.com/deepseek-ai/deepseek-harness)/[dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI)/[dsh-desktop](https://github.com/deepseek-ai/deepseek-harness)/[dsh-go](https://github.com/ccch1mneyyy/dsh-go) 里怎么干活，在 微信/飞书/QQ等 里就怎么干活**

[特色与异同](#项目特色与现有项目的异同) · [快速开始](#快速开始) · [Backends 横向对比](#选哪个-backend横向对比) · [使用](#使用) · [配置](#配置)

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

- Node.js `^24.22.3 || >=26.13.1`（与 DSH 0.3.0-rc.4 的要求相同）
- 已安装 DeepSeek Harness，`dsh` 在 `PATH` 中（当前按 0.2.2-rc.5、0.3.0-rc.3 与 0.4.0-alpha.1 验证；逐版本实测，只列跑过的版本点：0.2.0-rc.1 与 0.2.1-rc.5 可以加载并完成对话（这两版上另有两处已知的版本差异——后台任务完成的通知不带输出内容、同一回合内 write→read→edit 报 `FS_NOT_OBSERVED`；`/pending` 在这两版上回升级提示），0.2.2-rc.5、0.3.0-rc.3 与 0.4.0-alpha.1 为常规验证版本；其余版本未实测；preset 声明从宿主安装运行时读取，升级 DSH 无需重新构建；老版 DSH 的 preset 声明要求宿主提供 `subagentModelSelection` 服务时，dsh-imi 会在内存里按需补挂这一行（宿主已有官方行、或新版 DSH 的声明没有这个要求时不留任何痕迹）；`/pending` 依赖 `ctx.agents.turnBoundaryOf`，DSH 0.2.2-alpha.2 起提供（0.2.1 全线无此方法），缺失时恒拒绝；`/rewind <序号>`、`/tree`、`/fork` 的分支创建依赖宿主分叉接口 `data.fork` + `agents.createFromData`，DSH 0.2.3-alpha.4 起提供，缺失时这三条命令回升级提示（`/rewind` 列表与 `/trees` 查看不依赖；旧实现的自拼 seed 路径在 DSH ≥ 0.3.0-rc.4 上本就不可用，本变更是修复而非收窄））
- 一个可用的 IM backend：QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp 之一的凭据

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
# 源码方式：QQ/微信/企业微信/钉钉 backend 有运行时依赖，飞书 SDK 列在开发依赖里；都先在仓库根安装
# 环境设置了 NODE_ENV=production 时需加 --include=dev，否则 TypeScript 和飞书 SDK 不会安装
npm install

# 从源码构建 dist（TypeScript 源码必须先构建；插件入口、命令目录和各 backend 的编译产物都在 dist）
# 未构建时插件入口与 backend 都无法加载
npm run build

# 创建 profile，并写入 dsh-imi 的配置条目（第二个参数是 backend 短名，这里以 telegram 为例）
node scripts/setup-profile.mjs imi telegram

# 只看会写入什么，不执行安装
node scripts/setup-profile.mjs imi telegram --dry-run
```

`setup-profile` 会调用 `dsh plugin --profile imi add <仓库路径>`，然后把 dsh-imi 的配置条目写入
`~/.dsh/profiles/imi/cordis.patch.yml`；设置了 `DSH_HOME` 时使用 `$DSH_HOME/profiles/imi/`。
写入的配置包含 `backend` 和通用键；该 backend 专用的配置键与凭据按它的 README 补充。

WhatsApp 与飞书 backend 的 SDK 不随 npm 包发布，安装方式与风险见各自文档：[WhatsApp](backends/whatsapp/README.md)、[飞书](backends/feishu/README.md)。

### 选择 backend 并启动

插件自带的配置（插件包内的 `cordis.patch.yml`）不含 `backend`，而每个 backend 都需要平台账号，
所以装好后必须先配置才能启动：在 profile 自己的配置文件 `~/.dsh/profiles/imi/cordis.patch.yml` 里
写一条 `id: dsh-imi` 的配置（设置了 `DSH_HOME` 时，文件在 `$DSH_HOME/profiles/imi/` 下；从源码安装时
`setup-profile` 已经写入；文件里只有 `[]` 时，用下面的配置替换它）。这条配置至少要有 `backend`：
`qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` 之一，
其余键都可以省略，省略时使用默认值。下面是包含全部通用键的写法，可以原样抄进去再按需删减，
并按对应 backend 的文档补充 backend 专用键。**凭据不写在 YAML 里，而是在启动时通过环境变量传入**：

```sh
DSH_IMI_TELEGRAM_BOT_TOKEN=… dsh --profile imi
```

上面是 Telegram 的例子。每个 backend 使用的环境变量名称见它自己的 README。

包含全部通用键的配置条目（以 telegram 为例；`provider`、`model`、`reasoningEffort`、`permissionPreset`
是可选的默认路由，不需要时可以删掉）：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: telegram
    botTokenEnv: DSH_IMI_TELEGRAM_BOT_TOKEN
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

其余 backend 的登录步骤与配置见各自的 README。

### 多个账号、多个窗口

一个 dsh 进程只使用一份凭据，对应一个机器人账号和一个窗口。同一个 backend 需要多个账号
（也就是多个会话、多个窗口）时，不需要修改 profile：用不同的环境变量值启动多个 dsh 进程即可，
这些进程可以共用同一个 profile。例如：

```sh
DSH_IMI_TELEGRAM_BOT_TOKEN=<第一个账号的 token> dsh --profile imi
DSH_IMI_TELEGRAM_BOT_TOKEN=<第二个账号的 token> dsh --profile imi
```

不同的 backend 需要各用一个 profile，因为 `backend` 这个配置项写在 profile 里。
一份凭据同一时间只能给一个进程使用。

需要扫码登录的 backend（微信、WhatsApp）先运行登录脚本完成扫码。登录脚本会把凭据和一条可以直接
使用的 `export` 命令打印到终端，不写任何文件；把它放进启动命令的环境变量里即可，步骤见各自的 README。

所有 backend 在运行时都不往磁盘写入数据。dsh-imi 自己的偏好文件（默认模型、权限、显示设置、
最近使用的会话等）保存在 `~/.dsh-imi/` 下，它们由所有进程共用：用 `/model`、`/show-tools`
等命令修改设置，会影响所有进程。

### 首次运行

`dsh --profile imi` 启动后，在目标聊天发第一条消息即可：窗口自动固定到该聊天，会话自动创建。

- 私聊直接发消息；群聊需要 `@bot`。
- `/status` 可确认会话、模型与权限。
- **生产环境先填 `allowedUsers` 白名单**：为空表示不限制（除非该 backend 的文档另有说明，例如[微信](backends/wechat/README.md)），此时任何群成员都能抢占窗口，见[限制](#限制)。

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
| `qq` | QQ 开放平台 Bot | 群聊 @ / 私聊，文本 + 引用 + 图片/文件 | 已实现；未做真实账号联调 |
| `wechat` | 微信个人号 iLink | 私聊，文本 + 图片/文件 | 已实现；未做真实账号联调 |
| `telegram` | Telegram Bot API 长轮询 | 私聊 / 群聊，文本 + 引用 + 图片/文件 + forum topic | 已实现；未做真实账号联调 |
| `feishu` | 飞书企业自建应用长连接 | 私聊 / 群聊，文本 + 引用 + 图片/文件 + 话题 | 已实现；SDK 需手动安装；未做真实账号联调 |
| `wecom` | 企业微信智能机器人官方 WebSocket | 私聊 / 群聊 @，文本 + 引用 + 图片/文件 | 已实现；未做真实账号联调 |
| `dingtalk` | 钉钉 Stream Mode 长连接 | 私聊 / 群聊 @，文本 + 引用 + 图片/文件（文件仅私聊） | 已实现；未做真实账号联调 |
| `discord` | Discord Gateway v10 + REST v10 | 私聊 / 服务器频道 @，文本 + 引用 + 图片/文件 | 已实现；未做真实账号联调 |
| `slack` | Slack Socket Mode + Web API | 私聊 / 频道 @，文本 + 图片/文件 + thread 输出点 | 已实现；未做真实账号联调 |
| `whatsapp` | WhatsApp Web（Baileys 扫码） | 自聊 / 私聊 / 群 @，文本 + 引用 + 图片/文件 | 已实现；需手动装 Baileys；未做真实账号联调 |

`qq`、`wechat`、`telegram`、`feishu`、`wecom`、`dingtalk`、`discord`、`slack` 已完成 TypeScript 重写并配有自动化测试，但都没有用真实账号联调过；连接方式与场景的细节以各 backend 的 README 为准。

图片 / 文件支持的类型、上限与平台限制见各 backend README 的「图片与文件」一节，整体设计见 [docs/design/media.md](docs/design/media.md)。配置、登录与额度限制见[各 backend 文档](#文档)。

### 选哪个 backend：横向对比

下表汇总 9 个 IM backend。数字来自各平台的官方文档，带“实测”的是社区实测值；详细说明和出处见各 backend 的 README 与调研文档。

| backend | 回复预算 | Markdown 渲染 | 配置难度 | 可创建的机器人账号数 |
|---|---|---|---|---|
| `telegram` | 每个聊天约 1 条/秒，群聊 20 条/分钟；超出按平台给的秒数等待后重发。群聊一条回复最多 15 段 | ✗ 不渲染；保持 `markdown: false` | **简单**：BotFather 里创建机器人，1 个 token | 官方未公布上限 |
| `discord` | 按频道限速，数值官方未公布；超出按 `retry_after` 等待后重发 | 平台始终渲染，无法关闭；建议 `markdown: true` | **简单**：开发者门户创建应用，1 个 token | 每个开发者团队最多 75 个应用 |
| `qq` | 被动回复：私聊 4 条、群聊 5 条（开发者是群主或管理员时 50 条），均在用户消息后 60 分钟内；主动消息另有每分钟和每日上限 | 由 `markdown` 键开启（子集）；平台拒绝时自动回退纯文本 | **中等**：创建机器人，2 个凭据；群聊需群主开启权限 | 个人认证开发者 5 个；企业认证开发者 10 个，同一企业主体合计 50 个 |
| `wecom` | 每个会话 30 条/分钟、1000 条/小时（回复与主动推送合计）；本 backend 本地控制在 25 / 900 | 平台始终渲染，无法关闭；文本原样发出 | **简单**：企业微信客户端里创建智能机器人，2 个凭据；通信录超过 1000 人的企业需审批 | 官方未公布上限 |
| `feishu` | 同一用户或同一群 5 条/秒，不支持提频；本 backend 本地控制在 4 条/秒 | 由 `markdown` 键开启（CommonMark + GFM） | **较复杂**：12 步（创建应用、开长连接、申请权限、发布版本），2 个凭据；需手动安装 SDK | 官方未公布上限 |
| `dingtalk` | 频率数值官方未公布，只有限流错误码；回复地址约 90 分钟过期 | 由 `markdown` 键开启（子集，写法与标准不同） | **中等**：创建企业内部应用并发布版本，需开发者权限；2 个凭据 | 官方未公布上限；每个群最多配置 10 个机器人 |
| `slack` | 每个频道约 1 条/秒，无提额途径；本 backend 本地按 1 秒间隔发送 | 默认纯文本；`markdown` 键开启后按 Slack 自家语法渲染 | **中等**：创建应用、开 Socket Mode、配权限与事件、安装到工作区，2 个 token | 免费版每个工作区最多安装 10 个应用；付费版取消该限制 |
| `wechat` | 每条用户消息后最多回复 10 条（实测，无官方数字）；超出后再发一条消息即恢复 | ✗ 协议只有纯文本；保持 `markdown: false` | **较复杂**：运行脚本扫码登录；凭据放进环境变量 | 一个微信号同一时间只能绑定 1 个实例（无官方文档） |
| `whatsapp` | 官方未公布；本 backend 不限条数 | 客户端可能渲染 `*粗体*` 等，不受控；保持 `markdown: false` | **较复杂**：手动安装 Baileys、运行脚本扫码登录；凭据放进环境变量 | 一个账号最多同时关联 4 台设备，每份凭据只能给 1 个进程 |

**配置难度**的分级依据：

- **简单**：在平台界面上创建一个机器人，拿到 1 个凭据，填进环境变量即可启动。
- **中等**：需要 2 个凭据，或者创建之后还有必要的配置步骤（申请权限、发布版本、安装到工作区）。
- **较复杂**：需要手动安装依赖，或者需要运行登录脚本扫码，或者步骤较多。

“可创建的机器人账号数”一列的计数单位因平台而异（每个开发者、每个企业、每个工作区），表中写的是该平台对创建或安装数量的限制；一个 dsh 进程只使用其中一个账号。官方未公布上限的平台，并不代表可以无限创建。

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
/cua [on|off | system-input on|off | danger-full-access on|off]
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
- `/set-window-here` 是唯一由 backend 处理的命令（core 只在 `/help` 里列出，不处理）：把窗口固定到当前聊天；启动后首条有效消息也会自动固定，固定后其它聊天的输入被静默忽略。
- `/cua` 管理操作电脑（DSH Computer Use）的三个开关：总开关、是否允许系统鼠标键盘、是否不再询问。cua 的工具与授权由 DSH 提供，provider 行在启动时从安装的 DSH 引用；前两个开关与 dsh web 同款，保存在 profile 的 `cordis.patch.yml`（`ui-cua` 行），第三个保存在 `~/.dsh-imi`；仅支持 Windows / macOS。
- `/reply` 不是命令；只在问卷等待时作为自定义回答语法。
- 未注册的 `/xxx` 不报错：running 时作为插话，空闲时作为 followup 进入模型。
- running gate、参数、回复和失败文案见 [命令与配置](docs/requirements/commands-and-config.md)。

## 配置

常用通用键：

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | 必填 | backend 短名：`qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` |
| `allowedUsers` | `[]` | 可操作 bot 的用户白名单；为空表示不限制，除非该 backend 的文档另有说明（例如[微信](backends/wechat/README.md)）；**生产环境必须填写**，见[限制](#限制) |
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
cua.json             { dangerFullAccess }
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
- 测试分层：核心单测、需求验收（L1/L2）、backend 单测，以及 L4 黑盒测试（在进程内启动真实 DSH，用 `manual` backend 和测试用的模型适配器，见 [tests/l4/README.md](tests/l4/README.md)）。
- QQ / 微信 / Telegram / 飞书 / 企业微信 / 钉钉 / Discord / Slack / WhatsApp 九个 backend 已实现，都已完成 TypeScript 重写并通过自动化测试，但都没有做过真实账号联调（扫码 / token / 应用权限 / 长连接、被动回复、平台额度等）。WhatsApp 的 Baileys 与飞书的 SDK 依赖需按文档手动安装。
- 生产环境使用前请设置 `allowedUsers` 白名单，并先小范围验证。

## 限制

- 一个进程只跑一个 backend / 一个 bot / 一个窗口 / 最多一个会话；多 bot 用多个进程。
- 插件随 dsh 同一次启动加载（profile 方式）；不支持向已经运行的 dsh 热加载。
- 审批 / 问卷是模态：等待时普通消息、命令和插话暂停，只接受合法答案和 `/esc`（例外：`/set-window-here` 由 backend 处理，模态期间可切换窗口）。
- `/new`、`/resume` 切换会 dispose 旧会话，不保留后台会话；`/resume` 不重放历史。
- 支持图片 / 文件收发（入站图片 / 文件进入模型，模型正文 `![]()` 与 `present` 交付的文件发回 IM；见各 backend README）；暂不支持语音、视频、富文本和交互卡片。
- 窗口固定在聊天上：启动后首条有效消息自动固定；之后只有 `/set-window-here` 能切换（任何聊天都可用，受 `allowedUsers` 约束），其它聊天的输入被静默忽略。固定后输出不再串到别的聊天框；切换瞬间已在途的消息仍送达旧窗口。**`allowedUsers` 为空表示不限制（除非该 backend 的文档另有说明，例如[微信](backends/wechat/README.md)），此时任何群成员都可抢窗口，生产环境必须填白名单。**
- 已经开始第一个 turn 的会话不能原地切换 preset，只能保存为下一次新会话默认。
- Telegram forum topic 与飞书话题只作为**输出点路由**，不拆会话、不提供线程面板。
- 平台额度或频率限制（详细数字见各 backend 的 README）：QQ 被动回复约 C2C 4 条/60 分钟、群 5 条/60 分钟；微信约 10 条 `sendmessage`/每个 `context_token`；Telegram 群约 20 条/分钟；飞书参考约 5 条/秒/chat；Discord 按 429/`Retry-After`；Slack 约 1 条/秒/频道；钉钉 `sessionWebhook` 有时效；企业微信有主动消息时效。多工具回合建议用 `/show-tools` 降低气泡数，或用 `/output-interval` 聚合输出。
- backend 收发文字与图片 / 文件，不提供审批/问卷按钮卡片，审批/问卷仍用 core 的文本模态。Markdown 是否渲染因平台而异：QQ / 飞书 / 钉钉 / Slack 由核心配置键 `markdown` 开启，企业微信 / Discord 由平台始终渲染，微信 / Telegram / WhatsApp 上该键没有渲染效果；详见各 backend 的 README。
- WhatsApp 使用 Baileys（非官方 WhatsApp Web 协议），有账号风控/ToS 风险。`allowedUsers` 为空时只响应账号所有者本人，要让别人使用需把对方加入名单。Baileys 需手动安装固定版本 7.2.3（它和它依赖的加密库都是 MIT 许可；旧版本的加密库是 GPL 许可，不要使用）。
- 操作电脑（`/cua`）默认不是只读：系统鼠标键盘为 `off` 时，模型对已授权的应用仍可输入、粘贴、滚动和截图。`/cua danger-full-access on` 后 cua 不再询问，**任何能驱动 bot 的人都能让模型不经确认操作这台电脑**；生产环境必须先填 `allowedUsers`。

## 文档

- [文档索引](docs/README.md)
- [CHANGELOG.md](CHANGELOG.md)：版本与变更记录。
- [需求](docs/requirements/README.md)：窗口 / 会话、输入 / 插话 / `/esc`、审批 / 问卷、输出流控、状态、footer、工具渲染、命令、preset。
- [设计](docs/design/README.md)：设计原则 / 边界、backend 合同、FIFO / 流控 / 发送链。
- [研究](docs/research/README.md)：DSH / dsh-tui 的事件序列、异步、压缩、输入、输出通道、思考、工具、指标。
- [Backends 公共约定](backends/README.md)：全部 backend 的公共约定、目录布局、构建与测试，以及 `/set-window-here` 的规则。
- [QQ backend](backends/qq/README.md)：QQ 开放平台 Bot 配置、登录、额度与限制。
- [WeChat backend](backends/wechat/README.md)：微信个人号 iLink 扫码登录、私聊与限制。
- [AGENTS.md](AGENTS.md)：仓库协作与编码原则。
- [Telegram backend](backends/telegram/README.md)：BotFather token、长轮询、群 @ / 引用 / topic。
- [Feishu backend](backends/feishu/README.md)：企业自建应用、长连接、权限、引用 / 话题；SDK 安装与凭据检查脚本的用法见其中。
- [企业微信 backend](backends/wecom/README.md)：智能机器人 WebSocket、botId/Secret、群 @ 与引用。
- [钉钉 backend](backends/dingtalk/README.md)：企业内部应用 Stream Mode、Client ID/Secret、sessionWebhook；凭据检查脚本的用法见其中。
- [Discord backend](backends/discord/README.md)：Gateway v10 + REST v10、MESSAGE_CONTENT、群 @ 与引用。
- [Slack backend](backends/slack/README.md)：Socket Mode、Bot/App Token、DM / app_mention / thread；凭据检查脚本的用法见其中。
- [WhatsApp backend](backends/whatsapp/README.md)：Baileys 扫码登录、白名单、引用；需手动安装依赖。

## 参与贡献

欢迎 issue、PR 和新的 backend。开始之前：

- 先读 [docs/README.md](docs/README.md)；需求文档是行为基线，改动用户可见行为时请同步更新。
- 跑测试：`npm test`。
- L4 黑盒测试：`npm run test:l4`，在进程内启动真实 DSH，需要本机已安装 `dsh`。
- 不要提交凭据、token、`~/.dsh-imi` 偏好文件或真实聊天记录。
- 新增 backend 请附带 `docs/`、测试和配置说明；用户可见格式以 [backend 合同](docs/design/backend-contract.md) 为准。
- PR 尽量小而聚焦；行为和文档不一致时，先讨论再改。

## 参考与致谢

设计与 API 参考了 `xmanrui/dsh-im`、`tencent-connect/dsh-qqbot` 等项目的设计与 DSH 自带文档；
代码为独立实现，未复制上述项目的源码。

如果 dsh-imi 对你有帮助，欢迎 star；也欢迎把新的 backend 接进来。

## License

[MIT](LICENSE) © 2026 dsh-imi contributors
