# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** —— 把聊天软件变成 DSH 的远程入口。

> **一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个窗口 = 最多一个会话。**
>
> dsh 与插件一同启动（profile 方式，如 `dsh --profile <profile-name>`）；不支持向已经运行的 dsh 晚加载插件。
> 当前实现进度与验证结果见 [AGENTS.md](AGENTS.md)。

它由两部分组成：

1. **dsh-imi 核心**：窗口、命令、审批/问答、偏好、会话生命周期，以及 DSH Host 调用。
2. **backend 后端**：IM 连接、消息过滤、引用拼装、输出点、分段与发送。
   当前内置 `fake-tui`（本地验证）、`qq`（QQ 开放平台 Bot）、`wechat`（微信个人号 iLink，
   仅私聊）；三者的配置、登录与限制见各自 backend 文档。

窗口/会话行为对标 dsh-tui：窗口级设置、第一条非命令/技能消息建会话、`/new`/`/resume` 切会话。

```text
IM 客户端 ◄──── IM 协议 ────► IM 服务器 / IM 网关
                                  ▲
                                  │ bot 账号登录 / 入站事件 / send
┌─────────────────────────────────┼──────────────────────────────────────┐
│ dsh 进程（一个进程 = 一个 bot 账号 = 一个窗口）                        │
│  ┌──────────────────────────────┴───────────────────────────────────┐  │
│  │ dsh-imi 插件                                                    │  │
│  │  ┌──────────────────────┐        ┌────────────────────────────┐  │  │
│  │  │ src/ 桥接核心        │◄──────►│ 选中的 backend 实现        │  │  │
│  │  │ 单窗口 / 命令 / 审批 │ 端口   │ start/stop/send            │  │  │
│  │  │ 问答 / 进度 / 状态   │        │ 过滤/引用/输出点/分段      │  │  │
│  │  └──────────────────────┘        └────────────────────────────┘  │  │
│  │   imi-core-port.mjs: imi_core_input(text)                        │  │
│  └──────────────────────────────────────────────────────────────────┘  │
│                                  ▲                                     │
│                                  │ DSH Host API（进程内）               │
│  ┌───────────────────────────────┴─────────────────────────────────┐   │
│  │ DSH Host / 核心（agent / tools / session / commands / …）       │   │
│  └─────────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────────┘
```

## 设计原则：只做界面，不做能力

dsh-imi 的定位与 dsh-tui、DSH Web 一致：**它们都是操作 DSH 核心的界面，只是 dsh-imi 的界面
长在 IM 里**。能力来自 DSH 宿主，不来自界面。

| 层面 | 谁负责 | dsh-imi 做什么 |
|---|---|---|
| bash / 文件 / job / goal 工具 / 子 agent / skills | DSH 官方 host 包 | 能力零实现；只做 profile / preset 挂载、`/skills` 列表和 skill 调用路由 |
| 模型 / effort / 压缩 / goal / permission / 会话 | DSH 服务 + 命令 | 薄路由 + 状态展示 |
| 审批 / ask_user | DSH waterfall | 转成聊天消息并回填答案，否则 fail-closed |
| 聊天协议 / 群 / `@` / 引用 / 输出点 | backend 后端 | 过滤、引用拼装、发送、分段、保序 |
| 窗口 / 命令 / 偏好 / 会话生命周期 | dsh-imi 核心 | 单窗口状态和 DSH 调用 |

因此：

- **不重写** DSH 的 agent、工具、会话、权限实现；
- **不添加** 人格、记忆、额外工具、Web 管理台、插件市场、第二套配置中心；
- **不复制** dsh-tui 的界面/settings；需要 TUI 用 dsh-tui，需要浏览器用 DSH Web；
- **换平台只增加一个 backend 实现**：实现 `imi_backend_start/stop/send` 并调用
  `imi_core_input(text)`；核心不随平台变。

## 两个接口

前后端只通过两条文本接口和生命周期互相调用：

```js
// backend 导出
imi_backend_start(config, context)   // 初始化连接/监听；后台重连
imi_backend_stop()          // 插件/窗口退出时调用一次
imi_backend_send(text)      // core -> backend；一次一个逻辑消息

// 核心端口导出
imi_core_input(text)        // backend -> core；一次一条有效气泡
```

- `imi_backend_start` 只在插件/窗口启动时调用一次；`imi_backend_stop` 只在退出时调用一次。
  运行中只重复调用 `imi_backend_send` 和 `imi_core_input`。
- `imi_backend_start(config, context)` 的 `context` 必传 `{ logger }`；`logger` 是 DSH/Cordis
  宿主 logger（核心传 `ctx.logger`）。缺失时 backend 应 fail fast，不能静默用 `console`。
- **一次用户气泡 = 一次 `imi_core_input()` = 一次 dsh-tui 输入框 Enter 提交。**
  多行、引用、附件仍是一条输入；backend 不得拆分/合并用户气泡。
- 只有文本过界。核心不知道平台 message id、发送者、群/私聊、回复目标、输出点和平台能力；只知道自己的 DSH `UserMessage` id 用于输出流控锚点。
- backend 不知道 DSH 会话、命令语义、agent、审批/实现；只可静态读取核心命令名清单做输入补全。
- 一次 `send` = 一条逻辑消息；长度不受核心限制，backend 自动按平台限制拆成多条物理气泡。
- `send` 允许并发调用；backend 保证并发安全、有限时间返回、物理气泡顺序 == 调用顺序。
  核心必须保证调用顺序；`send` 不得在同一同步栈内调用 `imi_core_input`，入站消息由
  backend 的独立事件回调进入。
- `send` 返回 `Promise<boolean>`；核心不包裹超时、不重放，失败只记日志并发一条
  `[发送失败] 消息未送达。`。
- 完整合同见 [docs/design/backend-contract.md](docs/design/backend-contract.md)。

## 接入 DSH

dsh 与插件必须在同一次启动中加载（profile 方式为
`dsh --profile <profile-name>`）；不支持向已经运行的 dsh 晚加载/热挂载插件。
一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个前台窗口 = 最多一个会话
（当前会话，切换时旧会话 dispose）。

每个 `dsh plugin --profile <profile-name> add <dsh-imi源码目录>` 从同一份源码创建一个完整
profile；刚创建出来的 profile 内容相同，之后只在各自 `cordis.patch.yml` 里选择 backend 并填配置。

```sh
# 源码方式：QQ/微信 backend 有运行时依赖，先在仓库根安装
npm install
dsh plugin --profile <profile-name> add <dsh-imi源码目录>
dsh --profile <profile-name>
```

> `dsh plugin add <源码目录>` 走 pnpm 本地链接，不会自动安装源码目录的依赖；
> 从源码使用时请先 `npm install`。发布包方式安装时依赖由包管理器安装。
>
> 本版包名是 `@deepseek-harness-imi/dsh-imi`。旧 profile 需要重新
> `dsh plugin add`（或重建）；`scripts/setup-profile.mjs` 会把旧行的 `name: dsh-imi`
> 迁移为新包名，保留该行 config。

每个 profile 都包含 dsh-imi 核心和全部 backend 实现。配置形状：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: <短名>
    # backend 独有配置
    ...
    # 通用配置
    model: deepseek-flash
    markdown: false
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
    argsLineWidth: 150
    toolResultsLineWidth: 500
    textResultsLineWidth: 10000
```

`backend` 是短名，不是包名；backend 专用键和通用键在同一个 `config` 下扁平排列。
默认输出 plain；`markdown: true` 时工具卡、思考、结果 fence 使用 markdown 文本，
不改变块/FIFO/footer。markdown 下 dsh-imi 生成的多行列表回复用空行分段；`/goal`、`/compact` 等宿主返回文本原样显示。输出格式细节见 [工具与渲染](docs/requirements/tools-and-rendering.md)。
同一个 profile 可以用环境变量跑多个 bot 进程；不同 backend 用不同 profile：

```sh
dsh --profile <profile-name>
```

具体 backend 的配置和聊天用法见对应文档，例如
[fake-tui backend](backends/fake-tui/docs/README.md)。

## 窗口生命周期

1. **启动**：新窗口，无会话；窗口设置从 `~/.dsh-imi` 共享偏好 seed；cwd 按 dsh-tui 逻辑，
   从进程 cwd 向上找最近的 git worktree root，找不到才用进程 cwd。
2. **第一条会创建会话的输入**：普通消息、`/<skill名>`、`/goal` 用窗口状态创建会话并投递；
   不需要 `/new`/`/resume`。
3. **核心命令/skill**：核心命令不创建会话；`/model`、`/effort`、`/permission` 改窗口和共享偏好；
   `/<skill名>` 按普通输入投递并可在无会话时建会话；`/goal` 无会话时建会话后投递；
   `/compact` 需要活动会话。
4. **`/new [路径]`**：agent 运行中**拒绝**（先 `/esc`）；idle 手动压缩中拒绝（先 `/esc` 取消压缩）；
   正常空闲时解析/创建路径（展开 `~`，不存在则递归创建）→ dispose 当前会话 → 更新窗口 cwd → 重新读共享偏好 → 标记待新建；
   下一条会创建会话的输入创建。
5. **`/resume <序号|id>`**：先检查目标可用；目标=当前直接回执；实际切换时旧 turn 正在运行则先
   中断，再释放当前会话、加载目标；加载失败不回退旧会话；idle 手动压缩中拒绝；
   cwd 取 `session.header.cwd`；不回写偏好；清掉待新建；**不重放历史 transcript**，
   只回一条恢复提示。
6. **`/esc`**：替代 `/stop`、`/cancel`；一次 `/esc` = 按一次 Esc 键。
   审批中 = 拒绝；问卷中 = 第一页取消整批、后续页返回上一页；running = 中断当前 turn；
   idle 且手动压缩中 = 取消压缩；idle 其它 = 无动作。
7. **插话**：agent 运行中、无审批/问卷时，普通消息作为插话进入当前 turn；
   真正被 run 领取、且不是该 run 的唤醒锚点时发 `[插话] 已进入当前回合`；提交/排队时不发。
8. **审批/问卷**：等待时进入模态，普通消息/命令/插话都暂停，只接受合法答案和 `/esc`（问卷含序号和 `/reply`）。
9. **会话切换用 `/new`、`/resume`**；换目录用 `/new <路径>`，停任务用 `/esc`，结束进程用 Ctrl+C。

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
/show-thinking [on/off] <行数>
/show-compact [on/off]
/show-subagent-result [on/off]
```

- `/esc` 替代 `/stop`、`/cancel`；一次 `/esc` = 按一次 Esc 键，分层处理。
- `/preset` 查看/切换 agent preset；运行中拒绝，已经开始的会话只保存下一次默认，详见 [Agent presets](docs/requirements/agent-presets.md)。
- 斜杠输入先找核心命令（含 `/skills`），再找可调用 skill；都找不到才按普通文本处理。
- `/skills` 无参数，列可调用 skills；`/<skill名>` 按普通用户输入投递（无会话建会话、空闲 followup、运行中 steer），成功不额外发实时气泡。
- `/reply` 不是命令；只在问卷等待时作为自定义回答语法，其它场景按普通斜杠输入处理（先核心命令再 skill）。
- `/show-compact` 默认 off；`/show-subagent-result` 默认 on；两者只影响当前窗口。
- `/show-tools`/`/show-tools-result` 不影响问卷提示和 `ask_user_question` 的调用/结果；问卷走专用格式。
- 未注册的 `/xxx` 不报错；旧 `/stop`、`/cancel` 不再执行，会作为普通文本进入模型；`/plan` 本期不是核心命令，也按普通消息。
- 后端可静态 import `src/input/command-catalog.mjs` 的 `COMMANDS`（`name` + 可选 `usage` + `description`）做输入联想/Tab 补全；核心不提供运行时接口。
- `/new` 后没有 session id；`/status` 显示“下一条会创建会话的输入将在 <cwd> 新建会话”。
- idle 手动压缩中，`/new`、`/resume`、`/compact` 都回 `压缩进行中，先 /esc 取消压缩。`
- 命令的 `@` / 私聊投递规则由 backend 决定；fake-tui 的规则见其文档。
- 审批/问卷回答可以引用提示消息；核心会去掉开头连续的 `> ` 行再解析。
- 等待审批/问卷时，只有合法答案和 `/esc` 有效；问卷另外接受序号和 `/reply`，其它命令/插话都暂停。
- `/esc` 在审批中 = 拒绝；在问卷中 = 第一页取消整批、后续页返回上一页；在 running 时中断 turn；idle 且手动压缩中 = 取消压缩。

## Agent presets 与 preset-patch

dsh-imi 把模型侧的工具/提示词放在 DSH agent preset 名册里，和 dsh-tui/Web 一致。
官方名册：`standard`（默认）、`ptc`、`minimal`、`cordis`；每个会话创建时挂载一个 preset。

```text
/preset                  # 当前 preset + 可用名册
/preset status           # 同上
/preset <id>             # 切换/保存；运行中拒绝；已开始的会话只保存下一次默认
```

- 选择持久化到 `~/.dsh-imi/agent-preset.json`，`/new` 重新读取；`/resume` 用会话自己记录的 preset。
- 只有会话还没开始第一个 turn 时才能原地切换；否则需要 `/new` 或重启。
- profile 的 `preset: <id>` 只作为默认值；共享偏好优先。

从 dsh-tui 迁移 preset 补丁时，只把 profile patch 里的 `name` 改掉，`config` 完全不变：

```yaml
- insert:
    - id: my-preset-patch-standard
      name: '@deepseek-harness-imi/dsh-imi/preset-patch'
      config:
        preset: standard
        config:
          compaction-basic:
            headroomTokens: 0
            maxTokens: 131072
            thresholdRatio: 0.9
            retainRatio: 0.1
          tool-jobs:
            waitTimeoutMs: 120000
            maxWaitTimeoutMs: 120000
```

- 语义与 `@deepseek-harness-tui/dsh-tui/preset-patch` 相同：按 preset 内 row id **整块替换** `config`，
  支持嵌套 group；目标行不存在会 warning，不影响其它行。
- 多个 patch 行按出现顺序叠加，后者覆盖前者；只有 active 行生效。
- 详细规则见 [Agent presets 与 `/preset`](docs/requirements/agent-presets.md)。

## 共享偏好与 cwd

```text
~/.dsh-imi/
├─ model.json           # { provider, model }
├─ effort.json          # { reasoningEffort }
├─ permission.json      # { permissionPreset }
└─ agent-preset.json    # { preset }（默认 agent preset）
```

- 用户级共享，多个 bot 进程只共享“下一次新会话的默认值”，不会覆盖另一个进程的活动会话。
- preset 默认值同样共享；切换 preset 见 [Agent presets](docs/requirements/agent-presets.md)。
- `/model`、`/effort`、`/permission` 写偏好 + 窗口；有活动会话时按 running gate 应用：
  `/model` 运行中拒绝，`/effort` 下一步生效，`/permission` 立即生效。
- `/new` 重新读偏好；`/resume` 会话覆盖显示但不回写偏好。
- 因此 `/resume` 后再 `/new` 会回到最后一次 `/model` / `/permission` 的共享偏好，
  这是 dsh-tui 的行为。
- cwd 不落偏好：启动 git root；`/new <路径>` 更新（`~` 展开，目录不存在则创建）；`/resume` 从会话更新；进程重启回启动目录。
- 偏好缺失时用 profile 的 `provider` / `model` / `reasoningEffort` / `permissionPreset` 作 fallback；`reasoningEffort` 最终默认 `max`，model 最终退 DSH 默认。

## 目录

```text
src/                        核心代码（窗口/会话/输入/输出流控/交互/preset）
tests/                      核心测试、验收测试与 helpers
backends/fake-tui/docs/     fake-tui 文档（README、protocol）
backends/fake-tui/src/      fake-tui backend 实现
backends/fake-tui/tests/    fake-tui 测试
backends/fake-tui/app/      fake chat server/TUI
backends/qq/{src,tests,docs,login}/      QQ 开放平台 Bot backend
backends/wechat/{src,tests,docs,login}/  微信个人号 iLink backend
tools/fake-gateway/         验收用可配置模拟大模型网关（不发布）
docs/requirements/          对外行为需求
docs/design/                架构、backend 合同、输出流控（FIFO/临时零间隔/异步 N）
docs/research/              DSH/dsh-tui 行为研究
scripts/setup-profile.mjs   profile 生成脚本
cordis.patch.yml            bundle patch
```

backend 实现（如 `fake-tui`）在 `backends/<backend>/` 下；每个
`dsh plugin --profile <name> add <path>` 创建的 profile 都包含全部实现，YAML 的
`backend` 短名只实例化一个。

## 文档

- [文档索引](docs/README.md)
- [需求](docs/requirements/README.md)：窗口/会话、输入/插话/`/esc`、审批/问卷、完整块/输出流控、状态显示/idle 顺序、状态/底栏、工具/渲染、命令/配置。
- [设计](docs/design/README.md)：只保留设计原则/边界、core↔backend API、FIFO/流控。
- [研究](docs/research/README.md)：DSH/dsh-tui 的事件序列、异步 job/subagent、输入/插话/Esc、窗口、输出通道、思考、工具、指标与状态研究。
- [fake-tui backend](backends/fake-tui/docs/README.md)：本地 fake chat server/TUI、配置、过滤与验证。
- [fake-tui 协议](backends/fake-tui/docs/protocol.md)：fake chat server/TUI 的帧、认证、群组、消息、事件、错误码。
- [QQ backend](backends/qq/docs/README.md)：配置、登录检查、QQ 平台额度与限制；协议调研见 [protocol.md](backends/qq/docs/protocol.md)。
- [WeChat backend](backends/wechat/docs/README.md)：扫码登录、配置、私聊与 iLink 限制；协议调研见 [protocol.md](backends/wechat/docs/protocol.md)。

## 限制

- **一个 dsh 进程只能跑一个 bot/backend/窗口**；多个 bot 用多个进程；同一 backend 可共用
  一份 profile，不同 backend 用不同 profile。
- **一个窗口最多一个会话**；`/new` 运行中拒绝；`/resume` 运行中先中断旧 turn，
  再释放旧会话、加载目标；加载失败不回退，不保留后台会话视图。
- **idle 手动压缩中不能切换/压缩**：`/new`、`/resume`、`/compact`、`/preset` 都拒绝，先 `/esc` 取消压缩。
- **插件随 dsh 一同启动**（profile 方式）；不支持向已经运行的 dsh 晚加载插件。
- **输出点可能串**：普通 assistant 文本会发给最后一个有效输入所在的群或私聊；模型不感知来源。
  并发场景下 `/status` 等命令的输出也可能返回到其他聊天框，这是单窗口模型的取舍。
- **会话切换用 `/new`、`/resume`**；换目录用 `/new <路径>`，停任务用 `/esc`。
- **启动总是新窗口**：不自动恢复上一次会话；已有会话用 `/resume`；恢复不重放历史。
- **共享 `DSH_HOME`**：多个 bot 进程共享 sessions/credentials，`/sessions` 会看到所有 bot 的会话。
- **共享偏好**：`~/.dsh-imi` 是用户级；bot A 的 `/model`、`/preset` 会影响 bot B 下一次 `/new` 的默认值。
- **审批/问卷是模态**：等待时只接受合法答案和 `/esc`（问卷含 `/reply`）；问卷不受 `/show-*` 影响、不显示普通工具卡；一次只处理一个，提示发到当前输出点。
- **插话**：运行中普通消息进入当前 run；成功气泡在真正被领取、且不是唤醒锚点时发；唤醒锚点不发成功；没有 dock。该成功气泡同时指示 running（running-only 状态气泡），但不替代计数/自动唤醒标记。
- **状态与唤醒**：用户消息唤醒 run 不发起始气泡；每条普通消息和每个自动唤醒标记各开一个待结算项，idle 标记或消息首个终态（插话成功/未送入、已丢弃、未送达、普通消息投递前 skill/命令失败）结算；批量丢弃/未送达的单条提示关闭该批全部未结算消息（锚点格除外）；还有待结算项 ⇒ running。非用户唤醒（异步/goal/命令内部/未知 source）在没有 core pending 普通消息时每个 run 立即发一条 `[状态变更] 模型自动唤醒`，无固定窗口、不被可见 footer/N/`[插话]` 成功取消；有 pending 时合并唤醒用户优先，可能漏打。唤醒锚点由 core 台账确定，非锚点领取时发插话成功。
- 暂不支持线程、图片/文件/富文本。
- **QQ/微信有平台额度**：QQ 被动回复约 C2C 4 条/60 分钟、群 5 条/5 分钟；微信约 10 条
  `sendmessage`/每个 `context_token`，且长时间无入站后主动发送可能失败。默认
  `outputIntervalSec=0` 的多工具回合容易超限，建议用 `/show-tools ^$ 0` 或
  `/output-interval <秒>` 降低气泡数；超限后按 backend 合同返回失败。详见两个 backend 文档。
- `/plan` 不是核心命令，按普通消息；官方 preset 可能自带 plan mode 工具/提示，dsh-imi 不额外提供 plan 命令或界面。
- **preset**：内置官方 `standard`/`ptc`/`minimal`/`cordis`，没有 picker，也不包含 dsh-tui 的 `liangshen`；已开始的会话不能原地切换，只能保存下一次默认。

## 说明

设计与 API 用法参考了 ≥500★ 的项目（如 `xmanrui/dsh-im`、`tencent-connect/dsh-qqbot`）与
DSH 自带文档，但代码为独立实现，未复制上述项目的源码。
