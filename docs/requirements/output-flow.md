# 完整块与输出顺序

> 本文定义配置值 `outputIntervalSec`、临时零间隔，以及两者共同决定的完整块 flush 行为。
> 事件顺序依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)；异步消息依据见 [DSH 异步消息](../research/dsh-async-events.md)；压缩、inbox 通知与错误事件依据见 [DSH 压缩事件](../research/dsh-compaction-events.md)。
> 工具文本格式与异步通知标签见 [工具与渲染](tools-and-rendering.md)；footer 与指标见 [状态与底栏](status-footer.md)。
>
编写原则：

DSH 事件是需求语言的一部分，研究文档中出现的事件、概念、接口可以直接使用，这是为了更简单、方便、清晰地描述需求。
但是，需求文档不是设计文档，应尽可能抽象，对于不在研究文档中的事件，需要谨慎评估其是否一定要在本文档中呈现：1. 能否抽象表述（详细的写到设计文档中） 2. 相关事件是否稳定（不易随版本变化而失效）。
如果需要，应先把证据补进研究/证据索引，再在本文引用。
黄金示例：#### 3.2.2 临时零间隔

## 1. 输出总览

```text
完整块 -> OutputFifo -> flush -> 一个 footer -> imi_backend_send()
```

- A/B/C/E/N 以及压缩开始块 K_start、压缩摘要块 K_summary 都是完整块；进入 FIFO 时**不带 footer**。
- 一次 flush 只生成一个 footer：A/B/C/E/N/K_start/K_summary 的指标 footer 在 flush 时确定。
- D 是状态气泡，不带 footer，不进入 FIFO。
- flush 只有三种类型：生效 0 的立即 flush；生效 >0 的 interval timer；idle 的特殊 flush。其他事件不定义新的 flush 类型：它们只改变原因/FIFO，或作为实时输出绕过 FIFO。
- `outputIntervalSec` 是 `/output-interval` 设置的配置值；`effectiveOutputIntervalSec` 是实际生效值：临时零间隔期间为 0，否则等于配置值。
- 生效 interval = 0：每个完整块关闭后立即 flush，正常等价于单元素 FIFO；边界一次关闭多个块时按 3.3/3.4 处理。
- 生效 interval > 0：FIFO 非空时启动一次性定时器，到点把当前 FIFO 合并成一个气泡发送。
- 合并按 FIFO 顺序，块之间用空行分隔；空块不入队。
- 一次 flush 只调用一次 `imi_backend_send()`；footer 在 flush 时生成。
- 实时命令、审批/问答提示、错误文本不进入 FIFO，直接进发送链，**不带 footer**。
- 状态提示、`[发送失败]` 也不进入 FIFO，直接进发送链，不带 footer（见 3.6）。
- A/B/C/E/N/K_start/K_summary 的 footer 状态在 flush 时确定；不修改已经入队的文本。
- 聚合气泡的 tps/ttft 取**聚合中最后一个块**的指标快照；ctx 取 flush 时当前值，status 取 flush 参数（正常为当前 status；异常开放 B 的 idle flush 用 running，见 3.4）。

## 2. 完整块

### 2.1 A：assistant 正文块

- 取 `assistant/message` 的 reasoning/text。
- 同一 message 的多个 reasoning block 合并为一个思考段，并带一个思考时长；多个 text block 按顺序合并为正文。
  思考时长按 dsh-tui 口径计算（见 [思考显示与计时](../research/dsh-tui-thinking.md)），无法计算时省略。
- 展示顺序：思考段在前，正文在后，被吸收的工具段按 **call 顺序**追加在正文后。
- 被吸收的工具段按 `callId` 配对成 `call + result` 单元：同一 call 的调用信息和结果一起渲染；结果未到时只显示调用信息，已关闭/晚到结果按 C 发送。
- `assistant/message` 里的 tool-call block **不直接渲染**，只用于预登记 `callId → name/args`。
- A 创建时启动 0.5s 窗口（`toolSettleDelayMs`，默认 500ms）；即使没有 tool-call 也启动。窗口判定用处理时的当前时间（`Date.now()`）；事件循环延迟造成的 0.x 秒偏差可接受。
- 窗口内到达的、同一 turn/step 的 `tool/call` 及其 `tool/result` 追加到 A。
- A 在以下任一情况关闭：
  - `running → idle`
  - 下一个 `step/start`
  - 下一个 `turn/start`
  - 0.5s 超时
  - 本 A 预登记但从未启动的 call 的 `tool/result` 到达（见 2.3）
- `turn/end` 不触发提前关闭。
- `toolSettleDelayMs = 0`：A 不等待，立即关闭；随后 `tool/call` 创建 B，B 也立即关闭；该 call 的 `tool/result` 到达时没有开放 B，按 C 发送。
- A 渲染后 trim 为空（应用 `/show-*` 过滤后没有可见 reasoning/text/工具段）时不发送；空判定只看 render，是否发生过吸收不影响。
- A 内可以包含工具段，但整条 A 只有一个 footer（在 flush 时生成）。
- `/show-*` 只影响 render，不改变 A/B/C 的创建、0.5s 窗口、目标归属或 FIFO 入队；render 为空的块按空块丢弃。
- 工具段可见性先 `/show-tools` 后 `/show-tools-result`：call 不可见时整个 `call + result` 段不渲染；call 可见但 result 被过滤时只渲染调用头。

### 2.2 B：独立工具调用块

- 未被 A 吸收的 `tool/call` 各自成为 B；多个 B 可以同时开放，每个 B 独立。
- B 的调用头也先过 `/show-tools`；call 不可见时 B render 为空，按空块丢弃。
- B 的结果段可见性同 A 的工具段：先 `/show-tools` 后 `/show-tools-result`；call 可见但 result 被过滤时只渲染调用头。
- B 创建时启动自己的 0.5s 窗口（时间源同 A）；对应结果在窗口内返回则并入 B，B 立即关闭。
- 窗口到期仍无结果：B 只带调用信息关闭；结果之后按 C 发送。
- 多个 B 按 `tool/call` 发生顺序输出；每个 call 独立成块。
- 每个 `tool/result` 必须按 `callId` 绑定到对应的开放块；不能只按“当前 B”猜测归属。
- `step/start` 或 `turn/start` 时仍有开放 B 属于异常：记录 warning，按创建顺序关闭；随后边界 flush 的 footer 为 `running`。
- B 不修改已经发出的 A/B。

### 2.3 C：独立工具结果

- C 是“`callId` 有记录，但没有可接收的开放 A/B”的 `tool/result`；包括对应 A/B 已关闭，以及预登记后从未启动。
- 预登记后从未启动、且来源 A 仍开放时：先关闭来源 A，再把 C 紧随后放入 FIFO，保证 A 在 C 之前；来源 A 已关闭时 C 直接放入 FIFO。
- C 立即成为完整块；结果文本 trim 后为空时渲染 `（无输出）`。
- C 也先看 call 可见性：调用被 `/show-tools` 过滤时结果不渲染；调用可见但结果被 `/show-tools-result` 过滤时也不渲染。
- **孤立 result**：`callId` 查不到记录，或 result 没有 `callId` 时，不发送气泡，只记录 warning。
- 查不到记录的孤立 result 不会触发 A 的提前关闭。

### 2.4 E：assistant/attempt

- 从 `assistant/attempt` 事件的 `stream` 取 reasoning/text。
- 渲染后可见内容（应用 `/show-thinking` 后）非空时立即作为独立块进入 FIFO；为空或仅空白时跳过。
- E 不等待 0.5s、不吸收工具、不参与目标 A。
- E 没有特殊的 idle 规则：生效 interval > 0 时和其他完整块一样进入 OutputFifo，可能被聚合；E-only idle 时按普通完整块参与 idle 聚合。

### 2.5 N：异步通知块

- N 是 `user/message` 中白名单异步 source 对应的**普通完整块**。
- N 有正文、没有自己的特殊 footer；它和其他完整块一样进入 OutputFifo。
- N 的详情见第 4 节。

### 2.6 K：压缩开始块与压缩摘要块

- 压缩相关有两个普通完整块：
  - `K_start`：`compaction/start` 触发，提示用户已开始压缩；**总是显示**。
  - `K_summary`：`compaction/summary` 触发；`/show-compact` 为 on 且**渲染后的摘要非空**时显示压缩摘要。
- 两者都是普通完整块，进入 OutputFifo，flush 时生成普通 footer；不等待 0.5s、不吸收工具、
  不参与目标 A。
- 正常路径下 `compaction/start` 与 `compaction/summary` 按 session/event 的 seq 顺序到达，`K_start` 先于
  `K_summary` 入 FIFO；插件晚加载错过 start 的边界只显示 attach 之后到达的摘要，不补 K_start，也不建立压缩零间隔。
- 压缩期间临时零间隔生效（相关原因进入 active，见 3.2.2.5）。
- 随后的 `user/message` source `compact-checkpoint` 是同一个摘要的模型可见副本，**忽略不显示**，避免重复。
- `compaction/prune` 是 log-only 事务，不产生 K 块，也不进入压缩期间临时零间隔。
- 手动 `/compact` 可以在 idle 运行（`compaction/start.turn = null`）；此时 K_start/K_summary 仍按普通完整块 flush，footer 取当时 status（通常 `idle`），但**不构成 idle 标记**、不触发 D。

## 3. OutputFifo 与 flush

### 3.1 普通 interval flush

- `effectiveOutputIntervalSec > 0` 时，FIFO 第一次非空启动一次性定时器。
- 到点 flush 当前 FIFO；如果之后又有新块，重新启动定时器。
- 普通 interval flush 的 footer 取 flush 时当前 status；正常运行时为 `running`（idle 的特殊 flush 见 3.4）。
- `effectiveOutputIntervalSec = 0` 时没有 interval 定时器，每个完整块关闭后立即 flush；边界事件一次关闭多个块时，按 3.3/3.4 的边界 flush 规则处理。

### 3.2 `/output-interval`、用户消息与临时零间隔

#### 生效 interval 的统一行为

`effectiveOutputIntervalSec` 由配置值 `outputIntervalSec` 和临时零间隔原因共同决定。以下规则对“配置为 0”“临时零间隔为 0”“交互零间隔为 0”同样适用：

- 生效值 = 0：
  - 取消 interval timer；
  - 当前 FIFO 立即 flush，footer 取当时 status；空 FIFO 是 no-op；
  - 之后每个完整块关闭后立即 flush，不启动 interval timer；
  - 仍在 0.5s 窗口里的 A/B 不强制关闭。
- 生效值 > 0：
  - 完整块正常进入 FIFO，不立即 flush；
  - FIFO 非空时确保存在一次性 interval timer；已有 timer 不因新块重置。
- 配置或原因变化导致生效值变化：
  - 变为 0：取消旧 timer，flush 当前 FIFO；
  - 变为 > 0：取消旧 timer；不立即 flush；FIFO 非空时按新值启动一次性 timer。
- idle 的特殊 flush、D 和实时输出不走本节，分别见 3.4、3.5。

#### 3.2.1 `/output-interval`

- `/output-interval <sec>` 只修改配置值 `outputIntervalSec`；**不清除**临时零间隔。
- 设置后按上面的**生效 interval 统一行为**处理 FIFO。
- 临时零间隔结束后使用修改后的配置值；`/output-interval` 本身不改变临时零间隔的恢复条件。
- 命令本身走实时输出，不进入 FIFO；它是实时命令里会按生效 interval 处理 FIFO 的例外（见 3.5）。
- 实时命令不触发用户输入原因；审批/问答回答不触发用户输入原因，按 3.2.2.4 处理。
- `/output-interval` 的命令回复在 FIFO 处理之后入队；如果设置导致当前 FIFO 被立即 flush，回复会排在这些已 flush 正文之后。
- 只影响当前窗口，不持久化。

#### 3.2.2 临时零间隔

##### 3.2.2.1 原因集合与计数

- 有四类独立触发：**用户输入**、**回合开始**、**交互**、**压缩期间临时零间隔**。交互见 3.2.2.4，压缩期间临时零间隔见 3.2.2.5。
- 每类原因同一时刻只贡献 0/1，不按用户消息条数或 turn 数叠加。同一类原因重复触发只更新它的等待集合/目标（用户输入追加锚点并使旧目标失效；`turn/start` 替换本 turn 目标；交互更新 token；压缩置位），**不新增计数**。
- `effectiveOutputIntervalSec = 0` 当原因集合非空；最后一个原因清除后才恢复 `outputIntervalSec`。
- 用户输入原因和回合开始原因是**两个独立原因**，不再合并。这样用户输入失败时只结束用户输入原因，不会误伤仍在等待首条 A 的回合开始原因。
- 触发只做两件事：对应原因进入 active；用户输入原因保留仍在等待的锚点，回合开始原因替换本 turn 的目标。FIFO 的取消 timer、立即 flush、footer 状态等，全部复用上面的**生效 interval 统一行为**。
- 原因清除后同样复用统一行为：原因集合仍非空则继续 0；为空则按恢复后的配置值维护 timer。

##### 3.2.2.2 用户输入原因

生效：

- `imi_core_input()` 判定一条消息为非命令用户消息时生效。
- core 必须先登记原始 `UserMessage` 的 id，再把同一条消息投递给 agent；当前 DSH 的投递/插话接口是 `followup` / `steer`，但需求只要求“投递前登记同一个 id”，具体接口变化不影响本条。

两个锚点：

- **接纳锚点**：该消息被主 agent 领取的 `agent/inbox/claimed` 事件。领取表示 agent 已接管这条消息。
- **可见锚点**：该消息以同一 id 写成 `user/message` 的事件。可见锚点表示模型真正能看到这条消息。
- 目标 A 必须晚于可见锚点；只有接纳、没有可见的消息不能产生本原因的目标 A。
- “等待中的用户输入”包括三类：未接纳（尚未 claim）、已接纳未可见（claim 后尚未 `user/message`）、已可见但尚未产生目标 A。

目标 A：

- 在本次触发之后、所有等待中的用户输入都已写成 `user/message` 或已被移除之后，产生的第一条**实际发送**的非空 `assistant/message` A 块。
- 触发前已在 FIFO 的 A 不算目标，会在下一次 flush 中发送；仍在 0.5s 窗口里的 A 也不算目标，关闭后因生效 0 立即发送。两者都不结束本原因。
- 新的用户输入会使之前尚未发送的 A 不再作为本原因的目标；旧 A 即使后来发送，也不结束本原因。
- 目标 A 被某次 flush 包含（单独或与其他块聚合）即算发送；本原因在该 flush 入发送链之后清除。
- A 渲染后 trim 为空（无可见 reasoning/text/工具段）：清掉本次目标，在同一 turn 内继续等下一 A；本原因不结束。若到 `turn/end` 仍没有目标 A，按 `turn/end` 规则结束。

结束条件：

- 目标 A 实际发送后；
- 输入在接纳前失败、被撤回、被拒绝或投递失败（当前 DSH：`agent/inbox/discarded`；core 投递失败同样处理），移除该输入；如果已无等待中的用户输入和待发送目标，本原因立即结束，**不能残留到下一次 A**；
- 输入已被接纳，但在该 step 的 `assistant/message` 之前没有出现同一 id 的 `user/message`，或到 `turn/end` 时仍未出现：视为该输入不会产生目标 A，移除它；如果已无等待中的用户输入和待发送目标，本原因结束；
- 普通 `turn/end` 时，如果目标 A 已产生但尚未发送，或仍有**未接纳（pending）**的输入，本原因**不结束**；已接纳但未可见（claimed）的输入按上一条视为丢失并移除；已可见但本轮没有目标 A 的输入也视为已不可能再产生目标并移除；移除后已无等待输入和目标 A 时本原因结束；
- `running → idle`、会话切换或 reset 时强制结束。

##### 3.2.2.3 回合开始原因

生效：

- 主 agent 的每个 `turn/start` 生效，并替换本原因的目标。
- 本次 `turn/start` 之后产生的第一条实际发送的非空 A 是目标；目标 A 为空时，在同一 turn 内等下一 A。上一 turn 产生但尚未发送的 A 会在 `turn/start` 的激活 flush 中发出，不消耗本次 turn 的目标。

结束条件：

- 目标 A 实际发送后；
- 该 turn 结束且已不可能再产生目标 A；
- 普通 `turn/end` 时，如果目标 A 已产生但尚未发送，不结束，等它发送或 idle/reset；如果该目标 A 在 `turn/end` 之后才渲染为空，回合开始原因结束，不再等下一 A；
- `running → idle`、会话切换或 reset 时强制结束。

回合开始原因不依赖用户输入是否可见；它只关心本 turn 的首条实际发送 A。用户输入原因和回合开始原因可以同时等待同一个 A：该 A 满足两者时，同时结束两者。

##### 3.2.2.4 审批/问答期间

- 审批或用户提问请求真正需要用户输入时，交互原因进入 active；FIFO 按上面的**生效 interval 统一行为**处理。交互提示本身仍走实时输出，不进入 FIFO、不带 footer。
- 自动允许、不需要用户输入的审批不进入交互零间隔。
- 该原因不设置目标 A，也不依赖 `assistant/message`。
- 交互结束（回答、取消、超时、fail-closed）后：
  - 清除交互原因；
  - 按统一行为重新处理 FIFO：如果还有其它临时零间隔原因 active，继续保持 0；否则恢复配置值并维护 timer；
  - 回答本身不触发 3.2.2.2 的用户输入原因。
- 交互结束的 flush 如果同时发送了目标 A，按目标 A 规则清除对应原因并再次重算生效值；后续输出使用最终值。
- 临时零间隔原因可以叠加：原因集合非空时 `effectiveOutputIntervalSec` 为 0；交互结束只清除交互原因，原因集合仍非空时继续保持 0。
- `running → idle` 时强制恢复会清除交互原因。

验收至少覆盖：

- 审批/问答开始时 flush FIFO 并进入 0；交互结束后清除交互原因，原因集合为空时恢复配置值。
- 交互期间用户消息/`turn/start` 目标 A 仍未发送时，交互结束不恢复，继续 0 到目标 A。
- 目标 A 在交互期间发送后，目标原因清除，但交互原因继续 0 到交互结束。
- `/output-interval` 在临时零间隔期间修改配置，不清除临时零间隔；结束后使用新配置值。

补充说明（不是新增需求）：A/B 仍在 0.5s 窗口时不在 FIFO；交互提示走实时输出，所以提示可能先于 A 出现。这是 0.5s 窗口 + 临时零间隔的自然结果。

##### 3.2.2.5 压缩期间

- 生效：`compaction/start` 到达时，压缩期间临时零间隔进入 active；FIFO 按“生效 interval 统一行为”处理。
- 结束：当前有 active 压缩时，`compaction/end` 到达即结束压缩期间临时零间隔并重算生效值；正常完成、空闲手动压缩被 `/esc` 取消和压缩失败都以 `compaction/end` 收尾。running 中 `/esc` 中断 turn 时由 `running → idle`/reset 强制结束。没有 active 压缩的 `compaction/end` 忽略，不改变生效 interval，也不影响已在等待的 flush。
- 压缩摘要只可能产生 K_summary，不结束压缩期间临时零间隔；K_summary 在生效 0 下立即发送，interval 继续保持 0 到压缩结束。
- 压缩期间临时零间隔不设置目标 A。
- 手动 `/compact` 可以在空闲运行：没有 turn 目标，K_start/K_summary 仍按普通完整块 flush；footer 取当时 status（通常 `idle`），但**不构成 idle 标记**、不触发 D。
- 空闲手动压缩可被 `/esc` 取消；取消和失败一样以 `compaction/end` 收尾。
- K_start/K_summary 可能先于仍在 0.5s 窗口里的 A/B 出现；压缩开始不强制关闭窗口，这是 0.5s 窗口 + 生效 0 的自然结果。
- 若 `compaction/end` 缺失（压缩被异常中断/退出），最迟在下一次 `running → idle`、主 agent `turn/start` 或会话/agent reset 时清除，不能把 0 残留到后续 turn；纯 idle 手动压缩没有 `running → idle`，靠 `turn/start` 或 reset 兜底。

验收至少覆盖：

- `compaction/start` 后进入 0，`compaction/end` 后恢复；
- `/show-compact off` 或摘要为空时，没有 K_summary 但仍然在结束时恢复；
- 摘要未到、只有 `compaction/end(error)` 时，也恢复；
- 与其它原因叠加时只清除压缩期间临时零间隔。
- 手动 `/compact` 在空闲：K_start/K_summary 带 idle footer 但不是 idle 标记，不发 D；`/esc` 取消后由 end 恢复；缺失 end 时 `turn/start` 或 reset 兜底，不把 0 带进后续 turn。
- 没有 active 压缩的 `compaction/end` 不改变生效 interval，也不影响已在等待的 flush。

##### 3.2.2.6 原因重叠与恢复

- 同一个 A 可以同时结束多个原因；只满足其中一个时，只结束该原因。
- 原因清除发生在目标 A 所在 flush 入发送链之后；清除一个原因后原因集合仍非空，继续保持 0。
- 目标 A 所在 flush 已清空 FIFO，因此清除原因后不启动 interval 定时器；恢复配置值不改变已经入队的气泡。
- N、K_start/K_summary、D、实时命令/错误、命令回复、FIFO 中已有的 A 发送，都不恢复临时零间隔。
- 配置值本来就是 0 时，临时零间隔没有额外效果；仍按目标规则清理原因。
- `/output-interval` 只改配置值，不清除任何原因、锚点或目标；设置后按当前生效 interval 处理 FIFO。
- `running → idle` 时强制清除所有原因、待处理输入和待发送目标，恢复 `effectiveOutputIntervalSec = outputIntervalSec`；idle flush 仍按 3.4 执行。
- `/new`、`/resume` 或主 agent 替换时清除所有原因、锚点和目标。

##### 3.2.2.7 验收至少覆盖

- `/output-interval 0` 立即 flush FIFO，后续完整块立即发送；仍在 0.5s 窗口的 A/B 不强制关闭；修改配置不清除临时零间隔。
- 用户消息从 `imi_core_input()` 开始保持 0；排队/插话、尚未被 agent 接纳期间不恢复；接纳并写成 `user/message` 后，首条可发送 A 发送时结束用户输入原因。
- 接纳后、`user/message` 前产生的 A 不是用户输入原因的目标；`user/message` 后的首条可发送 A 才是。
- 多条用户消息排队时，目标 A 必须晚于所有待处理输入的可见锚点；一个 A 发送后，用户输入原因结束。
- 投递失败、接纳前撤回/拒绝、接纳后没有对应 `user/message`：该输入移除，不阻塞目标 A；如果没有任何已可见输入在等 A，用户输入原因结束，也不残留到下一次 A。
- 一条输入已写成 `user/message`、另一条丢失：丢失清理不能结束用户输入原因；下一条 A 仍按已可见输入成为目标。
- claimed 但未 visible 的输入遇到 `turn/end`：按丢失移除；若没有 pending/visible/目标，用户输入原因结束，不能残留到下一次 A。
- 用户输入失败时，如果当前 turn 的回合开始原因仍在等首条 A，继续保持 0；该 A 发送后只结束回合开始原因。
- 用户输入失败时，如果回合开始原因已经结束，原因集合为空，立即恢复配置值。
- `turn/start` 后持续到该 turn 的第一条可发送 A；异步唤醒场景 N 不恢复。
- 用户输入与 `turn/start` 同时 active 时，一个 A 同时满足两者则同时结束；只满足一个时只结束一个。
- `turn/start` 的激活 flush 发出上一 turn 未发送的 A 时，不消耗本 turn 的目标；本 turn 仍等自己的首条 A。
- 普通 `turn/end` 时目标 A 已产生但尚未发送，原因不提前结束，A 仍按 0 立即发送。
- 普通 `turn/end` 时只有已可见输入、没有目标 A：该输入移除，若没有其他等待输入则用户输入原因结束；不能残留到下一次 A。
- `turn/end` 时已有目标 A、之后该 A 才被过滤为空：目标清空，用户输入原因结束（除非还有 pending 输入），不能等下一次 A；回合开始原因也结束，下一次 turn 重新建立。
- 目标 A 为空/丢弃时，同一 turn 内继续等下一 A；原因不恢复。若 turn 结束仍无目标 A，按 `turn/end` 规则结束。
- idle 时强制恢复，即使目标 A 尚未发送。

### 3.3 `turn/start`

- 每个主 agent 的 `turn/start` 触发 3.2.2 的**回合开始原因**，不是用户输入原因：
  - 回合开始原因进入 active；按统一 0 行为 flush 当前 FIFO。此时 status 已是 `running`，所以 footer 为 `running`；这次激活 flush 不恢复临时零间隔；
  - 本次 `turn/start` 之后的第一条可发送 A 是该原因的目标；它发送后清除回合开始原因，原因集合为空时恢复配置值；
  - 上一 turn 已产生但尚未发送的 A 在激活 flush 中发出时，只按各自的目标规则清除用户输入原因，不消耗本次回合开始原因。
- `turn/end` 本身不 flush；这样最后一个 turn 的 idle 可以折进聚合 footer。
- 多 turn 运行中，上一 turn 的输出在下一 turn 开始时及时发出。
- 如果 `turn/start` 由异步消息唤醒，N 不恢复；新 turn 的第一条可发送 A 作为回合开始原因的目标，发送后清除该原因。
- 唤醒型 N 在 `turn/start` 之后的第一个 step 写入；此时临时零间隔已生效，N 作为完整块立即 flush。实时性来自 `turn/start` 的临时零间隔，不是 `turn/start` 的激活 flush 本身。
- `step/start` 在生效 interval >0 时只关闭 A/B 入 FIFO，允许一个 turn 内跨 step 聚合；生效 interval =0（配置为 0 或临时零间隔）时边界块立即 flush。

### 3.4 idle

`running → idle` 到达时：

1. 取消 A/B 的 0.5s 定时器。
2. 关闭开放的 A/B；完整块进入 FIFO，**不自动 flush**。
3. 如果有异常开放的 B：
   - 记录 warning；
   - 取消 flush 定时器；
   - 以 `running` footer flush FIFO；
   - 发送 D，结束。
4. 否则取消 flush 定时器，以 `idle` footer flush FIFO。
5. 如果 FIFO 为空（没有任何块被 flush），发送 D。

- D = `[状态变更] idle`，无 footer。
- 正常情况下 idle 时不应有开放 B；出现时按异常路径处理，B 不会拿到 idle footer。
- 没有异常开放 B 时：不区分 FIFO 里的块类型；FIFO 非空 -> 聚合 footer 为 idle，不发 D；FIFO 为空 -> 发 D。
- 有异常开放 B 时：不折 idle，running flush 后发 D。
- 正常的 `running → idle` 且发送成功时，每个 run 恰好一个 idle 提示：聚合 footer = idle 或 D，二选一。reset/agent dispose/send 失败不保证，见 3.2.2.6 的强制恢复与 3.6 的发送失败语义。
- `running → idle` 时强制恢复临时零间隔：清除所有临时零间隔原因、待处理输入和待发送目标，恢复配置值；即使 idle flush 不含目标 A 也一样。

### 3.5 实时命令与错误

- `/status`、审批/问卷提示、错误文本等实时输出不进入 OutputFifo，直接进发送链。
- 实时输出**不带 footer**；不生成指标 footer，也不构成 idle 标记。
- 实时输出不 flush 待聚合 FIFO；它可能插到待聚合正文前面。例外：`/output-interval` 会按生效 interval 处理 FIFO（见 3.2.1）；审批/问答提示按 3.2.2.4 进入交互临时零间隔。
- 实时命令不触发、不恢复 3.2.2 的临时零间隔，也不消耗任何原因的目标 A；审批/问答提示按 3.2.2.4 单独处理。
- 错误统一显示固定文案 `[错误] 当前回合失败。`，不解析、不回显错误内容；用户只需要知道发生了错误。
- 同一个 turn 的错误只显示一条：`agent/error` 与 `turn/end` error **先到先发**，后到的忽略；同一个 turn 的多个 `agent/error` 也只发第一条。`turn/end` 事件本身没有 `step`，错误去重按 turn，不按 `turn/step`。
- `agent/error` 立即实时发送；不缓存、不等待 `turn/end`，也不需要在 `turn/start`/idle 兜底。
- `turn/end` 只有 `error` 原因可能补发错误气泡；`aborted`、`max-tokens`、`blocked` 不额外发气泡。
- 正常路径下 `agent/error` 先于 `turn/end` 发出，因此 `turn/end` error 只作为没有观察到 `agent/error` 时的兜底。

验收至少覆盖：

- 同一个 turn 先到 `agent/error`、后到 `turn/end` error：只发一条固定错误气泡。
- 同一个 turn 先到 `turn/end` error、后到 `agent/error`：同样只发一条。
- 同一个 turn 有多个 `agent/error`：只发第一条。
- `agent/error` 没有对应 `turn/end`：已经立即发送，不需要额外兜底。

### 3.6 状态提示与发送失败

- 以下实时旁路提示不进入 FIFO、不带 footer、不参与 FIFO 聚合或顺序判定：
  - `[插话] 已进入当前回合`、`[插话] 未送达...`、`[插话] 未送入...`；
  - `/esc` 确认、审批/问卷之外的状态提示；
  - `[发送失败] 消息未送达。`。
- 这些提示的具体触发与文案见 [输入、插话与 `/esc`](input-turn-control.md)、[审批与问卷](interactions.md)、[命令与配置](commands-and-config.md)、[状态与底栏](status-footer.md)。
- 发送失败：核心记日志并直接进入发送链发 `[发送失败] 消息未送达。`；不带 footer；可能排在之后已发出的输出后面；自身失败只记日志，不递归、不重试、不重放。
- 审批/问卷提示发送失败：核心按 fail-closed 结束，不等超时。
- 状态提示不改变临时零间隔原因，也不消耗目标 A。

## 4. 异步消息 N

N 是核心 turn 文法之外的异步通知，但在输出流水线里是**普通完整块**。

### 4.1 来源

- 展示 `user/message` 中这些 source：
  - `tool-jobs`：后台任务完成通知
  - `subagent-settled`：子 agent 完成；仅当 `/show-subagent-result` 为 on（默认 on）时显示
  - `agent-message`：子 agent 发来的消息
  - `team-message`、`webhook`、`schedule`：团队/外部/定时通知
- 不展示：
  - `user`：用户输入已由 backend 展示
  - `user-approval`：审批策略提示
  - `compact-checkpoint`：压缩摘要的模型可见副本；已由 K_summary 从 `compaction/summary` 渲染，忽略避免重复
  - `agent-instructions`、`runtime-context`、`time-context`、`skill-catalog` 等内部上下文
- **不展示 `job/settled`**：它是 log-only 终态记录；后台任务完成应展示 `tool-jobs` 通知。前台工具的完成已由 `tool/result` 展示。
- 展示源以 `user/message` 为准，不重复发送 `agent/inbox/spliced.inserted` 中的同一条消息；N 只从 `user/message` 渲染。

### 4.2 输出规则

- N 有可见文本时成为完整块，进入 OutputFifo。
- 生效 interval = 0：N 立即 flush，带普通 footer。
- 生效 interval > 0：N 进入 FIFO，和其他完整块一起聚合，flush 时统一加一个普通 footer。
- N 的 footer 状态是 flush 时的状态，不是 N 生成时的状态；N 生成时一定处于 running step。
- N 在 idle 聚合气泡中时，footer 是 `idle`；N 位于 footer 上方，表示它在该 idle 之前产生。
- N 的指标按 B/C/E 的“当前/最近值”处理；N 是聚合中最后一个块时，footer 使用 N 创建时的指标快照；算不出来时显示 `--`。
- N 文本 trim 后为空时不发送，也不单独发送 footer；最多 20 行，超出追加 `…`。
- N 只从 `user/message` 渲染；不允许改成从 `agent/inbox/spliced.inserted` 渲染。

### 4.3 顺序与实时性

- N 在 `user/message` 回调里同步进入 FIFO。
- 异步 `user/message` 只在 step 内产生，位于 `step/start` 之后、该 step 的 `assistant/message` 之前；`step/start` 已经关闭并 drain 了更早的 A/B。因此 N 入 FIFO 时没有开放 A/B，FIFO 顺序把 N 排在更早产生的所有完整块之后、后续块之前。
- N 与实时命令仍然没有稳定先后：实时命令绕过 FIFO，可能插到待聚合正文前面。
- 唤醒型 N：异步消息唤醒 idle 时，`turn/start` 已经把生效 interval 设为 0；N 在随后的 step 写入并立即 flush。实时性来自 `turn/start` 的临时零间隔，不是 `turn/start` 的激活 flush。
- 运行中的 N 不保证实时性：它可能等到 interval timer、用户输入激活 flush、交互开始/结束、下一次 `turn/start`、idle flush 或 `/output-interval` 才发出。`step/start` 在生效 interval >0 时不 flush，不会因为 step 边界提前发出 N。
- N 不改变临时零间隔原因，也不设置或消耗任何原因的目标 A；N 在生效 0 下立即 flush 是普通完整块行为。
- 会话切换（`/new`、`/resume`）或主 agent 替换时，FIFO 中未 flush 的 N 随 FIFO 丢弃；已经进入发送链的 N 不能撤回，按发送链顺序先发完。
- N 可以出现在 D 之后：那是 D 之后新 run 产生的 N；idle 之前产生的 N 不会排在本次 idle 标记之后。

### 4.4 格式

- 格式、标签（`[任务]` / `[子 agent]` / `[agent]` / `[team]` / `[webhook]` / `[schedule]`）、
  20 行截断和 `/show-subagent-result` 规则见 [工具与渲染](tools-and-rendering.md) 的异步通知部分。
- 子 agent / agent 的 closing message 可能很长；按工具与渲染的 20 行规则截断，不做二次摘要。
- 不扩展来源；按当前需求不做 `tool-jobs` / `subagent-settled` 去重。

## 5. 顺序

- 完整块的生成顺序 -> OutputFifo 顺序 -> flush 顺序 -> 发送链顺序。
- A/B/C/E/N/K_start/K_summary 的输出顺序由关闭/入队和 flush 决定；K_start 在 `compaction/start` 入队，K_summary 在 `compaction/summary` 入队。
- D 在本轮 A/B/C/E/N/K_start/K_summary 之后。
- N 可以出现在 D 之后；那是新 run 的 N。
- 实时命令可能插到待聚合正文之前；这是“不受 output-interval 限制”的取舍。
- 临时零间隔只改变 flush 时机，不改变 A/B/C/E/N/K_start/K_summary/D 的生成顺序和发送链顺序。

### 5.1 异步 N 与 idle 标记的顺序推断

定义：

- **idle 标记 M**：`running → idle` 的 idle flush 产生的气泡，或 D。
- idle 标记由触发事件决定，不由 footer 文本决定；带 `running` footer 的 A/B/C/E/N/K_start/K_summary 不是 idle 标记。
- 实时输出没有 footer，不构成 idle 标记。手动压缩等非 idle 触发、但 footer 恰好为 `idle` 的块也不是 idle 标记。
- 因此手动 `/compact` 在 idle 产生的 K 块不参与 N 的 idle 顺序推断。
- 对 N 而言：
  - 如果 N 在 M 的气泡内、位于 footer 上方，N 在 M **之前**；
  - 如果 N 不在 M 的气泡内，按 N 所在气泡与 M 的发送链入队顺序比较；
  - N 在 M **之后** ⇔ N 生成于 M 之后的 run。
- “之前/之后”指发送链入队顺序或气泡内相对 idle footer 的位置，不是用户实际读到的时间。发送链可能因前一条 `send` 未返回而延迟，但不能重排。

必须成立的推断：

1. **N 在最近的 idle 标记之后**（以 N 生成时点为准）：该 idle 标记对应的睡眠已经结束；N 生成时模型处于 running step。唤醒者可能是 N、用户消息、另一条异步消息或其他唤醒源；本需求不要求区分。
2. **N 在某个 idle 标记之前**（包括在 idle 聚合气泡内、footer 上方）：N 已在该 idle 之前被消费（通常属于刚结束的 run，或更早的 run）；该 idle 之后若再醒来，唤醒者是 idle 之后的新事件，不是这条 N。

为什么成立：

- N 在 `user/message` 回调里同步进入 FIFO；
- `running → idle` 先 drain + flush FIFO，再发 D；因此 idle 之前产生的 N，要么已经是 idle 标记之前的独立气泡，要么就在该 idle 气泡的 footer 上方；
- 不可能出现“idle 之前产生的 N 被排在本次 idle 标记之后”；
- idle 之后产生的 N 只能在后续 run 产生，其气泡在 idle 标记之后。

因此：

- N 在某个 idle 气泡 M2 的 footer 上方时，它对 M2 是“之前”，不是 M2 的唤醒者；但它对 M2 之前的上一个 idle 标记 M1 仍是“之后”，如果它是 M1 之后的第一条 N，它仍然可能是 M1 的候选唤醒者。两条推断对应不同的 idle 标记，不矛盾。
- 唤醒型 N 由 `turn/start` 的临时零间隔立即 flush，因此会作为 idle 标记之后的独立气泡出现，不会被折进后续 idle 聚合；这句是“唤醒实时性”的实现保证。

为保证上述推断，实现不得破坏：

1. N 只从 `user/message` 渲染，不从 `agent/inbox/spliced.inserted` 渲染。
2. N 在 `user/message` 回调里同步 `pushComplete`；不得 `await` 后再入队。
3. `running → idle` 必须在发 D 之前同步 drain + flush FIFO；N 在 idle 气泡里时 footer 追加在 N 之后。
4. 所有输出（A/B/C/E/N/K_start/K_summary、D、实时命令/错误、状态提示）走同一个单消费者发送链；压缩块/N/D 不绕过、不并发。
5. backend 必须按 `send` 调用顺序发送。
6. `agent/status` / `session/event` 监听保持同步；`agent/status` 使用 `{ prepend: true }`，避免其他 listener 在 idle 回调里重入唤醒，导致 idle 标记晚入队。
7. 只处理当前活动会话和主 agent；`/new`、`/resume`、agent 替换时必须清理旧会话的所有输出状态（定时器、开放块、临时零间隔、锚点/目标、待 flush 内容、状态/指标等），不能把旧会话气泡混进新会话顺序。
8. N 的 footer 状态在 flush 时确定；N 在 idle 气泡 footer 上方不改变“N 生成时 running”的事实。
9. idle 判定必须区分 idle flush/D 与 running flush；N 只有在 idle flush 气泡内、footer 上方时才算“在该 idle 之前”，running footer 的 N 不是 idle 标记。

验收至少覆盖：

- N 在 idle 之前进入 FIFO，interval >0：idle flush 产生 N + idle footer 气泡，N 在 footer 上方，不发 D。
- N 在 idle 之前已被 timer/用户输入/turn/start 等 flush：N 气泡在 idle 标记之前。
- N 在 idle 之后（唤醒）：turn/start 临时零间隔使 N 立即 flush，N 气泡在 idle 标记之后。
- N 在下一个 idle 气泡 M2 里：对 M2 是之前，对上一个 idle M1 是之后；两种推断分别成立。
- 带 running footer 的 A/B/C/E/N/K_start/K_summary 不被当作 idle 标记。
- 手动压缩 K 块带 idle footer 但不是 idle 标记，不改变 N 的 idle 顺序推断。
- 前一条 `send` 未返回时，N 仍在正确的发送链位置。

## 6. 范围与链接

- 工具文本格式、异步通知标签/20 行截断、`/show-subagent-result` 见 [工具与渲染](tools-and-rendering.md)。
- 底栏格式、tps/ttft/ctx、压缩开始/摘要块的输出见 [状态与底栏](status-footer.md) 和 [命令与配置](commands-and-config.md)。
- `/output-interval`、`/show-*` 命令参数与默认值见 [命令与配置](commands-and-config.md)。
- 插话成功/未送达、`/esc` 确认见 [输入、插话与 `/esc`](input-turn-control.md)。
- 审批/问卷的提示、答案、超时、`/esc` 见 [审批与问卷](interactions.md)。
- 发送并发、backend FIFO、失败语义见 [backend 合同](../design/backend-contract.md)。
- OutputFifo、定时器、目标 A、临时零间隔、异步 source 的具体实现见 [输出状态机、FIFO 与发送链](../design/output-flow.md)。
