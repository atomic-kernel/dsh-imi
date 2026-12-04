# 架构

> 设计原则：dsh-imi 只做界面/窗口。bash、文件、job、goal 工具、子 agent、skills 由 DSH 官方
> host 包实现；模型、effort、压缩、permission、会话由 DSH 服务与命令实现。桥接层只负责
> 窗口状态、命令路由、审批/问答回填、输入过滤的边界和输出文本，不重写任何 agent 能力。

`dsh-imi` 由两部分组成：

1. **dsh-imi 核心**：窗口、命令、审批/问答、偏好、会话生命周期。
2. **backend 后端**：IM 连接、过滤、引用、输出点、分段与发送。`fake-tui` 是其中一个实现
   （配套 fake chat server/TUI）；`qq` 是另一个实现。

一个 dsh 进程 = 一个 bot 账号 = 一个窗口 = 一个 backend 实例。一个进程不可能同时跑多个
backend、多个账号或多个窗口。

```text
┌────────────────────────── 进程外（IM 客户端 / 服务） ──────────────────────┐
│                                                                          │
│   IM 客户端                               IM 服务器 / IM 网关             │
│   chat-tui / WeLink 客户端  ◄──────────►  fake-tui chat-server /          │
│   任意 IM 客户端                            WeLink 网关 / 真实 IM 服务      │
│                                                  ▲                       │
└──────────────────────────────────────────────────┼───────────────────────┘
                                                   │ IM 协议（bot 账号登录 /
                                                   │ 入站事件 / send）
┌──────────────────────────────────────────────────┼───────────────────────┐
│ dsh 进程（一个进程 = 一个 bot 账号 = 一个窗口）                          │
│  ┌───────────────────────────────────────────────┴────────────────────┐  │
│  │ dsh-imi 插件                                                       │  │
│  │  ┌──────────────────────────┐      ┌────────────────────────────┐  │  │
│  │  │ src/ 桥接核心            │◄────►│ 选中的 backend 实现        │  │  │
│  │  │ 单窗口 / 命令 / 审批     │ 端口 │ start / stop / send        │  │  │
│  │  │ 问答 / 进度 / 窗口状态   │      │ 过滤 / 引用 / 输出点 / 分段│  │  │
│  │  └──────────────────────────┘      └────────────────────────────┘  │  │
│  │   imi-core-port.mjs: imi_core_input(text)                          │  │
│  └────────────────────────────────────────────────────────────────────┘  │
│                                  ▲                                       │
│                                  │ DSH Host API（进程内，双向调用）       │
│  ┌───────────────────────────────┴─────────────────────────────────┐    │
│  │ DSH Host / 核心（agent / tools / session / commands / …）       │    │
│  └─────────────────────────────────────────────────────────────────┘    │
└──────────────────────────────────────────────────────────────────────────┘
```

## 1. 两个接口

前后端只通过两条文本接口和一个生命周期互相调用；接口就是四个函数：

```js
// backend 导出
imi_backend_start(config, context)   // 初始化连接/监听；后台重连
imi_backend_stop()          // 插件/窗口退出时调用一次
imi_backend_send(text)      // core -> backend；一次一个逻辑气泡/逻辑消息

// 核心端口导出
imi_core_input(text)        // backend -> core；一次一条有效气泡
```

- `imi_backend_send(text)` 只有字符串参数；一次调用表示**一条逻辑消息**。backend 可以按平台
  限制把它拆成多条物理气泡，但必须保序。
- `imi_core_input(text)` 只有字符串参数；一次调用表示 backend 已经过滤、加工过的一条有效输入。
- `imi_backend_start` 只在插件/窗口启动时调用一次；`imi_backend_stop` 只在退出时调用一次。
  运行中只重复调用 `imi_backend_send` 和 `imi_core_input`。
- 只有文本过界。核心不知道 message id、发送者、群/私聊、回复目标、输出点和平台能力；
  backend 不知道 DSH 会话、命令、agent 和审批实现。

dsh-imi 源码包含多个 backend 实现（如 `fake-tui`、`qq`）。每个
`dsh plugin add <profile-name> <dsh-imi源码目录>` 创建一个完整、内容相同的 profile；
YAML 的 `backend: <短名>` 只实例化一个。具体合同见 [backend.md](backend-contract.md)。

## 2. 职责边界

| 层 | 负责 |
|---|---|
| 桥接核心 | 单窗口、窗口设置、偏好、命令、审批/问答、进度、会话创建/恢复、DSH host 调用、窗口内串行 |
| backend | IM 连接/登录/重连、消息过滤、剔除 `@bot`、引用拼装、输出点、长文本分段、发送队列、平台限长/重试 |
| DSH host | agent、工具、session、commands、permission、working directory、审批/问答 waterfall |

核心不负责的：

- 不判断消息是否 `@` 机器人、是否私聊、是否被引用；
- 不记录 sender / message id / groupId / conversationId；
- 不维护输出点，不选择回复目标；
- 不把长文本分段，不按平台限长处理；
- 不重放、不重试 `send`。

backend 不负责的：

- 不创建/恢复 DSH 会话；
- 不解析 `/new`、`/resume`、`/model` 等命令；
- 不处理审批/问答的业务语义；
- 不持久化会话或窗口状态。

## 3. 窗口生命周期

窗口状态是**纯进程内存**，不落盘、不恢复：

```text
窗口 = {
  provider, model, reasoningEffort, permissionPreset, cwd,
  active: session | null,
  pendingNew: boolean
}
```

启动时没有活动会话，也不自动 resume 上一次会话。每次拉起 dsh 进程都是新窗口。

### 第一条非命令消息

- 启动后窗口没有会话。
- 用户发**非命令**消息时，核心用当前窗口状态创建会话，然后
  `agent.followup({ id: randomUUID(), content: [{ type: 'text', text }], source: { kind: 'user' } })`。
- 因此不需要先 `/new` 或 `/resume`，效果类似 dsh-tui 打开新窗口。

### 命令不创建会话

`/model`、`/reasoning`、`/permission`、`/status`、`/sessions`、`/help`、`/whoami` 等命令
只改/显示窗口状态，不创建会话。`/goal`、`/plan`、`/compact` 需要活动会话；没有会话时提示
先发一条普通消息。

### `/new [路径]`

- 校验路径：绝对路径原样，相对路径按当前窗口 cwd 解析；目录必须存在。
- 校验失败时保留当前会话，返回错误。
- 成功后：
  1. dispose 当前会话（如果有）；
  2. 更新窗口 cwd；
  3. **重新读取共享偏好**（model / effort / permission）；
  4. 标记 `pendingNew`；
  5. 不立即 `ctx.agents.create`，没有 session id。
- 下一条非命令消息才真正创建会话。这样不会留下 header-only 空会话。
- `/new` 过程中当前会话正在跑也可以切；上一个会话只 dispose，不删除，之后仍可 `/resume`。

### `/resume <序号|id>`

- 立即 `ctx.agents.resume()`，不延迟。
- 会话日志是事实来源：session 的 model、cwd、effort、permission **覆盖**窗口显示。
- cwd 按 dsh-tui 行为取 `session.header.cwd`，不是最新的 `working-directory/change`。
- 不把会话值写回共享偏好。
- 成功后清掉 `pendingNew`，dispose 上一个会话。
- 失败时保留当前会话，返回错误。

### 会话切换

- 当前 session 正在运行时，`/new`、`/resume` 直接切会话，不需要先退出。
- 换目录用 `/new <路径>` 新建会话；停当前任务用 `/stop`；结束进程用 Ctrl+C 或系统信号。

## 4. 窗口设置与偏好

窗口设置：`provider`、`model`、`reasoningEffort`、`permissionPreset`、`cwd`。
它们首先属于窗口，不属于某个会话。

共享偏好文件（用户级，和 dsh-tui 的 `~/.dsh-tui` 同构）：

```text
~/.dsh-imi/
├─ model.json        # { provider, model }
├─ effort.json       # { reasoningEffort }
└─ permission.json   # { permissionPreset }
```

规则：

- 启动时读取偏好 seed 窗口；偏好缺失时用 profile 的 `provider` / `model` /
  `permissionPreset` 作 fallback，再退 DSH 默认。
- `/model`、`/reasoning`、`/permission` 同时更新窗口和偏好；有活动会话时立即应用到 session。
- `/new` 重新读取共享偏好（model / effort / permission），cwd 用当前窗口 cwd。
- `/resume` 用会话值覆盖窗口显示，但不回写偏好。因此 `/resume` 后再 `/new`，model / effort /
  permission 会回到最后一次 `/model` / `/permission` 的共享偏好，而不是 resumed session 的值。
  这是 dsh-tui 的行为。
- 偏好文件是**用户级共享**的：多个 bot 进程只共享“下一次新会话的默认值”，不会覆盖另一个
  进程的活动会话。
- `cwd` 不落偏好：启动时按 dsh-tui 逻辑，从进程 cwd 向上找最近的 git worktree root，
  找不到就用进程 cwd；`/new <路径>` 更新窗口 cwd；`/resume` 从 session 更新；进程重启回启动目录。

## 5. 入站

```text
IM 消息
  → backend：
      1. 只放行私聊 bot 或真正 @bot 的消息（具体 @ 判定由 backend 定义；
         fake-tui 的规则见其文档）
      2. allowedUsers 过滤
      3. 剔除 @bot 关键字
      4. 如果消息是引用回复，拼成 > 引用内容 ... + 正文
      5. 更新输出点 = 当前输入点
      6. 调用 imi_core_input(text)
  → core：
      1. 有待处理审批/问卷：去掉开头连续的 > 行，用剩余正文解析答案；失败重问
      2. 没有待处理交互且文本以 / 开头：窗口/宿主命令
      3. 否则：确保活动会话（没有就创建）→ agent.followup(纯文本)
```

- 普通消息不剥引用；模型看到的是完整的 `> 引用内容` + 正文。
- 引用 + `/status` 这类命令按普通消息进 agent，不执行命令。
- 只有待处理审批/问卷消费输入时才剥 `> ` 行；引用块只是上下文，不参与答案匹配。
- 剥掉引用后正文如果是 `/cancel`，取消当前交互；否则按审批/问卷解析，失败重问。
- 模型看不到群名、私聊标记、发送者、message id；多个聊天来源的上下文会合并。

## 6. 会话创建与恢复

### 创建

```text
ctx.agents.create({
  sessionId: `im-${randomUUID()}`,
  meta: { cwd },
  agentOptions: { provider, model, reasoningEffort? },  // 缺 provider/model 时省略
  setup: registerInteractionHandlers
})
```

创建后：

1. 应用窗口 permissionPreset；
2. 必要时用 `agent.model.select()` 补齐 model/effort；
3. 把第一条消息 `followup` 进去。

创建失败：发错误到当前输出点，窗口保持无会话；下一条非命令消息可以重试。

### 恢复

```text
ctx.agents.resume({
  resumeSessionId,
  agentOptions,          // 只是 fallback；会话日志里的 route 优先
  setup: registerInteractionHandlers
})
```

- `agentOptions` 只用于补齐缺失的 provider/model；会话记录的 `request/header` /
  `model/selection` 优先。
- 成功后从 session 读回 model、cwd、effort、permission 到窗口显示。
- 不覆盖会话记录；失败保留当前会话。

### 会话独占

- 进程内 `sessionId -> window` 归属表；
- resume 前检查 `ctx.agents.get(sessionId)`；
- 跨进程由 DSH 的 JSONL 写租约拒绝第二个写者（`SessionAlreadyOwnedError`）；
- 插件把它转成“正被其他窗口/进程使用”。

## 7. 出站

```text
agent 提交 assistant/message
  → ctx.on('session/event')，只接受当前活动会话
  → A/B/C/E 完整块：0.5s 窗口、tool 吸收
  → OutputFifo：0 立即 flush / >0 定时合并，flush 时加一个 footer
  → 单消费者发送链
  → imi_backend_send(text)
  → backend 队列化、按平台限长拆物理气泡、发到当前输出点

异步 N（job/subagent/agent/team/webhook/schedule 通知）
  → 过滤 source，绕过 OutputFifo，无 footer
  → 同一发送链
```

- 核心一次 `send` 对应一条逻辑消息；分段由 backend 按平台限制负责。
- 核心按块关闭顺序同步入队，单消费者串行调用 `send`；backend 仍保证物理气泡顺序。
- 核心不对 `send` 计时，也不加自己的超时；backend 负责保证最终返回，不会永久 pending。
- `send` 返回 boolean：true = 这条逻辑消息的所有物理气泡都发出；false = 最终失败。
- 失败：核心记日志，再 `send` 一条“消息发送失败”气泡；这条也 false 就只记日志，不递归、
  不重放。审批/问卷提示同样处理；提示发送失败时按 fail-closed 结束，不等超时。
- 所有工具调用和结果都显示；查不到 callId 的孤立 result 只记录 warning、不发气泡。工具渲染见 [tool-rendering.md](tool-rendering.md)。
- 输出流水线：`assistant/message`（非流式）→ A/B/C/E 完整块 → OutputFifo → flush（一个 footer）→ 单消费者发送链 → `send`。
- `outputIntervalSec = 0` 每块立即 flush；`> 0` 按间隔合并；用户消息、`turn/start`、idle 有特殊 flush。
- 异步 `user/message`（`tool-jobs` / `subagent-settled` / `agent-message` 等）绕过 FIFO、无 footer；`job/settled` 不显示。
- 底栏状态/指标见 [状态与底栏](../requirements/status-footer.md)；窗口状态对象见 [data-structures.md](data-structures.md)。
- `turn/end` 为错误时把错误文本发到当前输出点。
- 出站引用由 backend 配置决定（`outboundQuote: none | last-input`，默认 `none`）；核心不感知。

## 8. 审批与问答

两类交互都注册在**该 agent 的 scoped context** 上：

- `approval/request` → 发 `[审批] 工具：… 原因：…`，等待「允许/拒绝」→ 返回
  `allowed-once` / `rejected` / `cancelled` / `unavailable`。
- `user-questions/request` → 逐题发选项，按序号/标签解析 → 返回 `{ answers }`。

- 提示发到**当前输出点**，不按 turn 来源路由；单窗口一次只处理一个交互（队列）。
- 超时：审批 `cancelled`，问卷空答案。
- 群里回答需要 `@` 机器人（具体规则由 backend 定义）；私聊直接回。
- 审批/问卷的引用回答：去掉开头连续的 `> ` 行后再解析；正文如果是 `/cancel` 则取消；引用块不参与答案匹配。
- 若 agent 未处于打开回合，DSH 审批服务会失败关闭（`unavailable`）。

## 9. 状态与持久化

| 数据 | 位置 | 生命周期 |
|---|---|---|
| 窗口设置（provider/model/effort/permission/cwd） | 进程内存 | 进程退出即丢 |
| 活动会话 / pendingNew | 进程内存 | 进程退出即丢 |
| 共享偏好 model/effort/permission | `~/.dsh-imi/*.json` | 跨进程保留 |
| 会话日志 / header | DSH `$DSH_HOME/sessions` | 由 DSH 持久化 |
| 输出点 / 连接 / 发送队列 | backend 内存 | 进程退出即丢 |

- 窗口状态只在进程内存；共享偏好写 `~/.dsh-imi`；会话日志由 DSH 持久化。
- 不持久化 sessionId，不自动 resume。
- 不创建 header-only 空会话：启动不 create，`/new` 延迟到第一条非命令消息。
- 多个 bot 进程共享 `DSH_HOME` 的 sessions / credentials；`/sessions` 会看到所有 bot 的会话。
  这是 dsh-tui 多窗口的同一模型。

## 10. 安全边界

- 聊天服务只监听本机回环（默认 `127.0.0.1:7474`）；远程使用应部署在可达的公网服务上，
  bot 只发起出站连接，不需要反代或端口映射。
- `allowedUsers` 为空表示不限制；生产环境应填用户名白名单。过滤在 backend 做，核心看不到被拒绝的消息。
- 私聊只有两个参与者能读/写；群聊只有成员能读/写，邀请人必须是群成员。
- 审批策略来自窗口 permissionPreset；`workspace-write` 会要求聊天内批准；
  `danger-full-access` 不询问。
- 机器人密码只从 `passwordEnv` 指向的环境变量读取，不写入偏好文件、日志或窗口状态。

## 11. 限制

- 一个 bot 账号一个窗口；同一进程重复加载插件会被拒绝。跨进程跑同账号仍会重复收消息
  （日志和会话占用仍受 DSH 保护）。
- 一个窗口只有一个活动会话；`/new` / `/resume` 会 dispose 上一个会话，不保留后台任务。
- 输出点可能串：普通 assistant 文本会发给最后一个有效输入所在的群或私聊；模型不感知来源。
  并发场景下 `/status` 等命令的输出也可能返回到其他聊天框，这是单窗口模型的取舍。
- 暂不支持线程、图片/文件/富文本。
- 审批/问答一次只处理一个；提示发到当前输出点，不按来源路由；超时按取消/跳过。
- 会话切换用 `/new`、`/resume`；换目录用 `/new <路径>`，停任务用 `/stop`。
- 暂不支持 `/preset`；bot profile 没有挂 agent presets。需要时挂载它们或补一个薄命令。

## 12. 文档

- [backend 合同](backend-contract.md)：backend 导出的函数、过滤/引用/输出点、发送语义与配置。
- [核心设计](core.md)：配置、命令、窗口/偏好、审批/问答。
- [数据结构](data-structures.md)：窗口状态、输出块、OutputFifo、call registry、发送链、状态快照。
- [输出状态机、FIFO 与发送链](output-flow.md)：A/B/C/E/D/N、0.5s 窗口、interval flush、单消费者发送链。
- [工具渲染](tool-rendering.md)：bash/read/write/edit/问卷/子 agent、通用 fallback。
- [完整块与输出顺序](../requirements/output-flow.md)：对外输出行为。
- [状态与底栏](../requirements/status-footer.md)：tps/ttft/ctx、状态顺序、footer。
- [未决问题](open-questions.md)：实现前需要确认的边界。
- [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)：核心事件文法与稳定顺序依据。
- [DSH 异步消息](../research/dsh-async-events.md)：job/subagent/inbox 通知与顺序边界。
- [DSH/dsh-tui 研究](../research/README.md)：行为研究索引。
- [fake-tui backend](../../backends/fake-tui/docs/README.md)：本地 fake chat server/TUI、配置、过滤与验证。
- [fake-tui 协议](../../backends/fake-tui/docs/protocol.md)：NDJSON 协议。
