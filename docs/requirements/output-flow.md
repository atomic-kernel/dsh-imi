# 完整块与输出顺序

> 本文定义完整块、OutputFifo、flush、临时零间隔与旁路；footer 格式/指标见 [状态与底栏](status-footer.md)，工具/异步/压缩的渲染文本见 [工具与渲染](tools-and-rendering.md)，命令语法/默认值见 [命令与配置](commands-and-config.md)。
> 状态（running/idle）转变、idle 标记与 N/idle 顺序见 [状态显示与转变时序](status-flow.md)；本文只在 idle 边界引用，不展开 idle 细节。
> 事件顺序依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)；异步消息依据见 [DSH 异步消息](../research/dsh-async-events.md)；压缩、inbox 与错误事件依据见 [DSH 压缩、inbox 与错误事件](../research/dsh-compaction-events.md)。
> UB（按原因判定：发送通道失败、未捕获异常、不变量破坏）出现后按 [需求总原则 · 失败提示与未定义行为](README.md#失败提示与未定义行为) 处理；本文后续输出保证不再适用。预期错误文案不是 UB。
>
> 编写原则：

DSH 事件是需求语言的一部分，研究文档中出现的事件、概念、接口可以直接使用，这是为了更简单、方便、清晰地描述需求。
但是，需求文档不是设计文档，应尽可能抽象，对于不在研究文档中的事件，需要谨慎评估其是否一定要在本文档中呈现：1. 能否抽象表述（详细的写到设计文档中） 2. 相关事件是否稳定（不易随版本变化而失效）。
如果需要，应先把证据补进研究/证据索引，再在本文引用。
黄金示例：§3.2.2 临时零间隔

## 1. 输出总览

```text
完整块：A / B / C / E / N / K_start / K_summary
        │ 入 FIFO 时不带 footer
        ▼
   OutputFifo
        │ flush：生效 0 立即 / 生效 >0 定时 / idle 特殊（见 status-flow.md）
        ▼
   一个气泡 = 按 FIFO 顺序合并的块 + 一个 footer
        │
        ▼
   发送链（单消费者；调用顺序 = 气泡顺序）
        │
        ▼
   imi_backend_send() → backend 输出点/分段/重试

旁路（直接进发送链）：命令、审批/问卷提示、问卷指导气泡、错误、状态提示、发送失败、
                       自动唤醒标记、广义成功气泡
        └──────────────────────────────→ 直接进发送链（无 footer）

D（idle 标记之一）、自动唤醒标记与 `[插话]` 成功（running 状态气泡，不是 idle 标记）：见 status-flow.md
```

- A/B/C/E/N/K_start/K_summary 都是完整块；进入 FIFO 时**不带 footer**。
- 一次 flush 只生成一个 footer：A/B/C/E/N/K_start/K_summary 的指标 footer 在 flush 时确定。
- D、自动唤醒标记与 `[插话]` 成功都是状态气泡，不带 footer，不进入 FIFO；D 表示 idle，自动唤醒标记表示非用户 `idle→running` 已经开始，`[插话]` 成功表示非锚点消息已被 claim（running）。自动唤醒标记即时、无条件、每自动 run 至多一条，不被可见 footer/N/`[插话]` 成功/`/show-*` 取消，详见 [状态显示与转变时序](status-flow.md) §1/§3.4。
- flush 只有三种类型：生效 0 的立即 flush；生效 >0 的 interval timer；idle 的特殊 flush。其他事件不定义新的 flush 类型：它们只改变原因/FIFO，或作为实时输出绕过 FIFO。idle 特殊 flush 的细节见 status-flow.md。
- `outputIntervalSec` 是 `/output-interval` 设置的配置值，范围 0..86400（24H）；`effectiveOutputIntervalSec` 是实际生效值：临时零间隔期间为 0，否则等于配置值。
- 生效 interval = 0：每个完整块关闭后立即 flush，正常等价于单元素 FIFO；边界一次关闭多个块时合并为一次 flush（一个气泡、一个 footer），见 3.1、3.2.2.3 与 status-flow.md。
- 生效 interval > 0：FIFO 非空时启动一次性定时器，到点把当前 FIFO 合并成一个气泡发送。
- 合并按 FIFO 顺序，块之间按 [工具与渲染](tools-and-rendering.md) §2 的分隔规则拼接（plain 用 `separator`，markdown 用 `---`）；空块不入队。
- 一次 flush 只入队一条逻辑消息（对应一次 `imi_backend_send()` 调用）；发送失败后的通用失败气泡是发送链的独立补偿，不计入该 flush。footer 在 flush 时生成。
- 目标 A/原因清除以 flush 入发送链为准，不等待 backend 送达结果。`send` 失败只记日志并补一条通用 `[发送失败] 消息未送达。`，不重试/不重放；除审批/问卷提示需要 await 结果、且交互仍 active 时按 fail-closed 处理外（见 3.2.2.4），其它输出不关心 `send` 的返回值。idle 标记、发送失败补偿气泡本身不保证可见。
- 实时命令、审批/问答提示、错误文本不进入 FIFO，直接进发送链，**不带 footer**。
- 状态提示、`[插话]` 成功、`[消息]` 已丢弃/未送达/可能未送达、`[发送失败]`、自动唤醒标记也不进入 FIFO，直接进发送链，不带 footer（见 3.3）；`[插话]` 成功虽是 running 状态气泡，但仍走旁路、不参与聚合。
- A/B/C/E/N/K_start/K_summary 的 footer 状态在 flush 时确定；不修改已经入队的文本。
- 聚合气泡的 footer 在 flush 时生成一次；tps/ttft/ctx 取值见 [状态与底栏](status-footer.md) §7，footer 状态取值见 [状态与底栏](status-footer.md) §3。
- 完整块的生成/关闭顺序就是 FIFO 顺序、flush 顺序和发送链顺序；临时零间隔只改变 flush 时机，不改变这个顺序。D、自动唤醒标记、`[插话]` 成功、N 与 idle 标记的跨源顺序见 status-flow.md。

## 2. 完整块

公共规则：A/B 有工具窗口（`toolSettleDelayMs`），只有 A 能成为目标 A；C/E/N/K 都是普通完整块——创建即入 FIFO，无窗口、不吸收工具、不参与目标 A、不恢复临时零间隔；块关闭/进入发送链后不再修改。问卷工具（DSH `ask_user_question`）例外：它的 `tool/call`/`tool/result` 不渲染为工具卡、不创建 A 的工具段/B/C、不参与目标 A 和异常 B 判定；问卷提示按 [审批与问卷](interactions.md) 的专用格式实时输出，不受 `/show-tools`/`/show-tools-result` 影响。所有完整块入 FIFO 时不带 footer，footer 在 flush 时生成；`/show-*` 只影响 render，不改变块创建、窗口、目标归属或非空块的 FIFO 顺序；render 为空按空块丢弃。

### 2.1 A：assistant 正文块

- 取 `assistant/message` 的 reasoning/text。
- 同一 message 的多个 reasoning block 合并为一个思考段，并带一个思考时长；多个 text block 按顺序用 `\n` 连接为正文。
  思考时长按 [工具与渲染](tools-and-rendering.md) §7 的 dsh-imi 口径计算（dsh-tui 活跃区间、用 `data.stream` 重建），无法计算时省略。
- 展示顺序：思考段在前，正文在后，被吸收的工具段按 **call 顺序**追加在正文后。
- 被吸收的工具段按 `callId` 配对成 `call + result` 单元：同一 call 的调用信息和结果一起渲染；结果未到时只显示调用信息，已关闭/晚到结果按 C 发送。
- A 的展示内容由 `assistant/message` 的 reasoning/text 和 `tool/call` 工具段组成；工具调用信息以 `tool/call` 为准（callId/name/arguments），A 的工具段只由窗口内、同一 turn/step 的非问卷 `tool/call` 创建。
- A 创建时启动工具窗口（`toolSettleDelayMs`，默认值见 [命令与配置](commands-and-config.md) §5）；即使没有 tool-call 也启动。窗口判定用处理时的当前时间（`Date.now()`）；事件循环延迟造成的少量偏差可接受。
- 窗口内到达的、同一 turn/step 的非问卷 `tool/call` 及其 `tool/result` 追加到 A。
- 没有 `tool/call` 的恢复合成结果按孤立 result 处理（见 2.3）。
- A 在以下任一情况关闭：
  - `running → idle`（idle 关闭后的 flush/D 处理见 status-flow.md）
  - 下一个 `step/start`
  - 下一个 `turn/start`
  - 工具窗口超时
- `turn/end` 不触发提前关闭。
- `toolSettleDelayMs = 0`：A 不等待，立即关闭；随后非问卷 `tool/call` 创建 B，B 也立即关闭；该 call 的 `tool/result` 到达时没有开放 B，按 C 发送。
- A 渲染后 trim 为空（应用 `/show-*` 过滤后没有可见 reasoning/text/工具段）时不发送；空判定只看 render，是否发生过吸收不影响。
- A 内可以包含工具段，但整条 A 只有一个 footer（在 flush 时生成）。
- 工具段可见性先 `/show-tools` 后 `/show-tools-result`：call 不可见时整个 `call + result` 段不渲染；call 可见但 result 被过滤时只渲染调用头。

### 2.2 B：独立工具调用块

- 未被 A 吸收的非问卷 `tool/call` 各自成为 B；多个 B 可以同时开放，每个 B 独立。
- B 的调用头也先过 `/show-tools`；call 不可见时 B render 为空，按空块丢弃。
- B 的结果段可见性同 A 的工具段：先 `/show-tools` 后 `/show-tools-result`；call 可见但 result 被过滤时只渲染调用头。
- B 创建时启动自己的工具窗口（`toolSettleDelayMs`，时间源同 A）；对应结果在窗口内返回则并入 B，B 立即关闭。
- 窗口到期仍无结果：B 只带调用信息关闭；结果之后按 C 发送。
- 多个 B 按 `tool/call` 发生顺序输出；每个 call 独立成块。
- 每个 `tool/result` 必须按 `callId` 绑定到对应的开放块；不能只按“当前 B”猜测归属。
- `step/start` 或 `turn/start` 时仍有开放 B 属于异常：记录 warning，按创建顺序关闭。`step/start` 在生效 interval 为 0 时边界 flush 的 footer 为 `running`，生效 interval >0 时只入 FIFO，按 interval/idle 规则取 footer；`turn/start` 总会激活 `turn/start` 原因并以 `running` footer flush。

### 2.3 C：独立工具结果

- 除问卷工具结果外，C 是 `turn/end` 之前到达、且“`callId` 有记录（记录只来自 `tool/call`），但没有可接收的开放 A/B”的 `tool/result`；包括对应 A/B 已关闭。
- 结果文本 trim 后为空时，非错误结果按 [工具与渲染](tools-and-rendering.md) 的空结果规则渲染（通用 C 为 `(no output)`，bash/read/write/edit 见各自章节）；错误结果按同一文档的错误规则。
- C 也先看 call 可见性：调用被 `/show-tools` 过滤时结果不渲染；调用可见但结果被 `/show-tools-result` 过滤时也不渲染。
- **孤立 result**：`callId` 查不到记录（包括恢复路径为没有 `tool/call` 的 call 补的合成结果）、result 没有 `callId`，或 result 在 `turn/end` 之后到达时，只记录 warning；恢复场景的异常由现有回合级提示（错误气泡、`/esc` 确认等）体现。
- 查不到记录的孤立 result 不会触发 A 的提前关闭。

### 2.4 E：assistant/attempt

- 从 `assistant/attempt` 事件的 `stream` 取 reasoning/text。
- 渲染后可见内容（应用 `/show-thinking` 后）非空时作为独立块进入 FIFO；为空或仅空白时跳过。
- E 没有特殊 idle 规则：作为普通完整块参与 idle 聚合。

### 2.5 N：异步通知块

- N 是 `user/message` 中白名单异步 source 对应的完整块；白名单只决定 N 的内容/展示，不是状态证据的完备性保证。详情见第 4 节；非用户唤醒另有即时自动唤醒标记，不依赖可见 N。

### 2.6 K：压缩开始块与压缩摘要块

- 压缩相关有两个普通完整块：
  - `K_start`：`compaction/start` 触发，提示用户已开始压缩；**总是显示**。
  - `K_summary`：`compaction/summary` 触发；`/show-compact` 为 on 且**渲染后的摘要非空**时显示压缩摘要。只保证正常压缩（有 active 的 `compaction/start`..`compaction/end`）产生的 summary 显示；异常场景（缺失 active、迟到 summary 等）不一定显示。
- `compaction/start` 与 `compaction/summary` 按 session/event 的 seq 顺序到达，`K_start` 先于
  `K_summary` 入 FIFO；插件随 dsh 一同启动，不会错过 `compaction/start`。
- 压缩期间临时零间隔生效（见 3.2.2.5）。
- `compaction/prune` 是 log-only 事务，不产生 K 块，也不进入压缩期间临时零间隔。
- 手动 `/compact` 可以在 idle 运行（`compaction/start.turn = null`）；此时 K_start/K_summary 仍按普通完整块 flush，footer 取当时 status（通常 `idle`）；idle 标记判定见 status-flow.md。

## 3. OutputFifo 与 flush

### 3.1 普通 interval flush

- `effectiveOutputIntervalSec > 0` 时，FIFO 第一次非空启动一次性定时器。
- 到点 flush 当前 FIFO；如果之后又有新块，重新启动定时器。
- 普通 interval flush 的 footer 取 flush 时当前 status；正常运行时为 `running`（idle 的特殊 flush 见 status-flow.md）。
- `effectiveOutputIntervalSec = 0` 时没有 interval 定时器，每个完整块关闭后立即 flush；边界事件一次关闭多个块时合并为一次 flush（`step/start` 见本节，`turn/start` 见 3.2.2.3，idle 见 status-flow.md）。
- `step/start` 边界：生效 interval >0 时只关闭 A/B 入 FIFO，允许一个 turn 内跨 step 聚合；生效 interval =0（配置为 0 或临时零间隔）时边界块立即 flush。

### 3.2 `/output-interval`、用户消息与临时零间隔

#### 生效 interval 的统一行为

`effectiveOutputIntervalSec` 由配置值 `outputIntervalSec` 和临时零间隔原因共同决定。以下规则对“配置为 0”“临时零间隔为 0”“交互零间隔为 0”同样适用：

- 生效值 = 0：
  - 取消 interval timer；
  - 当前 FIFO 立即 flush，footer 取当时 status；空 FIFO 是 no-op；
  - 之后每个完整块关闭后立即 flush，不启动 interval timer；
  - 仍在工具窗口里的 A/B 不强制关闭。
- 生效值 > 0：
  - 完整块正常进入 FIFO，不立即 flush；
  - FIFO 非空时确保存在一次性 interval timer；已有 timer 不因新块重置。
- 配置或原因变化导致生效值变化：
  - 变为 0：取消旧 timer，flush 当前 FIFO；
  - 变为 > 0：取消旧 timer；不立即 flush；FIFO 非空时按新值启动一次性 timer。
- idle 的特殊 flush、D 和实时输出不走本节，分别见 status-flow.md、3.3。

#### 3.2.1 `/output-interval`

- `/output-interval <sec>` 只修改配置值 `outputIntervalSec`；**不清除**临时零间隔。`sec` 范围为 0..86400（24H）。
- 设置后按上面的**生效 interval 统一行为**处理 FIFO；即使 `<sec>` 与当前配置相同，也按本次设置重新处理：生效 >0 时取消旧 timer，FIFO 非空时按该值重新计时；生效 0 时立即 flush。
- 临时零间隔结束后使用修改后的配置值；`/output-interval` 本身不改变临时零间隔的恢复条件。
- 命令本身走实时输出，不进入 FIFO；它是实时命令里会按生效 interval 处理 FIFO 的例外（见 3.3）。
- 实时命令不触发用户输入原因；审批/问答回答不触发用户输入原因，按 3.2.2.4 处理。
- `/output-interval` 的命令回复在 FIFO 处理之后入队；如果设置导致当前 FIFO 被立即 flush，回复会排在这些已 flush 正文之后。
- 设置作用于当前窗口，并持久化到 `~/.dsh-imi/window.json`，启动时恢复。

#### 3.2.2 临时零间隔

##### 3.2.2.1 原因集合与计数

- 有四类独立触发：**用户输入**、**`turn/start`**、**交互**、**压缩期间临时零间隔**。交互见 3.2.2.4，压缩期间临时零间隔见 3.2.2.5。
- 每类原因同一时刻只贡献 0/1，不按用户消息条数或 turn 数叠加。同一类原因重复触发只更新它的等待集合/目标（用户输入追加锚点并使旧目标失效；`turn/start` 替换本 turn 目标；交互更新 token；压缩置位），**不新增计数**。
- `effectiveOutputIntervalSec = 0` 当原因集合非空；最后一个原因清除后才恢复 `outputIntervalSec`。
- 用户输入原因和 `turn/start` 原因是**两个独立原因**，不再合并。这样用户输入失败时只结束用户输入原因，不会误伤仍在等待首条 A 的 `turn/start` 原因。
- 触发只做两件事：对应原因进入 active；用户输入原因保留仍在等待的锚点，`turn/start` 原因替换本 turn 的目标。FIFO 的取消 timer、立即 flush、footer 状态等，全部复用上面的**生效 interval 统一行为**。
- 原因清除后同样复用统一行为：原因集合仍非空则继续 0；为空则按恢复后的配置值维护 timer。

##### 3.2.2.2 用户输入原因

生效：

- `imi_core_input()` 判定一条消息为会作为插话或 followup 投递的普通消息时生效；`/<skill名>` 算普通输入；实时命令、审批/问卷回答不算。
- core 必须先建立这条消息的投递锚点（记录原始 `UserMessage` 的 id），再把同一条消息投递给 agent；具体投递接口见设计。

两个锚点：

- **claim**：主 agent 通过 `agent/inbox/claimed` 接管这条消息。
- **可见**：同一 id 写成 `user/message`，模型已经真正能看到这条消息。
- 目标 A 必须晚于可见锚点；只有 claim、没有可见的输入不能产生目标 A。
- “等待中的用户输入”包括：未 claim、已 claim 未可见、已可见但尚未产生目标 A。

目标 A：

- 在本次触发之后、所有等待中的用户输入都已可见或已被移除之后，产生的第一条**进入发送链**的非空 `assistant/message` A 块。
- 触发前已在 FIFO 的 A 不算目标，会随触发时的激活 flush（或下一次 flush）发送；仍在工具窗口里的 A 也不算目标，关闭后因生效 0 立即发送。两者都不结束本原因。
- 新的用户输入会使之前尚未发送的 A 不再作为本原因的目标；旧 A 即使后来发送，也不结束本原因。
- 目标 A 被某次 flush 包含（单独或与其他块聚合）即算发送；本原因在该 flush 入发送链之后清除。
- A 渲染后 trim 为空（无可见 reasoning/text/工具段）：清掉本次目标，同一 turn 内继续等下一 A；本原因不结束。若到 `turn/end` 仍没有目标 A，按 `turn/end` 规则处理；目标 A 在 `turn/end` 之后才变空时，本原因结束（除非仍有未 claim 输入）。

结束条件：

- 目标 A 所在 flush 进入发送链后；
- 输入在可见前失败、被撤回或投递失败：移除；如果已无等待中的用户输入和待发送目标，本原因立即结束，**不能残留到下一次 A**；
- 输入已 claim，但在本 turn 应当消费它的 A 之前仍未可见（被拒绝/重写），或到 `turn/end` 仍未可见（可能没有单独的移除通知）：按丢失移除并发 `[消息] 未送达。`；已可见但本 turn 已不可能再产生目标 A 的输入只移除锚点，不发未送达。提示规则见 [输入、插话与 `/esc`](input-turn-control.md)。
- `turn/end` 时，如果目标 A 已产生但尚未发送，或仍有**未 claim** 的输入（保留到后续 turn），本原因**不结束**；`turn/end` 后不再为已可见输入选新目标，只等已产生的目标 A 发送/变空。否则按上面的丢失规则移除并结算，移除后已无等待输入和目标 A 时本原因结束；
- `running → idle`、实际切换成功的 `/new`/`/resume` 或 reset 时强制结束（idle 见 status-flow.md）。

##### 3.2.2.3 `turn/start` 原因

生效：

- 每个 `turn/start` 生效，并替换本原因的目标。激活时按统一 0 行为 flush 当前 FIFO；这次激活 flush 不恢复临时零间隔（原因仍 active）。
- 本次 `turn/start` 后产生的第一条进入发送链的非空 A 是目标；目标 A 为空时，同一 turn 内等下一 A。上一个 turn 产生但尚未发送的 A 会在 `turn/start` 的激活 flush 中发出，不消耗本次 turn 的目标；它仍可清除自己作为目标 A 时对应的用户输入原因（如果该原因仍是同一个且尚未结束；若期间已有新用户输入使该目标失效，则不清除）。

结束条件：

- 目标 A 所在 flush 进入发送链后；
- `turn/end` 且已不可能再产生目标 A；
- `turn/end` 时目标 A 已产生但尚未发送：不结束，等它发送或 `running → idle`/reset；如果该目标 A 在 `turn/end` 之后才渲染为空，原因结束，不再等下一 A；
- `running → idle`、实际切换成功的 `/new`/`/resume` 或 reset 时强制结束。

`turn/start` 原因不依赖用户输入是否可见；它只关心本 turn 的首条进入发送链 A。用户输入原因和 `turn/start` 原因可以同时等待同一个 A：该 A 满足两者时，同时结束两者。

##### 3.2.2.4 审批/问答期间

- 审批或用户提问请求真正需要用户输入时，交互原因进入 active；FIFO 按上面的**生效 interval 统一行为**处理。交互提示本身仍走实时输出，不进入 FIFO、不带 footer；问卷提示使用 [审批与问卷](interactions.md) 的专用格式，问卷工具的 call/result 按 §2 的例外不显示普通工具卡。
- 自动允许、不需要用户输入的审批不进入交互零间隔。
- 该原因不设置目标 A，也不依赖 `assistant/message`。
- 交互结束（回答、取消、fail-closed）后：
  - 清除交互原因；
  - 按统一行为重新处理 FIFO：如果还有其它临时零间隔原因 active，继续保持 0；否则恢复配置值并维护 timer；
  - 回答本身不触发 3.2.2.2 的用户输入原因。
- 交互结束动作如果触发 flush（仍有其它临时零间隔原因，或配置值本来就是 0），且同时发送了目标 A，按目标 A 规则清除对应原因并再次重算生效值；后续输出使用最终值。
- 临时零间隔原因可以叠加：原因集合非空时 `effectiveOutputIntervalSec` 为 0；交互结束只清除交互原因，原因集合仍非空时继续保持 0。
- `running → idle` 时强制恢复会清除交互原因（见 status-flow.md）。

验收至少覆盖：

- 审批/问答开始时 flush FIFO 并进入 0；交互结束后清除交互原因，原因集合为空时恢复配置值。
- 交互期间用户消息/`turn/start` 目标 A 仍未发送时，交互结束不恢复，继续 0 到目标 A。
- 目标 A 在交互期间发送后，目标原因清除，但交互原因继续 0 到交互结束。
- `/output-interval` 在临时零间隔期间修改配置，不清除临时零间隔；结束后使用新配置值。
- 问卷：`ask_user_question` 的 call/result 不产生工具卡，不改变目标 A/异常 B；提示不受 `/show-tools`/`/show-tools-result` 影响；只接受序号、`/reply <自定义回答>` 和 `/esc`；无效输入回指导气泡、不重发题目；`/esc` 第一页取消、后续页返回上一页。

补充说明（不是新增需求）：A/B 仍在工具窗口时不在 FIFO；交互提示走实时输出，所以提示可能先于 A 出现。这是工具窗口 + 临时零间隔的自然结果。

##### 3.2.2.5 压缩期间

- 生效：`compaction/start` 时，压缩期间的临时零间隔进入 active；FIFO 按“生效 interval 统一行为”处理。
- 结束：当前有进行中的压缩时，`compaction/end` 即结束本原因并重算生效值；正常完成、idle 手动压缩取消和压缩失败都以 `compaction/end` 收尾。运行中中断由 `running → idle`/reset 强制结束。没有进行中压缩的迟到 `compaction/end` 忽略，不改变生效 interval，也不影响已在等待的 flush。
- 压缩摘要只产生 K_summary，不结束本原因；K_summary 在生效 0 下立即发送，interval 继续保持 0 到 `compaction/end`。
- 压缩期间临时零间隔不设置目标 A。
- 手动 `/compact` 可以在 idle 运行：没有 turn 目标，K_start/K_summary 仍按普通完整块 flush；footer 取当时 status（通常 `idle`）；idle 标记判定见 status-flow.md。
- idle 手动压缩可被 `/esc` 取消；取消和失败一样以 `compaction/end` 收尾。
- K_start/K_summary 可能先于仍在工具窗口里的 A/B 出现；`compaction/start` 不强制关闭窗口，这是工具窗口 + 生效 0 的自然结果。
- 压缩异常停止（缺失 `compaction/end`、被中断或进程退出）时，压缩期间的临时零间隔不得残留到后续 turn；具体恢复点（`turn/start`、`running → idle`、reset 等）见设计。idle 手动压缩没有 `running → idle`，仍需 `turn/start`/reset 兜底。

验收至少覆盖：

- `compaction/start` 后进入 0，`compaction/end` 后恢复。
- `/show-compact off` 或摘要为空时没有 K_summary，但 `compaction/end` 后仍恢复。
- 摘要未到、只有失败的 `compaction/end` 时也恢复。
- 与其它原因叠加时只清除压缩期间临时零间隔。
- 手动 `/compact` 在 idle：K 块按普通块 flush；idle 标记见 status-flow.md；`/esc` 取消后由 `compaction/end` 恢复；缺失 `compaction/end` 时由 `turn/start`/reset 兜底，不把 0 带进后续 turn。
- 没有进行中压缩时，迟到的 `compaction/end` 不改变生效 interval，也不影响已在等待的 flush。

##### 3.2.2.6 原因重叠与恢复

- 同一个 A 可以同时结束多个原因；只满足其中一个时，只结束该原因。
- 原因清除发生在目标 A 所在 flush 入发送链之后；清除一个原因后原因集合仍非空，继续保持 0。
- 目标 A 所在 flush 已清空 FIFO，因此清除原因后不启动 interval 定时器；恢复配置值不改变已经入队的气泡。
- N、K_start/K_summary、实时命令/错误、命令回复，以及非目标 A 的发送，都不清除临时零间隔原因；idle 标记本身不恢复原因，`running → idle` 的强制恢复见下一条。
- 配置值本来就是 0 时，临时零间隔没有额外效果；仍按目标规则清理原因。
- `/output-interval` 只改配置值，不清除任何原因、锚点或目标；设置后按当前生效 interval 处理 FIFO。
- `running → idle` 时强制清除所有原因、锚点和待发送目标，恢复 `effectiveOutputIntervalSec = outputIntervalSec`；pending 投递跟踪跨 idle 保留，claimed 未可见按丢失结算，见 status-flow.md。
- `/new` 成功、`/resume` 实际切换成功或主 agent 替换时清除所有原因、锚点和目标；`/resume` 目标=当前/校验失败不 reset；实际切换开始后加载失败不回退，旧会话状态按 reset 丢弃。旧会话未 flush 的完整块和状态丢弃，已进入发送链的气泡先发完，新会话不继承旧状态。切换前已排队、尚未可见的普通消息由 core 发一条 `[消息] 已丢弃。`（不要求列内容），不能静默清掉。

##### 3.2.2.7 验收至少覆盖

- 用户消息从输入开始保持 0；排队/插话/未 claim 期间不恢复；可见前产生的 A 不是目标，可见后首条可发送 A 才结束原因。
- 多条输入排队/部分丢失：目标 A 必须晚于所有可见锚点；一条可见、一条丢失时，丢失清理不结束原因。
- claim 后未可见（被拒绝/重写、到 `turn/end` 仍未出现）：按丢失移除并发 `[消息] 未送达。`；`turn/end` 时已可见但无目标 A：只移除锚点、不发未送达。两者都不阻塞目标 A、不残留到下一次 A。
- 目标 A 为空：同 turn 内继续等下一 A；`turn/end` 后目标才变空时原因结束（仍有未 claim 输入除外）。
- 用户输入与 `turn/start` 原因叠加：一个 A 可同时结束两者；用户输入失败时 `turn/start` 原因继续等首条 A，原因集合为空才恢复。
- `turn/start` 激活 flush 发出上一 turn 未发送的 A：不消耗本 turn 的目标；本 turn 仍等自己的首条 A。
- `/output-interval` 只改配置、不清除原因/锚点/目标；0 模式不强制关闭窗口中的 A/B。
- idle 强制恢复、idle 标记与未结算用户消息/可见 N/自动唤醒标记的验收见 [状态显示与转变时序](status-flow.md) §7。

### 3.3 旁路：命令、错误、状态提示、发送失败、自动唤醒标记

- 实时输出没有 footer，不构成 idle 标记；自动唤醒标记与 `[插话]` 成功是例外：它们同样走旁路、无 footer，但都是 running 状态气泡。自动唤醒标记在每个非用户 `idle→running` 时即时产生，不等待可见 footer/N；用户唤醒不发用户起始气泡；`[插话]` 成功只表示非锚点消息已被 claim，不是起始气泡，也不取消自动标记。状态显示与顺序见 status-flow.md。本节“实时旁路”指不经过 FIFO，不代表自动唤醒标记可以延后。
- `/status`、审批/问卷提示、问卷指导气泡、错误、`[插话]` 成功/未送入、`/esc` 确认等状态提示、`[消息]` 已丢弃/未送达/可能未送达、`[发送失败]`、自动唤醒标记都直接进发送链，不进入 FIFO、**不 flush 待聚合 FIFO**、不带 footer、不参与聚合或 idle 标记；可能插到待聚合正文前面。自动唤醒标记只表示非用户唤醒已经发生，不显示具体工具/source/job id；`[插话]` 成功是 running 状态气泡，但不额外开 run 格。
- 实时命令、自动唤醒标记与 `[插话]` 成功不触发、不恢复临时零间隔，也不消耗目标 A；例外见 3.2.1（`/output-interval`）和 3.2.2.4（审批/问答）。
- 固定回执（`/set-window-here` 的 `[窗口] 已固定在此处。`）由 backend 自发，不经本节发送链；见 [消息与输入](messages-and-output.md) §1。
- 错误固定 `[错误] 当前回合失败。`，不解析内容；同一个 turn 只发一条：`agent/error` 与 `turn/end` error 先到先发，后到忽略；旧 turn 的迟到错误可忽略。`agent/error` 立即发送、不缓存；`turn/end` 只有 `error` 会补发，且只作为没有观察到 `agent/error` 时的兜底；`aborted`、`max-tokens`、`blocked` 不额外发 `[错误]` 气泡。
- `turn/end` 为 `blocked` 且仍有 pending 投递时，发一条 `[消息] 可能未送达。`；实时旁路、无 footer，不清理 pending。停泊后 idle 的状态推断见 [状态显示与转变时序](status-flow.md) §3.3 例外。
- 发送失败：核心记日志并发 `[发送失败] 消息未送达。`；不带 footer；可能排在之后已发出的输出后面；自身失败只记日志，不递归/重试/重放。审批/问卷提示在交互仍 active 时发送失败按 fail-closed 结束。
- 状态提示的具体触发与文案见 [输入、插话与 `/esc`](input-turn-control.md)、[审批与问卷](interactions.md)、[命令与配置](commands-and-config.md)、[状态与底栏](status-footer.md)；它们不改变临时零间隔原因，也不消耗目标 A。

验收至少覆盖：

- 同一个 turn 先到 `agent/error`、后到 `turn/end` error（或反过来，或多个 `agent/error`）：只发一条固定错误气泡。
- `agent/error` 没有对应 `turn/end`：已经立即发送，不需要额外兜底。
- 自动唤醒标记只在非用户 `idle→running` 时发一条；即时、无 footer、不进 FIFO、不被 `/show-*`/可见 footer/N/`[插话]` 成功取消；不改变临时零间隔/目标 A。用户唤醒不发起始气泡，状态由未结算消息计数证明（详见 status-flow.md §3.4/§7）。

## 4. 异步消息 N

N 是核心 turn 文法之外的异步通知，但在输出流水线里是**普通完整块**。N 的来源白名单只是内容/展示策略，不是 DSH 所有唤醒来源的清单；非用户唤醒的自动标记见 status-flow.md §3.4。

### 4.1 来源

- 展示 `user/message` 中这些 source：
  - `tool-jobs`：后台任务完成通知
  - `subagent-settled`：子 agent 完成；受 `/show-subagent-result` 控制
  - `agent-message`：子 agent 发来的消息
  - `team-message`、`webhook`、`schedule`：团队/外部/定时通知
- 不展示：
  - `user`：用户输入已由 backend 展示
  - `user-approval`：审批策略提示
  - `compact-checkpoint`：压缩摘要的模型可见副本；已由 K_summary 从 `compaction/summary` 渲染，忽略避免重复
  - `agent-instructions`、`runtime-context`、`time-context`、`skill-catalog` 等内部上下文
- **不展示 `job/settled`**：它是 log-only 终态记录；后台任务完成应展示 `tool-jobs` 通知。前台工具的完成已由 `tool/result` 展示。
- 展示源以 `user/message` 为准，不重复发送 `agent/inbox/spliced.inserted` 中的同一条消息；N 只从 `user/message` 渲染。
- 白名单之外仍可能有唤醒（goal 自动轮次、命令内部唤醒、第三方 source）；这些不补 N，无 core pending 时由自动唤醒标记表示唤醒；有 pending 时按 status-flow §3.4 合并用户优先，可能漏打标记。

### 4.2 输出与顺序

- N 有可见文本时按普通完整块进入 FIFO；生效 0 立即发送，>0 参与聚合，footer 随 flush 生成。N 生成时处于 running step，但在 idle 聚合气泡里时 footer 是 `idle`。
- N 排在更早产生的完整块之后、后续块之前；N 与实时命令、`[插话]` 成功没有稳定先后。
- 运行中的 N 不保证实时性，可能等到下一次 flush；唤醒型 N 由 `turn/start` 的临时零间隔立即发送，带 `running` footer，是 idle→running 的证据（见 status-flow.md §3.2）。
- N 不改变临时零间隔原因，也不消耗目标 A；`/new`/`/resume` 实际切换时未 flush 的 N 随 FIFO 丢弃，已进发送链的不能撤回；N 可以出现在 D 之后（新 run）。
- N 与 idle 标记的相对顺序、N 在 idle 聚合气泡内的位置见 status-flow.md §6。
- N 只从 `user/message` 渲染，不从 splice 的 `inserted` 重复发送。
- 无并发稳态下，可见 N 的 running footer 是 running 证据；N 被 `/show-*` 隐藏、render 为空或不在白名单时，不生成可见 running footer，也不影响自动唤醒标记。自动唤醒标记不改变 N 的展示，也不撤回之后才到的 N；N 与自动唤醒标记、`[插话]` 成功可以并存。

### 4.3 格式

- 格式、标签（`[任务]` / `[子 agent]` / `[agent]` / `[team]` / `[webhook]` / `[schedule]`）、
  20 行截断和 `/show-subagent-result` 规则见 [工具与渲染](tools-and-rendering.md) 的异步通知部分。
- 子 agent / agent 的 closing message 可能很长；按工具与渲染的 20 行规则截断，不做二次摘要。
- 不扩展来源；按当前需求不做 `tool-jobs` / `subagent-settled` 去重。

## 5. 范围与链接

- 工具文本格式、异步通知标签/20 行截断、`/show-subagent-result` 见 [工具与渲染](tools-and-rendering.md)。
- 底栏格式、tps/ttft/ctx 见 [状态与底栏](status-footer.md)；压缩开始/摘要块的文本见 [工具与渲染](tools-and-rendering.md)；`/show-compact` 见 [命令与配置](commands-and-config.md)。
- `/output-interval`、`/show-*` 命令参数与默认值见 [命令与配置](commands-and-config.md)。
- 状态显示、idle 标记、未结算用户消息/异步 N/自动唤醒标记/`[插话]` 成功作为 idle→running 证据见 [状态显示与转变时序](status-flow.md) §3/§3.4。
- 插话成功/未送达、`/esc` 确认见 [输入、插话与 `/esc`](input-turn-control.md)。
- 审批/问卷的提示、答案、`/esc` 见 [审批与问卷](interactions.md)。
- 发送并发、backend FIFO、失败语义见 [backend 合同](../design/backend-contract.md)。
- OutputFifo、定时器、目标 A、临时零间隔、异步 source 的具体实现见 [输出状态机、FIFO 与发送链](../design/output-flow.md)。
