# 输出语义参考（承接旧版《输出状态机、FIFO 与发送链》）

> **〔2026-12-15 起部分被取代〕**：OutputFifo 结构化改造（A/B 入 FIFO 不封口、flush 统一定稿）
> 的最终设计见 [fifo-restructure.md](fifo-restructure.md)（三方汇总定稿，需求见
> [output-flow](../requirements/output-flow.md) 当前版）。以下小节**已被取代**，读时以新文档为准：
> §8.1（统一 finalize 出口——sealed 项保留、A/B 改 flush 渲染）、§8.3（A 关闭条件/`delay=0` 同步关闭/
> 空 A 判定时点）、§8.4（吸收的 deadline 门控与 `emitClose`）、§8.5（owner 判定/B 回填即关/step-end 处理）、
> §8.7（隐藏 N 不入 FIFO 的机制描述）、§8.9（空块丢弃时机）、§9（flushFifo 拼接文本、生效 0 的关闭措辞）、
> §10.1–10.4 的 close 措辞与 hadB 判定域、§15 不变量 #1/#2/#7/#8/#12/#14（由 fifo-restructure §5 的
> 13 条取代）。§5（指标）、§6 目标与零间隔原理（§7.1 原因集合仍有效）、§11–§13（切换/reset/close 细则）、
> §14.1（N 来源）、§18（备选决策记录）仍然有效。
>
> 本文是**机制承接文档**：旧版设计（git `e6838fe^` 的 docs/design/output-flow.md，
> 1417 行）中状态机语义核心的逐节归档，外加逐节迁移标注（实现载体 + 测试锚点）。
> 架构基线（事件队列/loop/send actor）见 [design/output-flow.md](../design/output-flow.md)；
> 本文承接的是**语义规则本体**——它们未随架构重写而改变，实现与行为等价性由
> 测试基线 1576→1604+ 与 [L1/L2 验收](../../tests/acceptance/) 保证。
>
> 逐节判定来源：regress-audit（44 个子节 A 8 / B 34 / C 2 / D 0——实现层无劣化，
> 文档层真空由本文填补）。§ 编号沿用旧文。

## 使用方式

- 改这些机制前先读对应节；行为改动仍以 [requirements](../requirements/README.md)
  为准（用户可见行为），本文是机制语义（requirements 之下、代码之上的中间层）。
- 每节末尾的「迁移标注」给出实现载体（src/ 模块）与测试锚点（tests/ 文件）。
- 与架构基线的冲突：若本文规则与 design/output-flow.md 冲突，以基线为准并修订本文。

---

## §5 指标（ttft / tps / thinkingMs / ctx）

（以下正文逐字承接旧文 §5，实现未变）

### 5.1 流展开与生命周期

每个 `assistant/message` / `assistant/attempt` 只展开一次：

```text
records = expandAssistantStream(event.data.stream)   // [{ time, chunk }]，保留原始顺序与时间
```

- `recordFirstStream(records)`：取 `records` 中最早的 `time`（通常即 `records[0]`，首条流式记录，通常是 block-start），与已有值取 min（first-wins，包含 attempt）。空 stream 不更新。
- `messageMetrics(event, records)`：计算 ttft/tps，更新 `latest` 和 `lastUsage`，返回新的 `BlockMetrics`。
- `assistant/attempt`：`recordFirstStream(records)`，E 的指标取 `latestSnapshot()`；attempt 自身不计/不展示 ttft/tps，但其首条流仍参与 step ttft first-wins。
- `step/start`：drain 之后 `beginStep(event.time ?? Date.now())`，写 `stepStartAt`、清 `firstStreamRecordAt`。
- `request/context`：`ctxWindow = data.contextWindow`；字段缺失时置 `undefined`（不保留旧值）。
- `latestSnapshot()` 返回 `latest` 的副本，无则空 `BlockMetrics`；B/C/E/N 创建时取快照。
- `A.metrics` 在创建时确定；`close`/`finalize` 只复制，不重算、不更新 `latest`。
- `metrics.clear()` 清空以上全部；reset/attach 使用。

### 5.2 ttft（step 口径，first-wins）

```text
ttft = firstStreamRecordAt - stepStartAt     // 两者都存在且差值 >= 0 才输出
```

- `firstStreamRecordAt` 由成功结算的 `assistant/message` 与任意 `assistant/attempt`（失败尝试也算）的首条记录时间按 min 累加；`interrupted: true` 的 message 不参与 first-wins。
- 算不出（无记录、无 step 起点、差值为负）时省略，footer 显示 `--`。

### 5.3 tps（step 口径，只在成功结算的 `assistant/message` 上计算）

```text
start = first r in records where isTokenDelta(r.chunk) -> r.time
decodeMs = event.time - start
outputTokens = event.data.usage?.outputTokens
tps = outputTokens / (decodeMs / 1000)
```

- 仅在 `start` 存在、`decodeMs > 0`、`outputTokens` 为非负有限数时输出 tps；失败/中止 attempt 不计入；`interrupted: true` 的 `assistant/message` 仍展示 A，但**不调用** `messageMetrics`，不计入 tps/ttft，也不更新 `latest`/`lastUsage`；A 使用 `latestSnapshot()`（无则空）。
- `lastUsage` 只在成功结算且未 interrupted 的 `assistant/message` 中、`event.data.usage` 存在时更新；缺失时保留上一次可用的 usage。
- `isTokenDelta` 判定沿用 DSH：非空 text/reasoning、非空 tool-call arguments，或 name-bearing tool-call；block/usage/finish/空 delta 不算。

### 5.4 thinkingMs（A 专用）

用同一份展开记录按「reasoning 活跃段」累加：

```text
computeThinkingMs(records, settledAt):
  total = 0
  activeStart = undefined
  for r of records:
    if (r.chunk.type === 'reasoning-delta' && r.chunk.text !== ''):
      if (activeStart == undefined) activeStart = r.time
    else if (isTokenDelta(r.chunk)):
      if (activeStart != undefined):
        total += max(0, r.time - activeStart)
        activeStart = undefined
  if (activeStart != undefined):
    total += max(0, settledAt - activeStart)
  return total > 0 ? total : undefined
```

- 一个 reasoning 活跃段 = 从该段第一个非空 reasoning delta，到其后第一个非空 text/tool-call token；没有后续 token 时用 `assistant/message` 的结算时间。
- `reasoning → text → reasoning` 是两个段：中间 text 的间隔不计入；多段求和；同一 message 只显示一个思考段与一个时长。
- block/usage/finish/空 delta 不结束 reasoning 段；tool-call 的 name 或 arguments 非空才算 token。
- 时间来自 `data.stream` 重建，接受与 dsh-tui 本地 wall clock 的少量偏差。显示口径（整数秒、`>= 1s` 才显示）由 renderer 处理。

### 5.5 currentCtx（flush 时同步读取，不缓存 used）

```text
view = mainAgent ? safeRead(() => ctx.sessionProjections.snapshot(mainAgent.session, ['contextPressure']).values.contextPressure) : undefined
fb = mainAgent ? safeRead(() => ctx.tokenMeter.contextPressure(mainAgent.session)) : undefined

used = view?.projectedTokens
    ?? view?.pressureTokens
    ?? fb?.pressureTokens
    ?? (lastUsage ? lastUsage.inputTokens + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0) : undefined)

window = ctxWindow ?? view?.contextWindow ?? fb?.contextWindow
```

- `safeRead(fn)` 捕获读取异常并返回 `undefined`；读取失败/字段缺失都按 `undefined` 处理。`used` 必须是非负有限数，`window` 必须是正有限数，否则省略。
- 所有算不出的指标一律省略，footer 显示 `--`。
- `currentCtx()` 是 footer 与 `/status` 共用的纯读取助手，返回 `{ used?, window? }`；不把 used 缓存在状态机里。

**迁移标注**：实现 = `src/output/metrics.ts`（computeTtft/Tps/ThinkingMs）+ `machine.ts`（MetricsState、recordFirstStream、beginStep、currentCtx、latestSnapshot）；测试 = `tests/output-metrics-state.test.mjs`（6 例）+ `tests/render-metrics.test.mjs`（H1–H5 对应旧 §5.4 场景）。

---

## §7 目标 A 与临时零间隔

（正文逐字承接旧文 §7）

### 7.1 原因集合

```text
zero.user        // 输入已登记，等到目标 A 发送（可保留 hasVisible）
zero.turn        // 本次 turn/start 后，等到本 turn 目标 A 发送
zero.interaction // 审批/问卷 active
zero.compaction  // 压缩 active
```

- 同一类原因重复触发只更新自身状态，不增加计数：
  - `inputBegin`：`targetAId = null`，保留 `hasVisible`；
  - `turn/start`：替换整个 `zero.turn = { targetAId: null, open: true }`；
  - 交互：换新 token；压缩：置 `true`。
- **例外：`/pending` 排队消息**（2026-12-17 起，[pending-command](pending-command.md)）：
  `inputBegin(id, { queued: { text } })` 只登记台账（`pending` 标记 + 稳定编号与正文），
  不调 `noteUser`、不 `restart`——排队消息不进入当前回合，当前回合输出仍按配置间隔聚合
  （`restart` 会重置聚合定时器 deadline，不能保留）。它仍在台账里，参与 `settleUser`/`adoptTargets` 的
  `delivery.size === 0` 判据（计入「等待中的用户输入」）；零间隔由它被 claim 时新回合的 `turn/start` 触发。
- 生效值只由原因集合和 `configuredSec` 决定；`configuredSec` 只由 `/output-interval` 修改。
- 交互开始/结束、压缩开始/结束、`/output-interval` 这类主动的「原因/配置变化」用 `restart()` 处理 FIFO：变为 0 时取消 timer、立即 flush；原因集合仍非空时保持 0；最后一个原因清除后按 `configuredSec` 维护 timer。
- **被动清因**（`settleUser`、`clearEmptyTarget`、`turn/end` 收尾）不单独 `pump()`：正常路径下这些清因发生时生效值为 0、FIFO 已为空；异常/边界情况下由所在边界随后显式 `flush`/`pump`。这是实现不变量，必须在测试中覆盖。

### 7.2 目标选择与清除

```text
adoptTargets(A):
  if (zero.user
      && zero.user.targetAId == null
      && delivery.size === 0
      && zero.user.hasVisible):
    zero.user.targetAId = A.id
  if (zero.turn && zero.turn.targetAId == null):
    zero.turn.targetAId = A.id

clearEmptyTarget(A):
  if (zero.user?.targetAId === A.id):
    zero.user.targetAId = null
    settleUser()
  if (zero.turn?.targetAId === A.id):
    zero.turn.targetAId = null
    if (!zero.turn.open) zero.turn = undefined

clearSentTargets(batch):
  ids = new Set(batch.map(item => item.id))
  if (zero.user?.targetAId != null && ids.has(zero.user.targetAId)):
    zero.user = undefined
  if (zero.turn?.targetAId != null && ids.has(zero.turn.targetAId)):
    zero.turn = undefined
```

- 用户目标必须晚于所有等待输入的可见/移除：`delivery.size === 0`（pending+claimed 都算等待）且至少一条可见（`hasVisible`）。
- 新输入把用户目标指针置空；旧 A 稍后 flush 不匹配，不清新原因。
- `turn/start` 替换 turn 原因；旧 A 不匹配新 turn 指针，不消耗新 turn 目标；若旧 A 仍匹配用户指针，仍清用户原因。
- 空 A 关闭：只清匹配的指针；用户原因按 `settleUser` 继续等下一 A；turn 原因在同 turn 内等下一 A，`open === false`（turn/end 之后）则直接结束。
- flush 清因发生在 `enqueue` 之后；清因只按 id 匹配，不读 A/B/C 的其它字段。

### 7.3 原因结束汇总

| 原因 | 正常结束 | 边界结束 |
|---|---|---|
| `user` | 目标 A 所在 flush 进入发送链 | 输入在可见前失败/丢弃/claimed 未可见：删除条目后 `settleUser()`；`turn/end`：`hasVisible = false` 后 `settleUser()`；`running → idle`、reset/切换/close 强制清 |
| `turn` | 目标 A 所在 flush 进入发送链 | `turn/end` 且 `targetAId == null`：清；`targetAId != null`：`open = false`，等发送/变空；idle/reset 强制清 |
| `interaction` | `onInteractionEnd(token)` | idle/reset/切换/close 强制清（旧 token 失效） |
| `compaction` | `compaction/summary`（记下摘要）或无摘要的 `compaction/end`，先到者 | 下一条 `turn/start` 兜底清；idle/reset 强制清 |

- 用户原因在 `turn/end` 后不再为已可见输入选新目标；pending 稍后可见可重新置 `hasVisible` 并参与后续目标选择。
- `turn/end` 时目标 A 已产生但未发送：不结束；之后 flush 命中即结束，或空 A 关闭时结束。
- 配置值本来就是 0 时，临时零间隔没有额外效果；仍按目标规则清因。

**迁移标注**：实现 = `src/output/zero.ts`（全部函数）+ `machine.ts`（调用点）；测试 = `tests/output-zero.test.mjs`（9 例）+ `tests/acceptance/output-fifo-zero.test.mjs`。事件架构下不变量不变：交互/压缩原因的置位与清除发生在 loop 的 handler 内（全序消费），timer 入队化后生效值判定仍由原因集合驱动。

---

## §8 完整块与统一 finalize

（正文逐字承接旧文 §8.1–§8.9；问卷工具不出现在块流水线）

### 8.1 统一出口

```text
finalize(block) -> FifoItem | null:
  text = render(block, renderer.prefsSnapshot())
  if (!text.trim()):
    if (block.kind === 'assistant') clearEmptyTarget(block)
    return null
  return { id: block.id, text, metrics: copy(block.metrics) }

close(block) -> FifoItem | null:
  if (block.closed) return null
  block.closed = true
  cancel(block.timer)
  remove(openBlocks, block)
  return finalize(block)

pushItem(item):
  if (item == null) return
  fifo.push(item)
  pump()

emit(block):        pushItem(finalize(block))          // C/E/N 创建即完整块
emitClose(block):   pushItem(close(block))             // A/B 关闭
drainOpenBlocks():
  for (block of [...openBlocks]):    // 快照；close 会从 openBlocks 删除
    item = close(block)
    if (item != null) fifo.push(item)
  // 不在块之间 pump；由调用边界统一 pump/flush
```

- **`finalize` 是所有块进入 FIFO 的唯一出口**；不存在绕过 `render` 直接入队的分支。
- `close` 只用于 A/B：标记关闭、取消 timer、移出 `openBlocks`，再 `finalize`。`closed` 标志使迟到 timer 回调 no-op。
- `drainOpenBlocks` 只把关闭块放入 FIFO，不自动 flush；由所在边界统一 `pump`/`flush`，保留「边界一次关闭多个块时只发一个气泡」。〔2026-12-13 起（lead 决定的保序规则）：除边界外，`emit`（C/E/N/回合结束提示入 FIFO 前）和 `flush()`（interval 定时器到点除外）也会先 drain；见 §9 伪代码与 §15 #14。〕

### 8.2 渲染器合同（摘要）

`render(block, prefs) -> string` 纯函数，覆盖 A/B/C/E/N/K 的文本、`/show-*` 过滤、行数/宽度截断、bash 状态行、read/write/edit 信封与 diffs、plain/markdown 形状；具体文案见 [工具与渲染](../requirements/tools-and-rendering.md)。工具过滤顺序：先 `/show-tools` 判断 call；call 不可见时整个 `call + result` 段不渲染；call 可见再用 `/show-tools-result` 判断 result；C 没有调用头，call 或 result 任一不可见时直接为空。

### 8.3 A：assistant/message

- 内容取 `assistant/message` 的 reasoning/text；多 reasoning 块换行连接为一个思考段 + 一个时长，多 text 块按顺序换行合并为正文；展示顺序为思考、正文、吸收的工具段（按 call 顺序）。
- A 创建时启动工具窗口（`toolSettleDelayMs`），即使没有 tool-call；窗口判定用处理时 `Date.now()`。
- A 关闭条件：`running → idle`、下一个 `step/start`、下一个 `turn/start`、窗口超时；此外按保序规则，其它块入 FIFO 或非 interval 定时器的 flush 时提前关闭。`turn/end` 为 `completed` 时不提前关闭；非 `completed` 时回合结束提示经 `emit` 入 FIFO，按同一条保序规则先关闭开放的 A/B。
- `toolSettleDelayMs = 0` 必须**同步关闭** A（不能用 0ms timer）：随后同 step 的 `tool/call` 才能看到「没有开放 A」而创建 B。
- 空 A（render trim 为空）不入 FIFO，关闭时 `clearEmptyTarget(A)`。
- `interrupted: true` 的 message：A 仍展示，但取 `latestSnapshot()`、不更新 `latest`/`lastUsage`。

### 8.4 tool/call：吸收进 A 或创建 B

```text
on tool/call:
  call = event.data
  if (call.name === 'ask_user_question'):
    calls.set(call.callId, null)        // 问卷哨兵，不建块
    return
  A = openBlocks.find(block => block.kind === 'assistant')
  if (A && call.turn === A.turn && call.step === A.step && Date.now() < A.deadline):
    segment = { callId, name, argsRaw: call.arguments }
    A.segments.push(segment)
    calls.set(call.callId, { name, ownerId: A.id })
  else:
    if (A): emitClose(A)                // 窗口已过或 turn/step 不一致
    B = makeTool(call)
    calls.set(call.callId, { name, ownerId: B.id })
    openBlocks.push(B)
    // B 同样有工具窗口与超时关闭
```

- 吸收条件只用 `tool/call` 自身的 turn/step + A 的 deadline，不依赖 timer 回调。
- 多个 B 可以同时开放，每个独立；关闭/FIFO 顺序等于创建顺序。
- `step/end` 时仍开放的 B 始终没有结果（output-flow §2.2 异常）：置 `unfinished` 后 `emitClose` 成完整块进 FIFO，renderer 输出固定一行 `[WARNING：非预期未结束工具调用] <工具名>`（不受 `/show-*` 影响），timer 随 `closeBlock` 清除；没有观察到 `step/end` 而留到其它边界的 B 照常 drain。
- 问卷 call 不创建 B、不关闭 A、不参与窗口。

### 8.5 tool/result 与 C

- `surfaceOp.op === 'replace'` 的 `tool/result`（宿主 tool-result pruner 的替换副本，`isSurfaceReplacement()`）在 `onSessionEvent` 分发前丢弃：不进入 `onToolResult`，不建 C、不告警、不输出。判别只看 `surfaceOp`——正常结果也带 `sourceEventSeqs`（指向 `tool/call`）。依据见 research dsh-compaction-events §2.6、design §8 假设 5。
- `tool/result` 先判非预期（见下），再按 `callId` 查 registry 并删除；问卷 `null` 哨兵静默返回；查不到属于非预期工具事件。
- result 回填：owner 块仍在 `openBlocks` 且窗口未过 → 回填（A 回填不关闭、B 回填即关闭）；否则创建 C（「有 call 记录但没有可接收的开放 A/B」）。
- 晚到结果按窗口判定，而不是「块是否刚好还开着」。
- `calls` 在 idle、reset/close 清理（`turn/end` 不清，给之后才到的结果保留工具名）。
- **非预期工具事件**（output-flow §2.3）：`stepEnded()` 按 `progress` 判定——`turn/start`/`step/start` 更新位置，`step/end`/`turn/end`/idle 置 `ended`，reset 清空。所属 step/turn 已结束才到的 `tool/call`/`tool/result`，以及没有调用记录的结果（含重复），不入 A/B/C、不进 FIFO，经 `render` 的 `unexpected` 块形状实时输出 `[WARNING：非预期工具调用]`/`[WARNING：非预期工具结果]`；工具名取调用记录，查不到显示 `callId <id>`。迟到的调用仍登记名字（`ownerId = -1`）。
- 问卷结果命中哨兵时静默，不建 C、不告警。

### 8.6 E：assistant/attempt

- E 的 reasoning/text 只来自 attempt 的 `stream`；同一 attempt 内多个 reasoning/text block（不同 `chunk.index`）各自成组，组内原始顺序、组间用 `\n`。
- 无 timer、不进入 `openBlocks`、不吸收工具、不参与目标。
- render：首行 `ATTEMPT_HEADER`（`[WARNING: 非完整块] assistant/attempt`）+ 类 A 的思考/正文（plain 单换行，markdown 空行）；有首行所以永不为空。〔2026-12-13 起：原先是末尾追加 `[WARNING：回合中断]`。〕

### 8.7 N：异步通知块

- N 只从 `user/message` 渲染（`N_SOURCES` 白名单：`tool-jobs`、`subagent-settled`、`agent-message`、`team-message`、`webhook`、`schedule`）；不重复 `agent/inbox/spliced.inserted`。
- `subagent-settled` 总是构造，是否显示由 renderer 的 `/show-subagent-result` 决定；隐藏 N 不进入 FIFO。
- N 不改变原因/目标，不参与目标 A；footer 随 flush 生成。
- N 在 `step/start` 之后入 FIFO；idle 前产生的 N 不会排到 idle 标记之后。

### 8.8 K：压缩开始、结束与中止（实时输出）

〔2026-12-12 起：K 不再是完整块。lead 把规则收敛为开始/结束/中止三条：`compaction/start` → K_start；`compaction/summary` → 记下摘要、结束压缩期间；`compaction/end` → K_end（有摘要）或 K_abort（没有摘要）。〕

- K 不是完整块：不带 id/指标快照，不入 FIFO；经 `renderRealtime` 直接入发送链，无 footer。
- “压缩打开”就是 `zero.compaction`：`compaction/start` 置位并输出 K_start；`compaction/summary` 清位并把摘要存进 `machine.compactSummary`；`compaction/end` 输出 K_end 并清掉暂存，没有暂存且仍打开时清位并输出 K_abort。未打开且无暂存时迟到的 summary/end 忽略。
- K_end 等 `compaction/end` 才输出：summary 只为替换“记价”，上下文占用要等紧随其后的 checkpoint `user/message` 完成替换才反映压缩后的值（research dsh-compaction-events §2.2）。
- K_start、K_end 带 `ctx`（`currentCtx(machine)` 的原始 used/window，由 renderer 用 `formatCtx` 格式化，口径同 footer）；K_abort 不带。
- K_end 的摘要按 `/show-compact-summary` 的行数截断（`truncateLines`，默认 3；-1 不限制；0 或摘要为空时不带“摘要：”）。
- 暂存的摘要没有等到 end（异常）：下一个 `compaction/start`、`turn/start`、`running → idle`、reset 时丢弃，不输出 K_end。
- `compaction/start` 先 `restart()`（统一 0 行为：关闭开放的 A/B 并 flush 旧 FIFO）再输出 K_start，所以 K_start 排在旧聚合和仍在工具窗口里的 A/B 之后。〔2026-12-13 起；此前 K_start 排在窗口内的 A/B 之前。〕

### 8.9 隐藏块与构造不变式

- 每个候选块都先构造、再 `finalize`；隐藏是 renderer 返回空文本的结果，不存在状态机里的「是否显示」分支。
- 空块丢弃只发生在 `finalize`；隐藏块不会 `pump`、不会 flush、不影响已排队块顺序。
- B 被过滤为空时仍按块类型参与 `hadB` 判断。

**迁移标注**：实现 = `src/output/blocks.ts`（finalize/close/drain/pushItem）+ `machine.ts`（onAssistantMessage/onToolCall/onToolResult/窗口）+ `calls.ts`（含问卷哨兵）+ `render.ts`；测试 = `tests/output-window.test.mjs`（8 例）+ `tests/output-blocks.test.mjs` + `tests/acceptance/output-blocks.test.mjs`（12 例）。事件架构下：timer 到点入队为 tick 事件，消费时 closed 标志/窗口判定逻辑不变（迟到 tick no-op）。

---

## §9 OutputFifo 与 flush

（正文逐字承接旧文 §9）

```text
pump():
  if (effectiveSec() === 0):
    cancelFlushTimer()
    if (fifo.length > 0) flushFifo()      # 不关闭 A/B：A/B 自己关闭后也走到这里
  else if (fifo.length > 0):
    ensureFlushTimer(effectiveSec())

restart():
  cancelFlushTimer()
  if (effectiveSec() === 0) flush()       # 完整 flush：含开放的 A/B
  else if (fifo.length > 0) ensureFlushTimer(effectiveSec())

flush(footerStatus = status):             # 除 interval 定时器到点外的 flush
  drainOpenBlocks()
  flushFifo(footerStatus)

flushFifo(footerStatus = status):         # interval tick：只发 FIFO 里已有的块
  cancelFlushTimer()
  if (fifo.length === 0) return false
  batch = fifo.splice(0)
  prefs = prefsSnapshot()
  enqueue(joinSections(batch.map(item => item.text), prefs)
          + footerSeparator(prefs)
          + footer(footerStatus, metrics.currentCtx(), batch[batch.length - 1].metrics))
  clearSentTargets(batch)
  return true

ensureFlushTimer(sec):
  if (flushTimer != null) return
  const t = setTimeout(() => {
    if (flushTimer !== t) return        // 已取消/已替换
    flushTimer = undefined
    flushFifo(status)                   // 只发 FIFO 已有块；取触发时当前 status
  }, sec * 1000)
  flushTimer = t
```

- 只有三种 flush：生效 0 的立即 flush、生效 >0 的 interval timer、idle 特殊 flush。
- 一次 flush 只入队一条逻辑消息；块之间按 `joinSections` 拼接；footer 在 flush 时生成一次，`tps/ttft` 取 batch 最后一项的 metrics，ctx 取 flush 时当前值、status 取传入的 `footerStatus`。
- 生效 0：每个完整块关闭后立即 flush；边界一次关闭多个块时由调用点先 drain 再 `pump`，合并为一个气泡、一个 footer。生效值变为 0 时（用户消息、交互、压缩、`/output-interval`），当时开放的 A/B 也先关闭。
- 生效 >0：FIFO 非空且无 timer 时启动一次性 timer；已有 timer 不因新块重置。
- 空 flush 返回 false：不产生 footer、不清目标。
- 清因发生在 `enqueue` 之后；目标以「进入发送链」为准，不等 backend 结果。

**迁移标注**：实现 = `src/output/fifo.ts`（ensureTimer，fire 点清槽后入队 flush tick——见 design/output-flow §1 纪律 2 的「计时记账」例外）+ `machine.ts`（pump/restart/flush）；测试 = `tests/output-fifo.test.mjs`（7 例）。

---

## §10 边界处理

（正文逐字承接旧文 §10.1–§10.4 的规则；§10.4 idle 三分支重点保留）

### 10.1 step/start

- `warnIfOpenB()` → `drainOpenBlocks()` → 生效 0 时 `flush('running')`，否则 `pump()` → `metrics.beginStep` 在 drain 之后（上一 A 的指标已结算，不能误用新 step 的 t0）。

### 10.2 turn/start

- `zero.compaction = false`（缺失 compaction/end 的兜底）→ 替换 `zero.turn` → `warnIfOpenB()` → `drainOpenBlocks()` → `flush('running')`（激活 flush 立即发送上一 turn 未发送输出）。
- 上一 turn 的 A 若仍匹配用户目标指针，仍清用户原因；不匹配新 turn 指针，不消耗本次 turn 目标。

### 10.3 turn/end

- 回合结束提示（见下方 2026-12-13 标注）；`failClaimed()`；`zero.user.hasVisible = false` 后 `settleUser()`；turn 目标 `targetAId == null` 则清、否则 `open = false`；`calls` 不在这里清（见 §8.5）。
- `completed` 时**不 flush、不提前关闭 A、不提前发正文**；后续由 `turn/start`（drain+flush）或 idle（折 footer）处理。非 `completed` 时回合结束提示走 `emit`：先关闭开放的 A/B 入 FIFO，自身不主动 flush（生效 0 时由 `pushItem` 后的 pump 立即发出）。
- 未 claimed 条目不在这里处理；见 §10.4。

### 10.4 idle

```text
on running -> idle:
  delivery 条目 steer 清零；failClaimed()；withdrawUnclaimed()（未 claimed 条目逐条撤回，在清 runAnchor 之前）
  清 runAnchor、全部 zero 原因、token
  hadB = openBlocks 有 kind==='tool' 的开放块
  drainOpenBlocks(); calls.clear()
  if (hadB):  flush('running'); enqueue(IDLE_TEXT)     // running footer + D
  else if (!flush('idle')): enqueue(IDLE_TEXT)          // idle footer 聚合，空则 D
```

- 正常发送成功时每个 run 恰好一个 idle 标记（idle footer 聚合气泡或 D）。
- `hadB` 按块类型判断，与 B 是否可见无关；deadline 已过但 timer 未执行的 B 仍按异常 B 处理（running footer + D）。`step/end` 已先把仍开放的 B 关成未结束工具调用块，到 idle 仍开放只见于没有观察到 `step/end` 的情况。
- 工具窗口与 idle 的竞争：timer 先到则块已入 FIFO；idle 先到则 drain；两种都只产生一个 idle 标记。
- `running → idle` 时（清 `runAnchor` 之前）`withdrawUnclaimed()` 把未 claimed 的条目逐条撤回：每条经 `withdrawOne(id)`（2026-12-17 起与 `/pending remove` 的 `removePending(no)` 共用）——注入的 `withdraw(id)`（宿主 `inbox.remove`）返回 true 就当场 `reportDiscard()`——删台账、`settleUser()`、锚点发 `WARN_TEXT` 否则 `DISCARD_TEXT`；所以 idle 之后没有未领取的条目，提示先于 idle 标记。返回 false（消息已不在待办，如 `/esc` 后到达、已被重新唤醒的新回合领走）则不动，留给排队的 `claimed` 事件；抛错同样按未撤回处理（warn 后继续，条目保留，idle 收尾不中断）；晚到的 `discarded` 因条目已删而 no-op。`removePending(no)` 按稳定编号定位未 claim 的排队条目走同一函数：成功恰好一条 `[INFO]`（锚点 `[WARNING]`），编号不存在 / 已 claim / 宿主未撤回或抛错 → `false`、不碰台账、不提示。claimed 未可见由 `failClaimed()` 发 `WARN_TEXT` 并删除（claimed 条目要么是锚点、要么已发过成功气泡，再扣都会破坏计数）。
- 手动压缩的 K 是实时输出，无 footer，不是 idle 标记，不发 D。

**迁移标注**：实现 = `machine.ts`（onStepStart/onTurnStart/onTurnEnd/onStatus idle 三分支）；测试 = `tests/output-boundaries.test.mjs`（13 例）+ `tests/output-probes.test.mjs`（5 例）+ `tests/output-idle-status.test.mjs`（19 例）。事件架构下这些边界是 host 事件的 handler（全序消费），语义不变。

---

## §13 会话切换、reset 与 close（细则）

（承接旧文 §13 的不变量部分；切换的 marker 化见 design/output-flow §7）

- `resetOutputState` 只用于明确丢弃输出状态；不置 `closed`、不清发送链、不改 `configuredSec`。
- reset 顺序：开放块标 `closed` 防迟到 timer → 清 FIFO/timer → `zero` 全清 → `failAll()`（每条台账条目一条 DISCARD_TEXT）→ 清 calls/metrics → `mainAgent = null`；`pendingSeq = 0`（`/pending` 排队编号随台账作废，从 0 重新分配；`/esc` 与自然耗尽不经 reset、编号继续）。
- 实际切换顺序（core 合同）：`resetOutputState()` → 同步 `agent.cancel({kind:'user'})` → `await dispose()` → 加载目标 → `attachMainAgent()`；reset 必须早于任何 `await`。〔2026-12-12 起：丢弃括号 marker 已移除；reset 已清空台账并解除 main agent，cancel 同步 emit 的 discarded 因 agent 已不匹配而被忽略。〕
- 首次 attach（`mainAgent == null`）只 pin、不清台账；`pin` 不清 attach 前的 zero/delivery。
- `closeOutput` 先 `failAll()` 再置 `closed`；close 后 enqueue 一律 resolve false。
- `agent/created` 不自动 pin；`agent/disposed` 仅当前 main 时 reset。

**迁移标注**：实现 = `machine.ts`（resetOutputState/attachMainAgent/closeOutput）+ `session/controller.ts`（切换序列）+ `input/esc.ts`；测试 = `tests/output-reset.test.mjs`（8 例）+ `tests/session-switch.test.mjs`（17 例）。

---

## §14 异步 N、错误与发送链（细则）

### 14.1 N 来源与顺序

`N_SOURCES = { 'tool-jobs', 'subagent-settled', 'agent-message', 'team-message', 'webhook', 'schedule' }`；`user` 走投递可见性；`compact-checkpoint`/`user-approval`/内部上下文源忽略；`job/settled` log-only；`agent/inbox/spliced.inserted` 不重复发送。不扩展来源、不做去重。

### 14.2 回合结束提示

〔2026-12-13 起：`turn/end` 的 reason 不是 `completed` 时，`onTurnEnd` 调 `emit(makeTurnEnd(...))` 输出一个普通完整块，每回合至多一条；`emit` 内按保序规则先 drain，所以提示排在本回合输出之后。选词在 `texts.ts` 的 `turnEndNotice(reason)`：用户取消 → `TURN_ABORTED_TEXT`；`max-tokens` → `TURN_MAX_TOKENS_TEXT`；其它 → `TURN_UNKNOWN_TEXT` + reason 的 JSON（不解析内容）。不再监听 `agent/error`，没有 turn 高水位去重；`ERROR_TEXT` 改为 `[ERROR] dsh-imi内部异常`，只剩事件循环的未捕获异常提示使用。〕〔2026-12-13 起：原“`blocked` 且 pending 另发一条 `WARN_TEXT`”删除；`turn/end` 不再处理未 claimed 条目，改在 `running → idle` 时撤回，见 §10.4。〕

### 14.3 发送链

见 [design/output-flow.md §5](../design/output-flow.md)（send actor）——串行、失败补偿插队首不递归、补偿项无事件、close settle false。

**迁移标注**：实现 = `machine.ts`（N_SOURCES/onUserMessage/onTurnEnd）+ `texts.ts`（turnEndNotice）+ `events/send-actor.ts`；测试 = `tests/output-window.test.mjs`（N）+ `tests/output-boundaries.test.mjs` 与 `tests/output-turn-end.test.mjs`（回合结束提示）+ `tests/events-send-actor.test.mjs`。

---

## §15 不变量（14 条）

（逐字承接；这是等价性回归的锚点）

1. **块只读与单 finalize**：已关闭/入 FIFO 的块不再修改；A/B 关闭、C/E/N 创建都只经 `finalize` 进入 FIFO；压缩块 K 与非预期工具事件走 `renderRealtime`，不入 FIFO、无 footer。
2. **A/B/C 归属与问卷**：B 的 result 按 `rec.ownerId` 找块；A 内工具段按 call 顺序；A 吸收条件用 call 自身 turn/step + 处理时 `Date.now()`；窗口过期/owner 已关闭走 C；所属 step/turn 结束后到达或没有调用记录的 call/result 是非预期工具事件，实时 WARNING、不入块；`step/end` 时仍开放的 B 关成 `[WARNING：非预期未结束工具调用]` 完整块进 FIFO；问卷 call/result 不建 A 段/B/C，`calls` 用 `null` 哨兵。
3. **单目标指针**：只有 A 能成为目标；目标只按块 id 匹配；没有 generation/RunToken/`targetGenerations`/`steerRun`。
4. **用户目标时序**：目标 A 必须晚于所有等待输入可见/移除（`delivery.size === 0`）且至少一条可见；新输入只清用户指针；旧 A 晚发/变空不影响新原因。
5. **turn 目标时序**：`turn/start` 替换 turn 原因并在激活 flush 中先发旧输出；旧 A 不消耗新 turn 目标；`turn/end` 时未发送目标置 `open=false`，等发送/变空。
6. **空目标、idle 与 N**：空 A 只清匹配指针；同 turn 内等下一 A，turn/end 后（`open=false`）结束；idle 先强制清全部原因再 drain/flush；正常发送成功时每个 run 恰好一个 idle 标记（idle footer 或 D）；N 同步入 FIFO，idle 先 drain 再 flush/D；D 之后属新 run；K 无 footer，不是 idle 标记。
7. **hadB 三分支**：有开放 B 时先以 running footer flush（空则 no-op）再发 D；无开放 B 时 idle footer，FIFO 空才发 D；B 全被过滤也一样按块类型走分支。
8. **生效 0 原子性**：原因 active 时 `pushItem` 立即 `flushFifo`（不关闭 A/B）；边界 drain 后统一 pump/flush，多个块合并成一个气泡。被动清因不单独 pump。
9. **timer 与自动标记**：flush timer 用 handle 身份校验，取消/替换后旧 callback 只能 no-op；自动唤醒标记没有 timer、没有 arm/cancel/可见 footer 竞争，只在非用户 `idle→running` 时发一条；用户唤醒不发用户起始标记；成功气泡不取消自动标记。
10. **delivery/steer/runAnchor/丢失提示**：未 claimed 条目不跨 idle——`running → idle` 时由 `withdrawUnclaimed()`（经 `withdrawOne()`）注入的 `withdraw()` 撤回并当场 `reportDiscard()`；claimed 未可见在 A 创建/turn/end/idle 被 `failClaimed()` 清掉并发 `WARN_TEXT`；未登记 id 一律 no-op；台账条目字段：`steer`（登记时按 steer+status 置位、claim 消费、idle 清零；失败文案用）、`pending?: { no, text }`（仅 `/pending` 排队消息；`pendingList()` 只读列出未 claim 者，编号升序）；`runAnchor` 是 run 级状态，idle/reset/close 清空；claim 时非 anchor 发成功气泡并按来源选文案（`/pending` 排队 → `[排队消息] 已拉起新回合`，其余 → `[插话] 已进入当前回合`），anchor 不发；`removePending(no)` 与 `withdrawUnclaimed` 共用 `withdrawOne`。丢失提示逐条发（2026-12-12 起批量括号 BeginLoss/EndLoss marker 已移除）：每条 `agent/inbox/discarded` 各发一条，该条是 `runAnchor` 用 `WARN_TEXT`，否则 `DISCARD_TEXT`；reset/切换/close 的 `failAll()` 每条台账条目一条 `DISCARD_TEXT`（close 路径上发送链随即关闭，仍在排队的提示以 false settle，实际可见至多一条）。
11. **调用记录清理**：`calls` 在 idle、reset/close 清（`turn/end` 不清，保留工具名给之后才到的结果）；step/turn 结束后到达的 call/result 是非预期工具事件，实时输出 WARNING（无 footer、不进 FIFO），不会成为 B/C。
12. **指标与 order**：FifoItem 指标在块关闭/创建时快照；flush 取最后一块 tps/ttft + 当前 ctx 与传入 `footerStatus`；算不出显示 `--`，不输出 `NaN`/`Infinity`/负值。〔迁移标注：handler 在 loop 内全同步消费（m3 §3），旧「同一同步回调完成」由全序事件消费取代。〕
13. **closed、reset/attach 与主 agent 边界**：close 后 enqueue 一律 resolve false，pump 不再 send；reset 不置 closed、不清 send chain、不改 configuredSec；只处理 main agent/main session 的 live 事件；`agent/created` 不 pin；旧 agent 的 disposed/status 忽略（`agent/error` 不监听）；只有 adopt 成功才 attach；main 非空 reset+pin，main 为空只 pin；attach 前 zero/delivery 保留。

14. **保序与 callId**（2026-12-13，lead 决定）：C/E/N/回合结束提示在 `emit` 里先 `drainOpenBlocks` 再 `pushItem`；`flush()` 先 drain 再 `flushFifo`，只有 interval tick 走 `flushFifo`。所以 FIFO 顺序 = 块创建顺序，开放的 A/B 不跨 flush；A/B 自己的关闭走 `emitClose`/`startWindow`、不 drain，并行 B 不互相关闭。**唯一例外**：B 因 `tool/result` 关闭时先 `drainOpenBlocks(machine, indexOf(该 B))`，即只连带关闭比它更早创建、仍开放的 B（A 关闭时无其它开放块，B 关闭时无开放 A）。当前 DSH 按模型调用顺序提交结果、后建 B 的窗口更晚到期，走不到这一分支；保留为宿主行为变化时的兜底，`tests/output-boundaries.test.mjs` 用构造的乱序结果固定它。没有结果在旁边的调用头、没有调用在旁边的结果头（C、非预期工具事件）标注 `name(callId: id)`，数据来自 `ToolBlock.callId`、`ResultBlock.callId`、`UnexpectedBlock.callId` 和 A 段的 `callId`。

**迁移标注**：14/14 在代码+测试保留（regress-audit 逐条核对）。

---

## §18 已评估备选（决策记录）

默认是 **B-lite**：用户唤醒零气泡，非用户唤醒即时自动标记，用户侧用未结算消息计数判断状态。以下方案只作为已评估备选，不进入默认路径：

- **CS（条件静默）**：稳态用户唤醒零气泡；非 clean 的用户唤醒发条件 `[状态变更] running`。需要 clean 谓词、settle 窗口 T、条件标记；适合「允许秒回/竞态窗口噪声」的产品口径。
- **ZB（run id）**：用户唤醒零气泡；idle footer/D 带单调 `#n`，用户比较编号。需要改 footer/D 文本；适合「全场景零气泡且愿意读编号」。
- **C（每 run 起始标记）**：每个 run 开始都发一条起始标记，用户/自动分文案。实现最简，但稳态用户唤醒也发气泡，不满足「无并发零噪声」。

B-lite 与 CS/ZB 共用：排除法归因、广义成功 + 唤醒锚点、claim 时插话、close = idle 标记、压缩 A、结局去重、multi-DM/δ caveat。差异只在用户唤醒分支是否发标记以及配对方式。

---

## 迁移总表（旧文 → 新体系）

| 旧节 | 去向 | 载体 |
|---|---|---|
| §1.1 模块划分 | 本文 §使用方式 + m3 §2 | src/output/* 模块分文件 |
| §1.2 硬约束 | design/output-flow §1 三纪律（#1/#2 被取代）+ 保留 5 条 | machine/events |
| §1.3 主流程 | design/output-flow §1 架构图 | machine |
| §1.4 固定文本 | `src/output/texts.ts`（常量逐字 + `turnEndNotice`）| 测试断言 |
| §2.1 事件表 | 本文 §8/§10 + m3 §2.1 监听清单 | machine handleHostEvent |
| §2.2 过滤与同步 | design/output-flow §3/§8 假设 4 | wire prepend |
| §3 Core 接口 | m3 §1（冻结接口 18+5 方法） | machine Core |
| §4 运行时状态 | 代码（MachineState/blocks.ts）| 测试 |
| §5 指标 | 本文 §5 | metrics.ts |
| §6 投递台账 | delivery.ts + 本文 §15.10（`/pending` 排队条目、`removePending` 见 [pending-command](pending-command.md)） | output-delivery |
| §7 目标与零间隔 | 本文 §7 | zero.ts |
| §8 完整块与 finalize | 本文 §8 | blocks.ts |
| §9 FIFO 与 flush | 本文 §9 | fifo.ts |
| §10 边界处理 | 本文 §10 | machine 边界 handler |
| §11.1 交互 | design/output-flow §6（事件化）+ findings 3 偏差 | interactions |
| §11.2 压缩 | machine compaction handler | output-compact-boundaries |
| §11.3 /output-interval | machine setOutputInterval + commands | output-zero/input-commands |
| §12 唤醒与锚点 | design/output-flow §7（快照归因） | machine onStatus/onClaimed |
| §12.3 用户侧计数 | requirements/status-flow（本就归属需求层） | input-status-count |
| §13 切换/reset/close | 本文 §13 | machine/controller |
| §14 N/错误/发送链 | 本文 §14 + design §5 | machine/send-actor |
| §15 不变量 | 本文 §15（14/14） | 全部测试 |
| §16 验证清单 | 已实质化为测试文件（17/17） | tests/* |
| §17 相关文档 | 索引更新 | — |
| §18 备选 | 本文 §18 | 决策记录 |
