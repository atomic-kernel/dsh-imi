# 事件队列与处理循环

> 实现设计基线：core 的单一事件队列、单串行处理循环与 send actor。
> 用户可见行为全部在 [requirements](../requirements/README.md)，本文不复制；
> 模块级数据结构、伪代码与算法不进设计基线，留给模块实现设计（`docs/impl/`）。
> 旧版《输出状态机、FIFO 与发送链》已被本文取代：其**语义核心（指标/目标选择/
> 块构造/边界处理/不变量）逐节承接在 [impl/output-semantics.md](../impl/output-semantics.md)**
> （含实现载体与测试锚点的迁移标注）；用户可见语义由 requirements 承接；历史文本在 git。

## 1. 架构总览

```text
事件源（唯一动作：在发生点入队，不改任何核心状态）
  backend input 回调                     → Inbound(bubble, quote)
  host 监听（session/event、agent/*）     → HostEvent(ev)
  timer 到点（flush 窗口 / 工具窗口）      → Tick(kind, id)
  send actor 完成回调                     → Sent(seq, ok)
  内部标记（交互提升）                     → Marker(...)
                 │
                 ▼
         单一 FIFO 事件队列（无上限、无优先级、无背压）
                 │
                 ▼
         单串行处理循环（core 唯一状态变更者）
         for (;;) { ev = await queue.next(); dispatch(ev) }
                 │
     ┌───────────┼──────────────────────┐
     ▼           ▼                      ▼
  输出状态机   输入/命令/交互        会话切换（唯一允许的长 await：
  (块/FIFO/    (模态/投递)          宿主会话加载/dispose；期间新事件
  zero/目标)                        只是排队，输入等切换完成后处理）
                 │
                 ▼
         send actor（独立单消费者，串行调用 imi_backend_send）
         完成结果以 Sent(seq, ok) 事件回队
```

三条全局纪律，取代旧版散落各文档的同步栈纪律：

1. **listener 只入队**。所有刺激源（host 监听、backend input 回调、timer 回调、
   send actor 完成回调）在事件发生的同步点入队，不在回调里改核心状态。
   timer 回调尤其如此：它直接调 handler 就破坏「唯一变更者」不变量。
2. **loop 是唯一状态变更者**。一次取一个事件，处理到完成；任何 handler 执行期间，
   核心状态不会被并发修改。handler 内的 `await` 从此安全——await 期间发生的一切
   只是排队，「await 后重新检查 active」的旧模式整体消失。例外仅一处：flush timer
   的 fire 点清掉自己的计时槽位是计时记账，不是核心状态变更。
3. **loop 永不 await 平台发送**。发送交给独立的 send actor，结果以 `Sent` 事件回队
   （§5）。唯一允许 handler await 的是进程内宿主调用（会话加载/dispose、宿主 API）。
   违反这条，慢平台会冻结整个循环，`/esc` 与问卷答案都无法处理，模态需求被破坏。

## 2. 事件源（五类）

1. **HostEvent**：宿主监听收到的事件——`session/event`、`agent/status`、
   `agent/inbox/*`、`agent/disposed` 等。回合错误只从 `session/event` 的 `turn/end` 取
   （回合结束提示），不监听 `agent/error`。
   其中 `surfaceOp` 为 `{ op: 'replace' }` 的 `tool/result` 是宿主的模型侧替换副本
   （压缩时的工具结果修剪），不是工具结果：`onSessionEvent` 在分发前丢弃（§8 假设 5）。
2. **Inbound**：backend `input` 回调带来的一条用户气泡（文字 / 图片 / 文件部件数组 + 可选引用块，见 [媒体](media.md)）。
3. **Tick**：timer 到点——flush interval、A/B 工具窗口 deadline。timer 回调只入队。
4. **Sent(seq, ok)**：send actor 完成一次逻辑消息发送。
5. **Marker**：内部标记事件，当前只有交互提升 `PromoteInteraction`（§6）。

事件内容从简。需要「发生时刻现场」的信息（如唤醒归因，见 §7）在入队时快照进事件，
消费时不回查可能已过期的槽位。

## 3. 顺序论证

- 入队发生在事件发生的同步点，**到达序 = 因果序**；单消费者按 FIFO 处理，
  因此**处理序 = 因果序**。正确性是构造出来的，不是从「恰好都在同步栈里」偶然得到的。
- host 事件与 `agent/status` 不在同一条带统一 seq 的流上，但单观察者 + 同步入队下
  合并顺序确定。
- handler await 宿主调用期间发生的一切只是排队：会话切换期间到达的输入排在切换
  完成之后处理——这正是需求想要的行为。
- **`agent/status` 监听必须以 prepend 注册在监听链最前**：其它 listener 在 idle
  回调里同步 followup 产生的嵌套 running，必须排在 idle 之后**入队**；prepend 保证
  的是入队序，处理序随之确定。注册顺序断言纳入验证（§10）。

## 4. 处理循环

- 形状：常驻 async 任务；队列是 notify 式异步队列（push 唤醒等待中的取数 promise），
  无轮询、无 sleep。
- 启动时机：核心装配完成、loop 已运行后才调用 `backend.start()`；早到的入站消息
  排在队列头按序处理（取代旧版 startup gate 与端口 bind/unbind 机制）。
- handler 同步或 async 均可；async 仅用于宿主调用 await（纪律 3）。
- 逐事件 catch + warn + 继续，并发一条可见异常提示（按需求总原则的 UB 定义：
  发送通道失败、未捕获异常、不变量破坏）；一个坏事件不杀死循环。
  错误提示**直送 send actor，不入事件队列**：处理错误事件本身失败会再产生错误
  事件，入队方案有反馈循环风险；直送自限（补偿气泡防递归、seq 0 不发事件）。
- shutdown：标记 closed，队列中未处理事件丢弃并 warn 一条总数，loop 退出。

## 5. send actor

- 独立单消费者任务：`enqueue(bubble)` 入队并返回序号（bubble 为文字 / 图片 / 文件部件数组，见 [媒体](media.md)）；串行调用 `imi_backend_send`
  （core 侧保证串行，匹配 [backend 合同](backend-contract.md)）。
- 所有输出（完整块聚合、实时旁路、交互提示、状态气泡、输入框编辑气泡——u 行回退退回的原消息原文，语义见需求命令与配置）都经 `enqueue` 进入 actor；
  `enqueue` 调用顺序 = 气泡顺序。（唯一例外：backend 自发的 `/set-window-here`
  固定回执不经 send actor、不产生核心事件，见 backend-contract §15。）enqueue 返回的 promise 仅供测试/调试断言，
  业务逻辑不 await 它（交互提示的等待走 `Sent` 事件，见 §6）。
- 完成结果不阻塞任何调用者：以 `Sent(seq, ok)` 事件回队。
- 失败补偿沿用旧语义：发送返回 false/抛错后，把 `[发送失败] 消息未送达。` 插到
  actor 队首（失败消息之后的下一条发送）；补偿气泡自身失败只记日志，不递归，
  且**不产生 `Sent` 事件**（无交互 token 会等它，回送只是噪声）。
- stop：在途与排队项以 false settle。

## 6. 交互事件化

- 宿主交互请求（approval/request、user-questions/request）到达时**监听只登记
  队列条目并入队 `PromoteInteraction` 标记**，不在监听栈内投递提示或触碰
  machine 状态（零间隔的开启、提示气泡的发出都发生在 loop 消费标记时）；
  提示因此排在所有更早入队的事件之后，不得越过待消费的输出块。
- 审批/问卷提示、重发、指导气泡一律 `enqueue` 给 send actor，**不在 loop 内 await**；
  投递时记录「哪个交互 token 在等哪个序号」。
- `Sent(seq, ok)` 事件被处理时：对应队列条目仍未结算 → `ok === false` 或
  token 已失效（不再 active，含外部清 token）按需求 fail-closed（审批
  `cancelled`、问卷取消）；条目已结算 → 忽略（晚到结果）。
- 用户回答与 `Sent` 以**入队序**定先后：答案先入队则答案生效（token 结束，随后的
  Sent 被忽略）；Sent 先入队且失败则 fail-closed。「先到者为准」语义与旧设计相同，
  但从真竞态变为全序下的事件比较。
- 交互结束后的推进（settle → 提升下一队列条目）发生在 loop 消费 inbound/Sent
  事件的 handler 内，同步推进即可，不另入队。

## 7. 丢失提示与唤醒归因

**丢失提示逐条发**：`/esc` 丢弃排队、`/resume` 中断旧 turn 等会触发宿主同步 emit 多条
`agent/inbox/discarded`。每条 discarded 作为独立的 host 事件入队，消费时各发一条
丢失提示（该条是唤醒锚点为 `[WARNING] 消息可能未送达。`，否则 `[INFO] 消息已丢弃。`）。
切换会话（`/new`、`/resume`、主 agent 替换/reset）时 reset 先清空台账并解除 main agent：
提示由 reset 的 `failAll()` 每条条目一条 `[INFO]`，随后同步 cancel emit 的 discarded
因 agent 已不匹配而被忽略。不需要括号或合并，顺序由队列保证。

**idle 时撤回未领取的消息**：`agent/status idle` 的 handler 在清 `runAnchor` 之前，对台账里
未 claimed 的条目逐条调用注入的 `withdraw(id)`（宿主 `inbox.remove`）。删除成功时 handler
当场结算并发丢失提示（先于 idle 标记入队）；宿主同步 emit 的 `agent/inbox/discarded`
作为独立 host 事件入队，排在 idle 之后，消费时条目已删、no-op。`remove` 返回 false（消息
已被重新唤醒的新回合领走）则不动，留给排队的 `claimed` 事件；`remove` 抛错同样按未撤回
处理（warn 后继续，条目保留），idle 收尾不中断。handler 内只做同步宿主调用，不 await。

**唤醒归因**：`directWake` 槽由 handler 在调用可能唤醒空闲 agent 的宿主调用
（followup/steer）前同步写入；`idle → running` 翻转事件**入队时快照槽值**进事件
本身（消费时槽可能已被清空）；handler 末尾未观察到翻转则清槽；翻转事件被消费时
同样清槽（翻转即消费，防残留槽被下一次翻转误判为 direct）。语义与旧设计一致：
用户唤醒不发用户起始气泡、非用户唤醒发即时自动标记。

## 8. 宿主行为假设

新架构的顺序论证全部落在下表（旧版散落在三处散文里）：

| # | 假设 | 依赖方 |
|---|---|---|
| 1 | `agent/status` 翻转（idle→running）在触发它的 followup/steer 调用栈内同步 emit | 唤醒归因快照（§7） |
| 2 | `agent/inbox/discarded` 在 cancel/drop/`inbox.remove` 调用栈内同步 emit | 丢失提示顺序与 idle 撤回（§7） |
| 3 | `compaction/start` 在压缩启动调用的首个 await 前同步 append | 压缩零间隔时序 |
| 4 | 宿主监听器按注册序同步触发；dsh-imi 的 `agent/status` 监听 prepend 注册在最前 | 入队序保证（§3） |
| 5 | 模型侧的表层替换副本在事件信封上带 `surfaceOp: { op: 'replace' }`；正常追加是 `'append'`（两者都带 `sourceEventSeqs`，不能用它判别） | 替换 `tool/result` 的丢弃：不进入 `onToolResult`，不会被当成非预期工具事件（research dsh-compaction-events §2.6） |

违反任一条属宿主行为变化，按异常路径处理（不保证顺序，只保证异常提示可见）。

## 9. 保留语义与删除清单

**保留**（语义不变，以 requirements 为准，机制改写为事件驱动）：

- 块模型：A/B/C/E/N/回合结束提示完整块 → FIFO → flush 聚合、一条逻辑消息一个 footer；压缩块 K 与非预期工具事件提示走实时旁路（无 footer）；
- 模型侧的表层替换副本（`surfaceOp: replace` 的 `tool/result`）不作为工具事件消费；
- 临时零间隔原因集合（user/turn/interaction/compaction）与目标 A；
- 投递台账、`runAnchor`、广义成功、idle 标记、自动唤醒标记；
- N 白名单、实时旁路集合、`/show-*` 只影响渲染；
- `agent/status` prepend、上表宿主假设、`assistant/message` 非流式消费。

**删除**（被队列/loop 取代）：

- `src/port.mjs` 端口模块与 bind/unbind 机制（input 改为 start 注入）；
- startup gate（pending 数组 + ready 标志 + drain）；
- 「handler 内不得先 await 再改状态」硬约束与全部配套同步纪律；
- 交互「await 提示 → isInteractionActive 重查」模式（改 §6 事件化）；
- 批量丢弃括号 `BeginLoss`/`EndLoss` marker（2026-12-12 起改为逐条丢失提示）；
- `agent/error` 监听与 turn 高水位错误去重（改为 `turn/end` 回合结束提示，每回合至多一条）；
- backend 合同的并发安全 / 内部 FIFO / 跨调用保序要求（改串行合同）。

## 10. 验证

- **行为等价以 L1/L2 验收全量重跑全绿为唯一证据**，不靠论证。
- 新增断言：
  - `agent/status` 监听注册顺序（prepend 生效，入队序正确）；
  - `input` 回调在首个 await 前完成入队（保序义务）；
  - timer 回调只入队不改状态；
  - loop 逐事件隔离（单个 handler 抛错不中断循环）；
  - 交互 fail-closed 由 `Sent` 事件驱动，答案与 Sent 的先后按入队序。
