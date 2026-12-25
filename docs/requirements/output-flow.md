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
完整块：A / B / C / E / N / 回合结束提示（见 3.3）
        │ 入 FIFO 时不带 footer；B 入 FIFO 后仍可并入 result，A 已截止 call 吸收（见 2）
        ▼
   OutputFifo
        │ flush：生效 0 立即 / 生效 >0 定时 / idle 特殊（见 status-flow.md）
        │ flush 定稿：result 的回填资格截止于此；块的渲染文本此时生成
        ▼
   一个气泡 = 按 FIFO 顺序合并的块 + 一个 footer
        │
        ▼
   发送链（单消费者；调用顺序 = 气泡顺序）
        │
        ▼
   imi_backend_send() → backend 输出点/分段/重试

旁路（直接进发送链）：命令及其错误回复、审批/问卷提示、问卷指导气泡、状态提示、发送失败、
                       自动唤醒标记、广义成功气泡、非预期工具事件提示、压缩块 K、
                       输入框编辑气泡（u 行回退：引导行 + 原消息原文，见命令与配置）
        └──────────────────────────────→ 直接进发送链（无 footer）

D（idle 标记之一）、自动唤醒标记与成功气泡（running 状态气泡，不是 idle 标记）：见 status-flow.md
```

- A/B/C/E/N 和回合结束提示（见 3.3）都是完整块；进入 FIFO 时**不带 footer**。A/B 进入 FIFO 后并未定稿：B 到本次 flush 前仍可并入对应 `tool/result`，A 已有工具段的 `tool/result` 同样回填（见 2.1/2.2），新 `tool/call` 不并入已进入 FIFO 的 A；块的渲染文本在 flush 时生成，C/E/N/回合结束提示创建即定稿。
- 一次 flush 只生成一个 footer：A/B/C/E/N 的指标 footer 在 flush 时确定。
- D、自动唤醒标记与成功气泡都是状态气泡，不带 footer，不进入 FIFO；D 表示 idle，自动唤醒标记表示非用户 `idle→running` 已经开始，成功气泡表示非锚点消息已被 claim（running）。详见 [状态显示与转变时序](status-flow.md) §1/§3.4。
- flush 只有三种类型：生效 0 的立即 flush；生效 >0 的 interval timer；idle 的特殊 flush。其他事件不定义新的 flush 类型：它们只改变原因/FIFO，或作为实时输出绕过 FIFO。任何 flush 都把 FIFO 中全部块（含未定稿、仍可回填 result 的 A/B）定稿发送；只有 interval timer 到点不触动仍在工具窗口里、尚未进入 FIFO 的 A/B，其余 flush 都先把它们收入 FIFO（见下面的保序规则）。idle 特殊 flush 的细节见 status-flow.md。
- `outputIntervalSec` 是 `/output-interval` 设置的配置值，范围 0..86400（24H）；`effectiveOutputIntervalSec` 是实际生效值：临时零间隔期间为 0，否则等于配置值。
- 生效 interval = 0：每个完整块进入 FIFO 后立即 flush，正常等价于单元素 FIFO；边界一次收入多个块时合并为一次 flush（一个气泡、一个 footer），见 3.1、3.2.2.3 与 status-flow.md。
- 生效 interval > 0：FIFO 非空时启动一次性定时器，到点把当前 FIFO 合并成一个气泡发送。
- 合并按 FIFO 顺序，块之间按 [工具与渲染](tools-and-rendering.md) §2 的分隔规则拼接（plain 用 `separator`，markdown 用 `---`）；render 为空的块不进入发送链——A/B 的空判定在 flush 时（见 2.1/2.2），C/E/N/回合结束提示在创建时（空块不入 FIFO，也不触发对开放 A/B 的保序收入）；一次 flush 的全部块都为空时不发送气泡、不生成 footer。
- 本文的“气泡”是一次发送的逻辑消息（一次 `imi_backend_send()`），不是聊天窗口里的一条消息：backend 按平台限长或按媒体拆成几条时，这几条合起来仍是一个气泡，footer 在末尾。气泡由文字 / 图片 / 文件部件按序组成（见 [媒体](media.md)）；图片位置跟随它所在的正文，聚合与分段规则不变。
- 一次 flush 只入队一条逻辑消息（对应一次 `imi_backend_send()` 调用）；发送失败后的通用失败气泡是发送链的独立补偿，不计入该 flush。footer 在 flush 时生成。
- 目标 A/原因清除以 flush 入发送链为准，不等待 backend 送达结果。`send` 失败只记日志并补一条通用 `[发送失败] 消息未送达。`，不重试/不重放；除审批/问卷提示需要 await 结果、且交互仍 active 时按 fail-closed 处理外（见 3.2.2.4），其它输出不关心 `send` 的返回值。idle 标记、发送失败补偿气泡本身不保证可见。
- 实时命令及其错误回复、审批/问答提示不进入 FIFO，直接进发送链，**不带 footer**。
- 状态提示、成功气泡、`[INFO] 消息已丢弃。`、`[WARNING] 消息可能未送达。`、`[发送失败]`、自动唤醒标记、非预期工具事件提示（见 2.3）、压缩块 K（见 2.6）也不进入 FIFO，直接进发送链，不带 footer（见 3.3）；成功气泡虽是 running 状态气泡，但仍走旁路、不参与聚合。
- A/B/C/E/N 的 footer 状态在 flush 时确定；块的渲染文本在 flush 时生成，定稿后不再修改。
- 聚合气泡的 footer 在 flush 时生成一次；tps/ttft/ctx 取值见 [状态与底栏](status-footer.md) §7，footer 状态取值见 [状态与底栏](status-footer.md) §3。
- 完整块的产生顺序（A/B 的创建、C/E/N/回合结束提示的入队）就是 FIFO 顺序、flush 顺序和发送链顺序；A/B 后续的 result 回填只改变块内容、不改变位置；临时零间隔只改变 flush 时机，不改变这个顺序。D、自动唤醒标记、成功气泡、N 与 idle 标记的跨源顺序见 status-flow.md。
- **保序规则**：其它块要进入 FIFO、或发生一次 flush（interval timer 到点除外）之前，先让工具窗口里开放的 A/B 进入 FIFO——A/B 因保序提前进入 FIFO 后 result 回填资格不变（其所属 step/turn 未终结时，见 2.1/2.2；新 `tool/call` 不并入已进入 FIFO 的 A）。这样 FIFO 顺序就是块的创建顺序；A/B 在 FIFO 中的位置入队时固定，之后的回填只改变块内容、不改变位置。A/B 各自独立处理自己的工具事件，互不连带。
- **乱序结果的兜底**：B 因结果并入而进入 FIFO 时，比它更早创建、仍在工具窗口里的 B 先进入 FIFO。正常流程下结果按模型调用顺序到达、后建的 B 窗口更晚到期，更早的 B 总是先入 FIFO，本条为空操作；仅作乱序兜底。
- **吸收截止**：`tool/call` 只在 A 仍处于工具窗口时并入 A（A 进入 FIFO——无论因窗口到期还是保序收入——即截止）；`tool/result` 的回填资格到「所属块随某次 flush 定稿」或「所属 step/turn 终结」先到者为止。`step/end` 时仍无结果的 B 定稿为警告行（见 2.2），step/turn 边界后到达的工具事件不并入既有块（按 2.3 的非预期处理）。输出的块顺序与事件到达顺序一致：晚于某块 M 入 FIFO 的 `tool/call` 不并入 FIFO 居留的 A（该 call 的块排在 M 之后）。

## 2. 完整块

公共规则：A/B 有工具窗口（`toolSettleDelayMs`），只有 A 能成为目标 A；C/E/N 和回合结束提示（见 3.3）都是普通完整块——创建即入 FIFO 并就此定稿，无窗口、不吸收工具、不参与目标 A、不恢复临时零间隔。A/B 进入 FIFO 后未定稿：`tool/result` 的回填资格持续到随 flush 定稿或所属 step/turn 终结（先到者，见 2.1/2.2），新 `tool/call` 只在 A 处于工具窗口时并入（A 进入 FIFO 即截止）；块的渲染文本在 flush 时生成，定稿后不再修改。问卷工具（DSH `ask_user_question`）例外：它的 `tool/call`/`tool/result` 不渲染为工具卡、不创建 A 的工具段/B/C、不参与目标 A 和异常 B 判定；问卷提示按 [审批与问卷](interactions.md) 的专用格式实时输出，不受 `/show-tools`/`/show-tools-result` 影响。所有完整块入 FIFO 时不带 footer，footer 在 flush 时生成；`/show-*` 只影响 render，不改变块创建、窗口、目标归属或非空块的 FIFO 顺序；A/B 的 render 为空在 flush 时丢弃、不进入发送链；C/E/N/回合结束提示 render 为空在创建时丢弃、不入 FIFO（不触发保序收入）。动词约定：`tool/call` 进入 A 的工具段称**并入**（仅 A 处于工具窗口时）；`tool/result` 进入 B 称**并入**；`tool/result` 进入 A 的工具段称**回填**。

### 2.1 A：assistant 正文块

- 取 `assistant/message` 的 reasoning/text。
- 同一 message 的多个 reasoning block 合并为一个思考段，并带一个思考时长；多个 text block 按顺序用 `\n` 连接为正文。
  思考时长按 [工具与渲染](tools-and-rendering.md) §7 的 dsh-imi 口径计算（dsh-tui 活跃区间、用 `data.stream` 重建），无法计算时省略。
- 展示顺序：思考段在前，正文在后，被吸收的工具段按 **call 顺序**追加在正文后。
- 被吸收的工具段按 `callId` 配对成 `call + result` 单元：同一 call 的调用信息和结果一起渲染；结果未到时只显示调用信息（标注 callId）；A 随 flush 定稿发送后到达的结果按 C 发送。
- A 的展示内容由 `assistant/message` 的 reasoning/text 和 `tool/call` 工具段组成；工具调用信息以 `tool/call` 为准（callId/name/arguments），A 的工具段只由同一 turn/step、A 处于工具窗口时到达的非问卷 `tool/call` 创建。
- A 创建时启动工具窗口（`toolSettleDelayMs`，默认值见 [命令与配置](commands-and-config.md) §5）；即使没有 tool-call 也启动。窗口由一次性 timer 驱动；事件循环延迟造成的少量偏差可接受。
- 同一 turn/step 的非问卷 `tool/call`，在 A 仍处于工具窗口时到达的追加到 A 的工具段；A 进入 FIFO 后到达的不并入，按 2.2 创建独立 B。
- A 已有工具段的 `tool/result`，在 A 随本次 flush 定稿前到达的回填到对应段——A 还在工具窗口里、还是已进入 FIFO 均可。
- 没有 `tool/call` 的恢复合成结果属于非预期工具事件（见 2.3）。
- A 的入 FIFO 时机：工具窗口超时、下一个 `step/start`、下一个 `turn/start`、`running → idle`（idle 后的 flush/D 处理见 status-flow.md）。这些时机只决定 A 在 FIFO 中的位置与 flush 资格；A 进入 FIFO 后已有工具段的 `tool/result` 仍可回填，截止为随 flush 定稿或所属 step/turn 终结（先到者），新 `tool/call` 已按上条截止。
- 此外按保序规则（见第 1 节）：其它块要进入 FIFO、或发生一次 flush（interval timer 到点除外）时，开放的 A 先进入 FIFO，工具窗口提前结束。`turn/end` 本身不使 A 入 FIFO；不是 `completed` 时因为要输出回合结束提示（见 3.3）而先入 FIFO。
- `toolSettleDelayMs = 0`：A 不等待，立即进入 FIFO（call 吸收即刻截止），随后的非问卷 `tool/call` 创建独立 B；B 同样立即进入 FIFO。对应 `tool/result` 在所属块随 flush 定稿前到达的回填（生效 >0 时）。生效 0 时入 FIFO 随即 flush 定稿：A、B 依次立即定稿，该 call 的 `tool/result` 到达时 B 已定稿，按 C 发送。
- A 渲染后 trim 为空（应用 `/show-*` 过滤后没有可见 reasoning/text/工具段）时不发送；渲染与空判定发生在 flush 时（目标 A 的空目标处理见 3.2.2.2），是否发生过吸收不影响。
- A 内可以包含工具段，但整条 A 只有一个 footer（在 flush 时生成）。
- 工具段可见性先 `/show-tools` 后 `/show-tools-result`：call 不可见时整个 `call + result` 段不渲染；call 可见但 result 被过滤时只渲染调用头。

### 2.2 B：独立工具调用块

- 未被 A 吸收的非问卷 `tool/call` 各自成为 B；多个 B 可以同时开放，每个 B 独立。
- B 的调用头也先过 `/show-tools`；call 不可见时 B render 为空，按空块丢弃。
- B 的结果段可见性同 A 的工具段：先 `/show-tools` 后 `/show-tools-result`；call 可见但 result 被过滤时只渲染调用头。
- B 创建时启动自己的工具窗口（`toolSettleDelayMs`，时间源同 A）；对应结果在 B 随本次 flush 定稿前返回则并入 B，B 的工具窗口提前结束，随即进入 FIFO（不再等窗口到期）。
- B 进入 FIFO（结果并入、窗口到期或保序规则提前收入）后继续等待结果；flush 定稿时仍无结果的，B 只带调用信息发送，调用头标注 callId；其后到达的结果按 C 发送，结果头标注同一个 callId。
- 多个 B 按 `tool/call` 发生顺序输出；每个 call 独立成块。
- 每个 `tool/result` 必须按 `callId` 绑定到对应的可接收块（未定稿的 A/B）；不能只按“当前 B”猜测归属。
- `step/end`、`turn/end`、`step/start`、`turn/start`、`running → idle`、`idle → running` 时仍有可并入 result（回填资格未截止）的 B 属于异常，怎么处理由实现定义；回填资格已截止、尚未随 flush 发送的 B 不在此列。
- 当前实现：`step/end` 时该 step 仍无结果的 B 定稿为警告内容——只有一行 `[WARNING：非预期未结束工具调用] <工具名>(callId: <callId>)`，不受 `/show-*` 影响，随其后的 flush 发送；没有观察到 `step/end` 而留到其它边界的，照常随 flush 定稿。

### 2.3 C：独立工具结果

- 除问卷工具结果外，C 是所属 step/turn 结束之前到达、且“`callId` 有对应的 `tool/call`，但没有可接收（result 回填资格尚在）的 A/B”的 `tool/result`；包括对应 A/B 已随之前的 flush 定稿发送。
- 结果文本 trim 后为空时，非错误结果按 [工具与渲染](tools-and-rendering.md) 的空结果规则渲染（通用 C 为 `(no output)`；各专用工具见 [工具与渲染](tools-and-rendering.md) §3 的索引）；错误结果按同一文档的错误规则。
- C 也先看 call 可见性：调用被 `/show-tools` 过滤时结果不渲染；调用可见但结果被 `/show-tools-result` 过滤时也不渲染。
- **非预期工具事件**：正常情况下不会出现下面两种 `tool/call` / `tool/result`：
  1. 所属 step 或 turn 已经结束才到达的（`step/end`、`turn/end` 之后；run 已经 idle 也算）；
  2. `callId` 没有对应 `tool/call` 的 `tool/result`，包括 result 没有 `callId`、同一条结果重复到达，以及恢复路径为没有 `tool/call` 的调用补的合成结果。

  一旦出现，不属于 UB；怎么处理由实现定义（静默、打告警、当成正常 C 块输出都可以）。它们不进入 A/B/C，不会触发 A 提前进入 FIFO，也不会并入仍可回填 result 的 B。
- **当前实现**：每条实时输出一个提示，不进入 FIFO、不带 footer、不 flush 待聚合 FIFO、不受 `/show-*` 影响：

  ```text
  [WARNING：非预期工具调用] bash(<参数>)
  [WARNING：非预期工具结果] <工具名>
  <结果文本>
  ```

  调用头复用普通调用头并标注 callId；结果的工具名取调用记录并标注 callId，查不到调用记录时显示 `callId <id>`。格式见 [工具与渲染](tools-and-rendering.md) §7。

  宿主在压缩时追加的模型侧替换副本（`surfaceOp: replace` 的 `tool/result`，正文是原结果的修剪版）不是新的工具结果，不属于非预期工具事件：不提示，也不改变已经发出的输出。

### 2.4 E：assistant/attempt

- E 对应 `assistant/attempt` 事件。E 怎么输出（取哪些内容、空内容时跳过还是输出固定提示、是否带标记行）由实现定义，不是需求。
- 当前实现：首行固定 `[WARNING: 非完整块] assistant/attempt`，其后复用 A 的思考/正文渲染；没有思考/正文时只输出首行。格式见 [工具与渲染](tools-and-rendering.md) §8。
- E 是普通完整块，没有特殊 idle 规则：作为普通块参与 idle 聚合，不改变临时零间隔原因，也不消耗目标 A。
- E 不得破坏 [状态显示与转变时序](status-flow.md)：它不是 idle 标记、自动唤醒标记或成功气泡，并且不会排在所属 run 的 idle 标记之后。

### 2.5 N：异步通知块

- N 是 `user/message` 中白名单异步 source 对应的完整块；白名单只决定 N 的内容/展示，不是状态证据的完备性保证。详情见第 4 节；非用户唤醒另有自动唤醒标记，不依赖可见 N。

### 2.6 K：压缩开始、结束与中止（实时输出）

- 开始：`compaction/start` → 实时输出 `K_start`：`[压缩] 已开始压缩，当前ctx xxk/xxk (xx%)`
- 结束，二选一（气泡在 `compaction/end` 输出：这时的 ctx 才反映压缩后的占用，`compaction/summary` 时刻还没变）：
  - 之前有 `compaction/summary`（正常路径）→ 实时输出 `K_end`：`[压缩] 压缩已结束，当前ctx xxk/xxk (xx%)，摘要：` + 摘要；`/show-compact-summary` 控制行数
  - 没有 summary（失败或取消）→ 实时输出 `K_abort`：`[压缩] 压缩已中止。`
- 三者都是实时旁路输出，不带 footer
- 当前dsh实现（见research证据），常规场景下一定保证：
    1. 存在配对的`compaction/end`（包括压缩失败、/esc中断）
    2. 压缩期间不会出现：step/start、step/end、turn/start、turn/end、running -> idle、idle -> running
  如果出现不符，属于异常场景，处理方式由实现定义

## 3. OutputFifo 与 flush

### 3.1 普通 interval flush

- `effectiveOutputIntervalSec > 0` 时，FIFO 第一次非空启动一次性定时器。
- 到点 flush 当前 FIFO；如果之后又有新块，重新启动定时器。
- 普通 interval flush 的 footer 取 flush 时当前 status；正常运行时为 `running`（idle 的特殊 flush 见 status-flow.md）。
- `effectiveOutputIntervalSec = 0` 时没有 interval 定时器，每个完整块进入 FIFO 后立即 flush；边界事件一次收入多个块时合并为一次 flush（`step/start` 见本节，`turn/start` 见 3.2.2.3，idle 见 status-flow.md）。
- `step/start` 边界：生效 interval >0 时只让 A/B 进入 FIFO（吸收已在所属 step 终结时截止，下一 step 的工具事件不并入；未随 flush 发送前仍留在 FIFO），允许一个 turn 内跨 step 聚合；生效 interval =0（配置为 0 或临时零间隔）时边界块立即 flush。

### 3.2 `/output-interval`、用户消息与临时零间隔

#### 生效 interval 的统一行为

`effectiveOutputIntervalSec` 由配置值 `outputIntervalSec` 和临时零间隔原因共同决定。以下规则对“配置为 0”“临时零间隔为 0”“交互零间隔为 0”同样适用：

- 生效值 = 0：
  - 取消 interval timer；
  - 当前 FIFO 立即 flush（FIFO 中未定稿的 A/B 随本次 flush 定稿），footer 取当时 status；空 FIFO 是 no-op；
  - 之后每个完整块进入 FIFO 后立即 flush，不启动 interval timer；
  - 生效值变为 0 的那一刻，仍在工具窗口里的 A/B 先进入 FIFO 再 flush（吸收随本次 flush 截止）；之后新建的 A/B 照常在自己的窗口里等待，窗口到期进入 FIFO 并立即 flush。
- 生效值 > 0：
  - 完整块正常进入 FIFO，不立即 flush；
  - FIFO 非空时确保存在一次性 interval timer；已有 timer 不因新块重置；
  - interval timer 到点发送 FIFO 里已有的块（含未定稿、仍可回填 result 的 A/B，随本次 flush 定稿），不触动仍在工具窗口里、尚未进入 FIFO 的 A/B。
- 配置或原因变化导致生效值变化：
  - 变为 0：取消旧 timer，让开放的 A/B 进入 FIFO 并 flush 当前 FIFO；
  - 变为 > 0：取消旧 timer；不立即 flush；FIFO 非空时按新值启动一次性 timer（FIFO 中的 B 自此可继续并入对应 result、A 的段可继续回填，直到下一次 flush；新 `tool/call` 不并入已进入 FIFO 的 A）。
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

##### 3.2.2.1 四类原因

- 临时零间隔即：临时把生效 interval 配置为 0。
- 临时零间隔只有开、关两种状态：开时生效 interval 为 0，关时为 `/output-interval` 的设置值。
- 让临时零间隔生效的有四类互相独立的原因：**用户输入**、**`turn/start`**、**交互**、**压缩期间**。四类原因是“或”的关系，只要有一个生效即开。各原因生效的范围（起始时机和结束时机）见下文。
- 生效 interval 值的配置，按上面的**生效 interval 统一行为**处理。只有开、关状态变化时才会改变生效值：已触发一个原因时，再叠加第二个原因，不会导致开关状态变化。

##### 3.2.2.2 用户输入原因

生效：

- `input()` 判定一条消息为会作为插话或 followup 投递的普通消息时生效；实时命令、审批/问卷回答不算。
- idle 手动压缩期间到达、要等压缩结束才投递的普通消息同样算：原因在 core 收到输入时生效，不等压缩结束，也不由 `turn/start` 原因覆盖，之后按下面的结束条件清除（正常路径上是它在后续 run 里的目标 A）。压缩期间压缩原因已经让生效 interval 为 0，这一原因不带来额外变化。
- core 必须先建立这条消息的投递锚点（记录原始 `UserMessage` 的 id），再把同一条消息投递给 agent；具体投递接口见设计。
- **例外：`/pending [add]` 产生的排队消息不触发本原因**——它不进入当前回合，当前回合的输出仍按配置间隔聚合（不 flush FIFO、不重置聚合定时器、不作废旧目标 A）。它被 claim 时新回合已 `turn/start`，由 3.2.2.3 的原因让新回合首条非空 A 立即发送。该消息仍建立投递锚点、进入台账，按本节的 claim/可见/丢失规则结算，并计入下面的“等待中的用户输入”——因此此后若有普通插话开启用户输入原因，该原因要等本条可见后的首条 A 才结束（期间生效 0）；`/pending remove` 撤回它时按下面的结束条件移除。

两个锚点：

- **claim**：主 agent 通过 `agent/inbox/claimed` 接管这条消息。
- **可见**：同一 id 写成 `user/message`，模型已经真正能看到这条消息。
- 目标 A 必须晚于可见锚点；只有 claim、没有可见的输入不能产生目标 A。
- “等待中的用户输入”包括：未 claim、已 claim 未可见、已可见但尚未产生目标 A（`/pending` 排队的消息同样计入）。

目标 A：

- 在本次触发之后、所有等待中的用户输入都已可见或已被移除之后，产生的第一条非空 `assistant/message` A 块。是否为目标在 A **创建时**判定，之后等待输入的状态变化不改变它（新输入使未发送的目标失效，见下）；渲染在 flush 时完成，trim 为空的 A 不会进入发送链，不算目标。
- 触发前已产生的 A（无论仍在工具窗口里还是已进入 FIFO）不算目标；它们随触发时的激活 flush（或下一次 flush）定稿发送，都不结束本原因。
- 新的用户输入会使之前尚未发送的 A 不再作为本原因的目标；旧 A 即使后来发送，也不结束本原因。
- 目标 A 被某次 flush 包含（单独或与其他块聚合）即算发送；本原因在该 flush 入发送链之后清除。
- A 随 flush 渲染后 trim 为空（无可见 reasoning/text/工具段）：清掉本次目标，同一 turn 内继续等下一 A；本原因不结束。若到 `turn/end` 仍没有目标 A，按 `turn/end` 规则处理；目标 A 在 `turn/end` 之后才随 flush 渲染为空时，本原因结束（除非仍有未 claim 输入）。

结束条件：

- 目标 A 所在 flush 进入发送链后；
- 输入在可见前失败、被撤回或投递失败：移除；如果已无等待中的用户输入和待发送目标，本原因立即结束，**不能残留到下一次 A**；
- 输入已 claim，但在本 turn 应当消费它的 A 之前仍未可见（被拒绝/重写），或到 `turn/end` 仍未可见（可能没有单独的移除通知）：按丢失移除并发 `[WARNING] 消息可能未送达。`；已可见但本 turn 已不可能再产生目标 A 的输入只移除锚点，不发提示。提示规则见 [输入、插话与 `/esc`](input-turn-control.md)。
- `running → idle` 时仍未 claim 的输入：由 core 撤回，按丢弃移除并发 `[INFO] 消息已丢弃。`（唤醒锚点为 `[WARNING]`），见 [状态显示与转变时序](status-flow.md) §3.3。
- `turn/end` 时，如果目标 A 已产生但尚未发送，或仍有**未 claim** 的输入（保留到后续 turn），本原因**不结束**；`turn/end` 后不再为已可见输入选新目标，只等已产生的目标 A 发送/变空；未 claim 的输入（如 `/pending` 排队消息）在后续 turn 可见后，再按目标 A 规则选目标。否则按上面的丢失规则移除并结算，移除后已无等待输入和目标 A 时本原因结束；
- `running → idle`、实际切换成功的 `/new`/`/resume` 或 reset 时强制结束（idle 见 status-flow.md）。

##### 3.2.2.3 `turn/start` 原因

生效：

- 每个 `turn/start` 生效，并替换本原因的目标。激活时按统一 0 行为 flush 当前 FIFO；这次激活 flush 不恢复临时零间隔（原因仍 active）。
- 本次 `turn/start` 后产生的第一条非空 A 是目标；目标 A 为空时，同一 turn 内等下一 A。上一个 turn 产生但尚未发送的 A 会在 `turn/start` 的激活 flush 中发出，不消耗本次 turn 的目标；它仍可清除自己作为目标 A 时对应的用户输入原因（如果该原因仍是同一个且尚未结束；若期间已有新用户输入使该目标失效，则不清除）。
- 排队到下一 turn 的 followup（`/pending`、压缩/维护 latch）只在 turn 的第一个 preStep 被 claim，所以它被 claim 时新回合已 `turn/start`：新回合首条非空 A 由本原因立即发送，不需要为这类 next-turn followup 新增原因。

结束条件：

- 目标 A 所在 flush 进入发送链后；
- `turn/end` 且已不可能再产生目标 A；
- `turn/end` 时目标 A 已产生但尚未发送：不结束，等它发送或 `running → idle`/reset；如果该目标 A 在 `turn/end` 之后才随 flush 渲染为空，原因结束，不再等下一 A；
- `running → idle`、实际切换成功的 `/new`/`/resume` 或 reset 时强制结束。

`turn/start` 原因不依赖用户输入是否可见；它只关心本 turn 的首条非空 A。用户输入原因和 `turn/start` 原因可以同时等待同一个 A：该 A 满足两者时，同时结束两者。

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

补充说明（不是新增需求）：交互开始会让生效 interval 变为 0，先让开放的 A/B 进入 FIFO 并 flush，然后才发交互提示，所以提示排在此前的正文和工具卡之后。

##### 3.2.2.5 压缩期间

- 压缩期间从 `compaction/start` 到 2.6 定义的结束（`compaction/summary` 或 `compaction/end` 先到者）；期间临时零间隔原因生效，结束即清除。
- 当前dsh实现（见research证据），常规场景下一定保证：
    1. 存在配对的`compaction/end`（包括压缩失败、/esc中断）
    2. 压缩期间不会出现：step/start、step/end、turn/start、turn/end、running -> idle、idle -> running
  如果出现不符，属于异常场景，处理方式由实现定义

##### 3.2.2.6 原因重叠与恢复

- 同一个 A 可以同时结束多个原因；只满足其中一个时，只结束该原因。
- 原因清除发生在目标 A 所在 flush 入发送链之后；清除一个原因后原因集合仍非空，继续保持 0。
- 目标 A 所在 flush 已清空 FIFO，因此清除原因后不启动 interval 定时器；恢复配置值不改变已经定稿发送的气泡。
- N、实时输出（命令回复、压缩块 K、各类提示）、非目标 A 的发送，都不清除临时零间隔原因；压缩原因只按 3.2.2.5 清除。idle 标记本身不恢复原因，`running → idle` 的强制恢复见下一条。
- 配置值本来就是 0 时，临时零间隔没有额外效果；仍按目标规则清理原因。
- `/output-interval` 只改配置值，不清除任何原因、锚点或目标；设置后按当前生效 interval 处理 FIFO。
- `running → idle` 时强制清除所有原因、锚点和待发送目标，恢复 `effectiveOutputIntervalSec = outputIntervalSec`；claimed 未可见按丢失结算，未领取的输入在 idle 时撤回，不会留到 idle 之后（见 status-flow.md §3.3）。
- `/new` 成功、`/resume` 实际切换成功或主 agent 替换时清除所有原因、锚点和目标；`/resume` 目标=当前/校验失败不 reset；实际切换开始后加载失败不回退，旧会话状态按 reset 丢弃。旧会话未 flush 的完整块和状态丢弃，已进入发送链的气泡先发完，新会话不继承旧状态。切换前已排队、尚未可见的普通消息由 core 逐条发 `[INFO] 消息已丢弃。`（每条消息一条，不要求列内容），不能静默清掉。

##### 3.2.2.7 验收至少覆盖

- 用户消息从输入开始保持 0；排队/插话/未 claim 期间不恢复；可见前产生的 A 不是目标，可见后首条可发送 A 才结束原因。
- 多条输入排队/部分丢失：目标 A 必须晚于所有可见锚点；一条可见、一条丢失时，丢失清理不结束原因。
- claim 后未可见（被拒绝/重写、到 `turn/end` 仍未出现）：按丢失移除并发 `[WARNING] 消息可能未送达。`；`turn/end` 时已可见但无目标 A：只移除锚点、不发提示。两者都不阻塞目标 A、不残留到下一次 A。
- 目标 A 为空：同 turn 内继续等下一 A；`turn/end` 后目标才变空时原因结束（仍有未 claim 输入除外）。
- 用户输入与 `turn/start` 原因叠加：一个 A 可同时结束两者；用户输入失败时 `turn/start` 原因继续等首条 A，原因集合为空才恢复。
- `turn/start` 激活 flush 发出上一 turn 未发送的 A：不消耗本 turn 的目标；本 turn 仍等自己的首条 A。
- `/output-interval` 只改配置、不清除原因/锚点/目标；变为 0 时按统一行为让窗口中的 A/B 进入 FIFO 并 flush。
- idle 强制恢复、idle 标记与未结算用户消息/可见 N/自动唤醒标记的验收见 [状态显示与转变时序](status-flow.md) §7。
- FIFO 回填（生效 >0）：B 进入 FIFO 后、flush 前到达的对应 result 并入 B——flush 出的 B 完整呈现调用与结果，无 callId 拆分；A 已有工具段的 result 同样回填；flush 后到达的结果按 C。
- FIFO 不吸收新 call（生效 >0）：A 进入 FIFO 后到达的同 turn/step `tool/call` 不并入 A，创建独立 B；输出块顺序与事件到达顺序一致——A 居留 FIFO → N 入 FIFO（flush 前）→ 同 step `tool/call` 到达 → flush 输出 [A, N, B]：A 无该 call 段，B 为独立调用卡（结果未到时标 callId）。
- `toolSettleDelayMs = 0` + 生效 >0：A 立即入 FIFO（无工具段）随 flush 发送；随后同 step 的 call 各建独立 B；result 在 B 随 flush 定稿前到达回填（完整卡、无 callId），之后到达按 C。

### 3.3 旁路与回合结束提示

- 实时输出没有 footer，不构成 idle 标记；自动唤醒标记与成功气泡是例外：它们同样走旁路、无 footer，但都是 running 状态气泡。用户唤醒不发用户起始气泡；成功气泡只表示非锚点消息已被 claim，不是起始气泡。状态显示与顺序见 status-flow.md。本节“实时旁路”指不经过 FIFO，不代表自动唤醒标记可以延后。
- `/status`、`/pending list`（及 `add` 受理后的列表回复）、审批/问卷提示、问卷指导气泡、命令的错误回复、成功气泡/`[插话] 未送入`、`/esc` 取消压缩的确认等状态提示、`[INFO] 消息已丢弃。`、`[WARNING] 消息可能未送达。`、`[发送失败]`、自动唤醒标记、非预期工具事件提示（见 2.3）、输入框编辑气泡（u 行回退：引导行 + 原消息原文；不进会话历史、模型看不到、不影响计数）都直接进发送链，不进入 FIFO、**不 flush 待聚合 FIFO**、不带 footer、不参与聚合或 idle 标记；可能插到待聚合正文前面。自动唤醒标记只表示非用户唤醒已经发生，不显示具体工具/source/job id；成功气泡是 running 状态气泡，但不额外开 run 格。
- 压缩块 K（见 2.6）也是实时输出：不入 FIFO、无 footer、不参与聚合或 idle 标记；但与上面的旁路不同——`compaction/start` 本身是一次“原因变为 0”，按 3.2 的统一行为先让开放的 A/B 进入 FIFO 并 flush 当前 FIFO（随本次 flush 定稿），K_start 排在旧聚合之后。K_end/K_abort 在 `compaction/end` 输出，自身不触发 flush；常规场景下 summary 到 end 之间不产生完整块、FIFO 为空（见 2.6 的宿主保证），若 FIFO 非空属 2.6 的异常场景，K 可以排在其前面。
- 实时命令、自动唤醒标记与成功气泡不触发、不恢复临时零间隔，也不消耗目标 A；例外见 3.2.1（`/output-interval`）和 3.2.2.4（审批/问答）。
- 固定回执（`/set-window-here` 的 `[窗口] 已固定在此处。`）由 backend 自发，不经本节发送链；见 [消息与输入](messages-and-output.md) §1。
- 回合结束提示：`turn/end` 的 reason 不是 `completed` 时，输出一个普通完整块（每个回合至多一条），是全部回合异常结束的唯一提示，`/esc` 中断 turn 也不另行回执：
  - 用户取消（`{"kind":"aborted","reason":{"kind":"user"}}`）：`[INFO: 回合已中断]`
  - 输出达到上限（`max-tokens`）：`[WARNING: maxTokens超限，回合已中断]`
  - 其它（`error`、其它原因的 `aborted`、`blocked`，以及之后新增的原因）：`[WARNING: 未知错误，回合已中断]`，同一行后附 `turn/end` 的 reason 原始 JSON。
  - 不解析错误内容、不区分错误来源；`agent/error` 不单独输出（`turn/end` 的 `error` 带同样的失败信息）。
  - 按保序规则，输出前先让开放的 A/B 进入 FIFO（随同一批 flush 定稿），所以提示排在本回合的输出之后、idle 标记之前。
- `running → idle` 时仍有未领取的输入：core 逐条撤回，每条发一条 `[INFO] 消息已丢弃。`（唤醒锚点为 `[WARNING]`）；实时旁路、无 footer，先于 idle 标记。见 [状态显示与转变时序](status-flow.md) §3.3。
- 发送失败：核心记日志并发 `[发送失败] 消息未送达。`；不带 footer；可能排在之后已发出的输出后面；自身失败只记日志，不递归/重试/重放。审批/问卷提示在交互仍 active 时发送失败按 fail-closed 结束。
- 状态提示的具体触发与文案见 [输入、插话与 `/esc`](input-turn-control.md)、[审批与问卷](interactions.md)、[命令与配置](commands-and-config.md)、[状态与底栏](status-footer.md)；它们不改变临时零间隔原因，也不消耗目标 A。

验收至少覆盖：

- 每个 `turn/end` reason 各输出一条对应的回合结束提示：`completed` 不输出；用户取消是 `[INFO: 回合已中断]`；`max-tokens` 是 `[WARNING: maxTokens超限，回合已中断]`；`error`、其它原因的 `aborted`、`blocked` 是 `[WARNING: 未知错误，回合已中断]` 加 reason 原始 JSON。
- 回合结束提示排在本回合的 A/E 之后、idle 标记之前；输出前开放的 A 先进入 FIFO，提示不会排到正文前面。
- 自动唤醒标记只在非用户 `idle→running` 时发一条，不改变临时零间隔/目标 A。用户唤醒不发起始气泡，状态由未结算消息计数证明（详见 status-flow.md §3.4/§7）。
- `/pending [add]` 受理不触发用户输入原因：不 flush FIFO、不重置聚合定时器；配置 `outputIntervalSec` > 0 时当前回合输出仍按间隔聚合。该消息被 claim 前新回合已 `turn/start`，由它激活 flush，新回合首条非空 A 立即发送。`/pending list`/`remove` 的回复不触发 flush、不消耗目标 A。
- 生效 0 构造性等价：每个完整块进入 FIFO 立即 flush，A/B 入 FIFO 后的吸收窗口为零（工具窗口内的吸收不变）；A/B/C 划分、callId 标注时机、step/end 警告行与所有块级时序不变。已知边界：工具窗口 deadline 已过、块尚未进入 FIFO 的间隙到达的工具事件（`tool/call` 或 `tool/result`）并入原块，完整呈现为一块（result 到达则回填段，call 到达则追加段）——这是吸收规则自身的边界，不算破坏等价，验证时以显式用例固定。
- 生效 >0 的 FIFO 回填与不吸收 call：见 2.1/2.2/2.3 与 3.2.2.7 的验收条目（B 完整呈现、A 的段 result 回填、C 只在对应块已定稿发送后出现、新 call 不并入已入 FIFO 的 A）。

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
  - `compact-checkpoint`：压缩摘要的模型可见副本；已由 K_end 展示，忽略避免重复
  - `agent-instructions`、`runtime-context`、`time-context`、`skill-catalog` 等内部上下文
- **不展示 `job/settled`**：它是 log-only 终态记录；后台任务完成应展示 `tool-jobs` 通知。前台工具的完成已由 `tool/result` 展示。
- 展示源以 `user/message` 为准，不重复发送 `agent/inbox/spliced.inserted` 中的同一条消息；N 只从 `user/message` 渲染。
- 白名单之外仍可能有唤醒（goal 自动轮次、命令内部唤醒、第三方 source）；这些不补 N，由自动唤醒标记表示唤醒（见 status-flow §3.4）。

### 4.2 输出与顺序

- N 有可见文本时按普通完整块进入 FIFO（创建时判空；render 为空——含被 `/show-*` 隐藏——不入 FIFO、不触发保序收入，见 §2 公共规则）。生效 0 立即发送，>0 参与聚合，footer 随 flush 生成。N 生成时处于 running step，但在 idle 聚合气泡里时 footer 是 `idle`。
- N 排在更早产生的完整块之后、后续块之前；N 与实时命令、成功气泡没有稳定先后。
- 运行中的 N 不保证实时性，可能等到下一次 flush；唤醒型 N 由 `turn/start` 的临时零间隔立即发送，带 `running` footer，是 idle→running 的证据（见 status-flow.md §3.2）。
- N 不改变临时零间隔原因，也不消耗目标 A；`/new`/`/resume` 实际切换时未 flush 的 N 随 FIFO 丢弃，已进发送链的不能撤回；N 可以出现在 D 之后（新 run）。
- N 与 idle 标记的相对顺序、N 在 idle 聚合气泡内的位置见 status-flow.md §6。
- N 只从 `user/message` 渲染，不从 splice 的 `inserted` 重复发送。
- 无并发稳态下，可见 N 的 running footer 是 running 证据；N 被 `/show-*` 隐藏、render 为空或不在白名单时，不生成可见 running footer，也不影响自动唤醒标记。自动唤醒标记不改变 N 的展示，也不撤回之后才到的 N；N 与自动唤醒标记、成功气泡可以并存。

### 4.3 格式

- 格式、标签（`[任务]` / `[子 agent]` / `[agent]` / `[team]` / `[webhook]` / `[schedule]`）、
  20 行截断和 `/show-subagent-result` 规则见 [工具与渲染](tools-and-rendering.md) 的异步通知部分。
- 子 agent / agent 的 closing message 可能很长；按工具与渲染的 20 行规则截断，不做二次摘要。
- 不扩展来源；按当前需求不做 `tool-jobs` / `subagent-settled` 去重。

## 5. 范围与链接

- 工具文本格式、异步通知标签/20 行截断、`/show-subagent-result` 见 [工具与渲染](tools-and-rendering.md)。
- 底栏格式、tps/ttft/ctx 见 [状态与底栏](status-footer.md)；压缩块的文本见 [工具与渲染](tools-and-rendering.md)；`/show-compact-summary` 见 [命令与配置](commands-and-config.md)。
- `/output-interval`、`/show-*` 命令参数与默认值见 [命令与配置](commands-and-config.md)。
- 状态显示、idle 标记、未结算用户消息/异步 N/自动唤醒标记/成功气泡作为 idle→running 证据见 [状态显示与转变时序](status-flow.md) §3/§3.4。
- 插话成功/丢失提示、`/esc` 确认见 [输入、插话与 `/esc`](input-turn-control.md)。
- 审批/问卷的提示、答案、`/esc` 见 [审批与问卷](interactions.md)。
- 发送并发、backend FIFO、失败语义见 [backend 合同](../design/backend-contract.md)。
- OutputFifo、定时器、目标 A、临时零间隔、异步 source 的具体实现见 [输出语义参考](../impl/output-semantics.md)。
