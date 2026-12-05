# 架构与设计原则

> 本文只保留设计原则、进程/窗口边界和文档分工。
> 用户可见的最终行为在 [requirements](../requirements/README.md)；
> core/backend API 在 [backend-contract.md](backend-contract.md)；
> FIFO 与流控在 [output-flow.md](output-flow.md)；
> DSH/dsh-tui 的事实与证据在 [research](../research/README.md)。

## 1. 定位

dsh-imi 是 DSH 的**界面/窗口**，不是第二套 agent、工具或配置中心。

- 能力来自 DSH 宿主：agent、工具、会话、命令、权限、审批/问答、模型路由。
- dsh-imi 负责：窗口状态、输入输出、命令路由、审批/问答回填、偏好和会话生命周期。
- backend 负责：IM 连接、过滤、引用拼装、输出点、分段和发送。

## 2. 设计原则

1. **只做界面，不做能力。**
   不重写 agent、工具、会话、权限；不添加人格、记忆、额外工具、Web 管理台。
2. **一个 dsh 进程 = 一个 bot 账号 = 一个前台窗口 = 一个 backend 实例。**
   一个进程只加载一个 backend、只登录一个账号；多个 bot 用多个进程。
3. **只有文本过界。**
   核心不知道平台 message id、sender、群/私聊、输出点和平台能力；backend 不知道
   DSH 会话、命令、agent 和审批语义。核心只知道自己的 DSH `UserMessage` id，用于
   输出流控的插话锚点，不把它当作平台身份。
4. **dsh-tui 是默认行为基线。**
   dsh-imi 的用户可见行为默认照 dsh-tui；无法映射到 IM 的行为（没有输入框、菜单、
   可替换 transcript、dock 等）时，先记录到需求定义记录，不自行发明。
   斜杠输入按 dsh-tui 的 commandList 行为：先查 skills，再查核心命令，都未命中才当普通输入。
5. **一次用户气泡 = 一次 `imi_core_input()` = 一次 dsh-tui 输入框 Enter 提交。**
   多行、引用、附件仍是一条输入；backend 不得把一条用户气泡拆成多次 core 输入，
   也不得把多条用户气泡合并成一次输入。
6. **一次 `/esc` = 按一次 Esc 键。**
   Esc 是分层的：先取消当前交互面板；没有面板且 agent 在运行时中断当前 turn；
   idle 手动压缩中取消压缩；没有可中断内容时无动作。`/esc` 不是“同时做所有事”的批量命令。
7. **需求与实现分离。**
   `docs/requirements/` 只写用户能看到什么、什么时候看到、失败看到什么，不写事件名、
   timer、call registry、数据结构和算法；实现方式由实现者自由决定。
   例外：output-flow/status-flow 可以引用 DSH 事件名、生效 interval 和时序约束；具体数据结构、
   timer、算法仍只写在 design。
8. **核心设计只保留三份文档。**
   设计原则/边界（本文）、core↔backend API（`backend-contract.md`）、FIFO/流控
   （`output-flow.md`）。其余内容都属于需求或研究，不写成实现设计。
9. **输出是单窗口的取舍。**
   模型不感知消息来源；输出发给最后一个有效输入点。并发/异步场景下输出可能串到
   后来移动过的聊天框，这是单窗口模型接受的限制。
10. **异常从简。**
   异常场景的处理尽可能简单、设计简约，不影响正常场景的设计。只要求用户知道有异常
   存在即可；具体是什么异常、有什么问题，不是必须的。requirements 已明确规定的错误
   文案、失败提示和审批/问卷 fail-closed 仍按需求执行。

## 3. 进程与窗口边界

```text
IM 客户端 ── IM 协议 ── IM 服务器/网关
                              ▲
                              │ bot 登录 / 入站事件 / send
┌─────────────────────────────┴──────────────────────────────┐
│ dsh 进程（一个进程 = 一个 bot 账号 = 一个前台窗口）        │
│  ┌──────────────────────┐        ┌───────────────────────┐  │
│  │ dsh-imi 核心         │◄──────►│ 选中的 backend 实现   │  │
│  │ 窗口/命令/审批/输出  │ 端口   │ 连接/过滤/引用/发送   │  │
│  └──────────────────────┘        └───────────────────────┘  │
│              ▲                                               │
│              │ DSH Host API（进程内）                        │
│  ┌───────────┴───────────────────────────────────────────┐  │
│  │ DSH Host：agent / tools / session / commands / …      │  │
│  └───────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

- 一个窗口只维护一个当前会话；`/new`、`/resume` 切换后旧会话 dispose，不并存。dsh-imi 只使用这一个会话，**主 agent 就是该会话的 agent**；子 agent 的子会话是 DSH 内部会话，不属于窗口会话，不进入输出。
- `/resume` 在旧 turn 运行时先中断旧 turn，再切换；旧会话 dispose，不存在后台会话。
- dsh-imi 与 dsh-tui 的少数有意差异：dsh-tui 会把旧会话 park 到后台继续跑，dsh-imi 一律先停止当前会话再切换/新建，旧会话 dispose。
- 后端生命周期与插件/窗口一致：启动一次 `start`，退出一次 `stop`；运行中只重复调用
  `send` 和 `imi_core_input`。

## 4. 职责边界

| 层 | 负责 |
|---|---|
| 核心 | 单窗口、窗口设置、偏好、命令、审批/问答、会话创建/恢复、DSH Host 调用、输出流控 |
| backend | IM 连接/登录/重连、消息过滤、剔除 `@bot`、引用拼装、输出点、长文本分段、发送队列、平台限长/重试 |
| DSH Host | agent、工具、会话、命令、permission、working directory、审批/问答 waterfall |

核心不负责：判断是否 `@`/私聊/引用、记录 sender/message id、维护输出点、平台分段、重放 `send`。

backend 不负责：创建/恢复会话、解析命令、审批/问答业务语义、窗口状态、偏好文件。

## 5. 安全与限制

- fake-tui/本地服务只监听回环；生产环境使用真实 IM 网关时由 backend 负责安全。
- `allowedUsers` 为空表示不限制；生产环境应填白名单。过滤在 backend 做。
- 审批策略来自窗口 `permissionPreset`；`workspace-write` 会要求聊天内批准，
  `danger-full-access` 不询问。
- 机器人密码只从 backend 配置的环境变量读取，不写日志、不写偏好、不写窗口状态。
- 一个窗口只维护一个当前会话；切换后旧会话 dispose，没有后台会话。
- 暂不支持线程、图片/文件/富文本、`/preset`。
- 多个 bot 进程共享 `DSH_HOME` 的 sessions/credentials；`/sessions` 会看到所有 bot 的会话。

## 6. 文档

- [backend 合同](backend-contract.md)：core↔backend 的四个函数、过滤、引用、输出点、发送。
- [输出流控](output-flow.md)：完整块、工具窗口（默认 500ms）、OutputFifo、临时零间隔/目标 A（含压缩）、idle 折叠、N 与压缩开始/摘要块、单消费者发送链。
- [需求索引](../requirements/README.md)：窗口/会话、输入/插话/`/esc`、交互、输出、底栏、工具、命令。
- [研究索引](../research/README.md)：DSH 事件序列、异步消息、dsh-tui 行为证据。
- [fake-tui backend](../../backends/fake-tui/docs/README.md)：本地聊天环境、配置、验证。
