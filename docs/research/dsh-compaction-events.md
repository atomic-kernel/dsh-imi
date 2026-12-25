# DSH 压缩、inbox 通知与错误事件

> 适用范围：DSH `dsh-v0.4.0-alpha.1`（源码 checkout，`DSH/` = /tmp/dsh-tag），session format v4。
> **核验**：2026-12-24 按 dsh-v0.4.0-alpha.1 源码 checkout（DSH=/tmp/dsh-tag）全文复核。事件顺序与 payload 结论成立；
> 自动压缩入口现为「`agent/pre-step` + `agent/request-finish`」，重试策略与摘要请求预算有语义变化
> （见文末 [§6 版本沿革](#6-版本沿革)）。
> 文中行号对应 tag checkout 的 TS 源码（`DSH/packages/<组>/<包>/src/…`）。
> 本文只记录 DSH 行为事实，dsh-imi 的展示取舍写在
> [输出流控需求](../requirements/output-flow.md)、[状态显示与转变时序](../requirements/status-flow.md) 和 [输出状态机设计](../design/output-flow.md)。

## 1. 结论

- `compaction/start`、`compaction/summary`、`compaction/end`、`compaction/prune` 都是 **log-only** session 事件；它们不携带 `surfaceOp`，不直接进入模型表层。
- 注意：紧随 `compaction/prune` 之后的是替换 `tool/result`，它携带 `surfaceOp: { op: 'replace' }`、真正改写模型表层（§2.6）；`compaction/prune` 自身仍是 log-only。
- 一次成功的摘要压缩在日志里的顺序是：
  `compaction/start` → `compaction/summary` → 一条承载摘要的 `user/message`（source `compact-checkpoint`）→ `compaction/end`。
- `compaction/summary` 本身带 `summary: ContentBlock[]`；表层替换由紧随其后的 `user/message` 完成。两者不能重复展示。
- `compaction/start.turn` 可以是 `null`：表示 turn 之间的独立手动压缩。手动 `/compact` 在 idle 维护任务里运行，public status 保持 `idle`，不产生 `running → idle`。
- 对单个同步观察者，`compaction/start` → `compaction/summary` → `compaction/end` 保序：summary、checkpoint `user/message`、end 在同一个同步栈里连续写入（§2.5）。
- 有 start 不保证有 end：代码只保证最多一次 end 尝试；end 自己写入失败或进程退出会留下未配对的 start，之后该会话的压缩全部 busy，不拦 turn（§2.5）。
- start 与 end 之间不会出现 step/turn 事件或 running/idle 翻转：这些事件的写入方只有 agent loop，而压缩入口都在它的 await 链上（§2.5）。
- 上下文占用在 `compaction/summary` 时刻还没变，要到随后的 checkpoint 替换才减少；压缩后的占用要到 `compaction/end` 才读得到（§2.2）。
- `agent/inbox/claimed` / `agent/inbox/discarded` 是逐消息的 live 通知，payload 里带 `message`；`agent/error` 的 payload 带 `{ agent, turn, step, error }`。

## 2. compaction 事件

### 2.1 payload

`DSH/packages/compaction/compaction/src/types.ts:30-113`（start `:37`、summary `:47-92`、end `:93`、prune `:103-113`）：

```ts
'compaction/start': {
  compactionId: CompactionId
  sourceCommandId?: CommandId
  turn: number | null          // null = turn 之间的独立手动压缩
}

'compaction/summary': {
  compactionId: CompactionId
  sourceCommandId?: CommandId
  summary: ContentBlock[]
  shadowedRange: { start: SessionSeq; end: SessionSeq }
  // ... provider/model/usage 等元数据
}

'compaction/end': {
  compactionId: CompactionId
  sourceCommandId?: CommandId
  turn: number | null
  error?: string               // 失败时记录；成功时必须已有 summary
}

'compaction/prune': { /* 无 summary 的 prune 事务 */ }
```

### 2.2 顺序

`DSH/packages/compaction/compaction/README.zh.md:95` 给出成功路径：

```text
compaction/start          // 仅日志，获取锁
compaction/summary        // 仅日志，记录摘要
user/message              // source=compact-checkpoint，表层替换
compaction/end            // 仅日志，释放锁
```

- 替换位于锁的起止范围内；`start` 与 `end` 之间崩溃会留下未匹配的 start。
- 失败路径是 `compaction/start` → `compaction/end { error }`，没有 `compaction/summary`。
- `compaction/summary` 后的 `user/message` 使用 `compactCheckpointSource`，`source.kind === 'compact-checkpoint'`；证据：`DSH/packages/compaction/compaction/src/checkpoint.ts:23-32`、`DSH/packages/compaction/compaction-basic/src/region.ts:636`。
- 同一 `compactionId` 的 `compaction/summary` 最多一条：事务在 `compaction/start` 后只 append 一次 summary，且会话格式校验把重复 summary 判为 `compaction/summary repeats` 格式错误（`DSH/packages/compaction/compaction-basic/src/region.ts:313-315,726-768`、`DSH/packages/session/session-format-v0-to-v1/src/relationships.ts:298`）。消费端不需要去重状态。
- `compaction/prune` 是 log-only，不产生 `compaction/summary`；没有表层摘要可展示。
- `compaction/prune` 只是工具结果修剪的记账事件；紧随其后的替换 `tool/result` 见 §2.6。
- 上下文占用投影在 `compaction/summary` 时刻不变。summary 只为紧随其后的替换“记价”：`foldSurfaceProjection` 对它返回 `deltaTokens: 0` 并布防 claim，表层 token 总量要到 checkpoint `user/message`（`surfaceOp: replace`）消费 claim 时才减少；`projectedTokens = pressureTokens + surfaceTokens - sampledSurfaceTokens`。所以要在压缩气泡里显示压缩后的占用，必须到 `compaction/end` 再读。证据：`DSH/packages/llm/token-meter/src/surface-projection.ts:54-74`、`DSH/packages/llm/token-meter/src/usage-projection.ts:151-213`。实测（L4 真实 DSH，手动 `/compact`）：压缩前 footer 与 K_start 都是 `141k/128k`，`compaction/end` 时读到的是 `140k/128k`。

### 2.3 手动压缩与 idle

- `DSH/packages/compaction/compaction/src/index.ts:137-146`：显式压缩会“synchronously start an idle task”，随后 append 一条独立的 `compaction/start`。
- `DSH/packages/core/agent/src/runtime-types.ts:259-267`：`runMaintenance()` 在 true idle 阶段运行非 turn 维护任务；public status 保持 `idle`，不产生 `running → idle`。
- `DSH/packages/core/agent-loop/src/agent.ts:206-227`：`runMaintenance()` 把 phase 设为 `maintenance`；`get status`（`:154-166`）把 maintenance 映射为 `idle`。`:237-259` 的 `wakeDriver()` 在 maintenance 期间不启动 driver，只把 `wakeRequested` 锁存；maintenance 结束后才重新 `wakeDriver()`，因此此时 `followup/steer` 写入 inbox 后，`running`/`turn/start` 要等压缩结束。
- 因此手动 `/compact` 的 `compaction/start.turn` 可以是 `null`，状态机不能依赖 `turn/start`/`turn/end` 来结束它。

### 2.4 自动压缩时机

- 自动压缩注册在 `agent/pre-step` 与 `agent/request-finish` 钩子里，await 完成后才继续（`DSH/packages/compaction/compaction-basic/src/index.ts:182-295`：pre-step `:192-228`，request-finish `:241-295`）。
  `agent/request` hook 仍存在但已 `@deprecated`（`DSH/packages/core/agent/src/runtime-types.ts:424-439`），不再是压缩入口；旁证 `DSH/packages/compaction/compaction-basic/README.zh.md:149`「模型切换检查在 `agent/pre-step` listener 内运行…因此不需要 `agent/request` listener」。
- 手动 `/compact` 的 `compactNow` 走 `agent.runMaintenance()`（idle，见 §2.3）。
- 因此 `compaction/start..end` 不会跨 `turn/start`：新 turn 的自动压缩发生在其 `turn/start` 之后；`turn/start` 时仍 active 的压缩只可能是缺失 end 的异常状态。更强的结论见 §2.5：start 与 end 之间没有任何 step/turn 事件和状态翻转。

### 2.5 事务边界：start / summary / end 的三条保证

适用 `dsh-compaction-basic` 的 `compactSurfaceRegion`（`DSH/packages/compaction/compaction-basic/src/region.ts:251-340`）。

**start → summary → end 保序。**

- `compaction/start` 在首个 await 之前同步 append（`region.ts:288`；首个 await 是 `:301` 的 `summarizeCompaction`）。
- 成功路径里，摘要返回后 `compaction/summary`、checkpoint `user/message`、`compaction/end` 在同一个同步栈里连续 append（`region.ts:313-315`；`commitCompactionBody` 的注释是 “without yielding”，`:726`），中间没有 await。
- `session/event` 是 commit 之后按 seq 的同步广播，监听器异常被隔离、不影响 append（`DSH/packages/core/session-store/src/index.ts:481-505`）。单个同步观察者看到的顺序恒为 start → summary → end；失败路径是 start → `end { error }`，没有 summary。

**有 start 不保证有 end；代码保证的是最多一次 end 尝试。**

- 成功：一条 end（`region.ts:315`）。
- 提交之前的任何失败（摘要失败、选中范围变化、取消）：catch 里补一条 `compaction/end { error }`（`:320-326`）。
- 没有 end 的三种情况，都是异常级：
  1. 第一条 end 自己 append 失败。`closing` 在 append 之前已置位（`:314`），catch 里不再补写（`:320-326`）；JSDoc 原话 “a failed close deliberately leaves the unmatched start detectable”（`:238-241`）。这时 summary 可能已经写入。
  2. catch 里补的 `end { error }` 也 append 失败。
  3. 进程在 start 之后、end 之前退出。
- `session.append` 会抛的条件（`DSH/packages/core/session-store/src/index.ts:461-474,482,490-491`）：不在 SessionStore 里、`session/created` 未完成、发布期间重入、surface/格式校验不过、`log.push`/`data.append` 失败。
- 没有加载期修复：没有任何代码给未配对的 start 补 end（v0→v1 迁移只改写旧事件类型）。
- 未配对 start 的后果：`inspectCompactionEntryState`（`region.ts:827-860`）把它当作仍然持有的压缩锁，之后的压缩在 `assertCompactionInactive`（`:386-399`）抛 busy，直到出现更晚的 `session/end-seed`。它不拦 turn：`dsh-agent-loop` 里没有压缩锁检查。

**start 与 end 之间不会有 step/turn 事件，也不会有状态翻转。**

- 写入方唯一。`turn/start`、`step/start`、`step/end`、`turn/end` 只在 `turn()` 里 append（`DSH/packages/core/agent-loop/src/agent.ts:329,353,380,415`）；`agent/status` 只由 `setPhase` 发（`:164`），调用点只有四处：进 maintenance（`:215`）、maintenance 回 idle（`:221`）、`idle → running`（`:251`，`wakeDriver`）、`running → idle`（`:285`，`kick` 的 finally）。
- 压缩入口都在 driver 的 await 链上，压缩挂起时循环停在 await 上：

  | 入口 | 位置 | 所在的边界 |
  |---|---|---|
  | 手动 `/compact` | `compactNow` → `runMaintenance(job)`（`agent.ts:206-227`） | 进入要求 idle（`:207`）；maintenance 期间 `wakeDriver` 只锁存唤醒、不启动 driver（`:239-248`）；回 idle（`:221`）与随后的唤醒（`:223`）都在 `await job()` 之后 |
  | `agent/pre-step` | `preStep()` 的 waterfall（`:303-313`），被 `turn()` await（`:340`） | `turn/start` 之后、`step/start`（`:353`）之前 |
  | `agent/request` | hook 已 `@deprecated` 且无压缩入口；waterfall 在 `prepareRequest()`（`:634-637`），被 `step()` await（`:437`） | `step/start` 之后、`user/message` 与模型请求之前 |
  | `agent/request-finish` | `step()` 的 waterfall（`:496-510`）；压缩监听见 `DSH/packages/compaction/compaction-basic/src/index.ts:241-295` | 失败尝试的 `assistant/attempt` 之后、重试之前；未失败尝试的 `assistant/message` 在监听器返回后才记录 |

- 中断不破坏：`cancel()` 只是 abort signal；`compactSurfaceRegion` 先补 `end { error }` 再抛出，钩子返回后循环才继续走 `step/end`、`turn/end`、idle。摘要器即使不响应 abort，循环也只是继续等。
- 连续压缩：`compactPressure` 每次调用只做一对完整的 start → summary → end（`DSH/packages/compaction/compaction-basic/src/index.ts:418-494`，仍有残余压力时抛错）；跨 step 的重复压缩由 `compactIfNeeded` 的 `maxPressureFailures` 连续失败计数约束（`:355-395`），达到上限后该步只做模型无关的 prune。`compaction/prune` 在摘要范围选择之前单独写入（`:448-451`、`:365-366`），不在任何 start 与 end 之间。
- 例外：不由 driver 写入的事件（如后台任务的 `job/settled`）仍可能落在 start 与 end 之间；end 没写出来的崩溃级路径下，后续边界事件会跟在孤立的 start 之后。

### 2.6 工具结果修剪：`compaction/prune` 与替换 `tool/result`

> 本节代码行按 dsh-v0.4.0-alpha.1 版本代码标注。

`dsh-compaction-tool-result-pruner`（默认 `thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024`，`DSH/packages/compaction/compaction-tool-result-pruner/src/config.ts:10-14`）在**自动压力压缩达标之后、选择摘要范围之前**运行。dsh-imi 的 profile 里，base 层的 `tool-result-pruner` 行（`DSH/packages/bundle/base/cordis.patch.yml:465-472`）被本仓库的 `cordis.patch.yml:82-83` 禁用，实际挂载的是 standard preset 的同名行（`DSH/packages/bundle/sdk-preset/presets/standard.patch.yml:83-89`，配置值相同）。手动 `/compact`（`compactNow`，`DSH/packages/compaction/compaction-basic/src/index.ts:541-596`）不调用它。

**触发点**

- `compactPressure`（`DSH/packages/compaction/compaction-basic/src/index.ts:418-494`）：先量压力，`totalTokens >= thresholdTokens`（`:445`）才调用 `pruneSession`（`:448-451`），随后重量一次；降到阈值以下即返回 `null`，不再做摘要（`:452-453`）。
- 另一处入口是 context-overflow 恢复（`DSH/packages/compaction/compaction-basic/src/index.ts:365-366`）。
- 阈值 = `Math.floor(Math.min(contextWindow × thresholdRatio, pressureBudgetTokens))`（`resolveCompactSpec`，`DSH/packages/compaction/compaction-basic/src/config.ts:252-255`；`pressureBudgetTokens = contextWindow − reservedCompletionTokens − headroomTokens`，`:242-243`），`thresholdRatio` 默认 0.8（`:21`）、`headroomTokens` 默认 65 536（`:102`）。`reservedCompletionTokens` 是**会话当前路由请求的输出预留**：`header.config.maxTokens`（EpochHeader 的 LlmCallConfig）缺省时回落 `ctx.llm.resolveModelInfo` 的 `defaultMaxTokens`，再缺省为 0（`DSH/packages/compaction/compaction-basic/src/index.ts:86-88,443`）；compaction-basic 自己的 `maxTokens`（默认 = headroomTokens）只作摘要请求上限，与本阈值无关。
- 压力基准取最近一条带 `usage` 的 `assistant/message`：L4 里把 `usage.inputTokens` 放在带工具调用的那条响应上，同一个 turn 下一个 step 的 pre-step 就会触发；run idle 之后的新 turn 也能触发。

**写入形状**（`pruneSession`，`DSH/packages/compaction/compaction-tool-result-pruner/src/index.ts:142-190`）

扫描当前表层全部 `tool/result` 节点，对文本超过阈值的每一条，同步连续 append 两条事件：

1. `compaction/prune` `{ shadowedRange: { start, end }, shadowedSeqs, shadowedTokenCount }`（`:166-170`）：给被替换节点记账的“影子价格”，纯消费者直接减掉它，不需要逐节点状态。它自身是 log-only。
2. `tool/result`（`:171-177`）：`data` 原样复制被替换的事件——`turn`、`step`、`message.source.callId`、error、meta 都不变——只有 `message.content` 换成“头部 + `\n\n[... tool result middle pruned ...]\n\n` + 尾部”。append 选项是 `surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }` 与 `sourceEventSeqs: [seq]`。

```text
{"type":"compaction/prune","seq":32,"data":{"shadowedRange":{"start":22,"end":22},"shadowedSeqs":[22],"shadowedTokenCount":…}}
{"type":"tool/result","seq":33,"surfaceOp":{"op":"replace","startSeq":22,"endSeq":22},"sourceEventSeqs":[22],
 "data":{"turn":1,"step":1,"message":{"source":{"callId":"c1"},"content":[…修剪后的文本…]}}}
```

**它是模型侧的替换副本，不是新的工具结果。** 原始结果留在只追加的日志里，替换只改变模型看到的表层；`sourceEventSeqs` 指回被替换的事件，回放可以找回原文。

**与正常结果的区别只在 `surfaceOp`。** 正常结果由 agent loop 的恢复路径（`DSH/packages/core/agent-loop/src/agent.ts:366-373`）或批量工具（`DSH/packages/core/tools/src/batch.ts:247-272`）以 `surfaceOp: 'append'` 追加，同样带 `sourceEventSeqs`（指向 `tool/call`）。判别替换副本只能看 `surfaceOp.op === 'replace'`。这两个字段都在事件信封上，与 `type`、`data` 平级，`session/event` 监听器原样收到。dsh-v0.4.0-alpha.1 里用 `replace` 追加 `tool/result` 的只有 pruner 一处。

**L4 实测**（旧版公式；3 个 9005 字符的 bash 结果，工具调用的响应带 `usage.inputTokens: 110000`）：`step/end`（seq 31）之后连续出现 3 组 `compaction/prune` + 替换 `tool/result`（seq 32–37），然后才是下一个 `step/start`（seq 38）。本次修剪后没有再进入摘要压缩，没有 `compaction/start`。范例：`tests/l4/output-prune-replace.test.ts`。

替换副本的 turn/step 属于已经结束的 step，callId 对应的调用也早已结清，形状上与“所属 step 已结束才到达的结果”相同。dsh-imi 对它的处理见 [输出流控设计](../design/output-flow.md) §8 假设 5。

---

## 3. inbox 通知

`DSH/packages/core/agent-loop/README.zh.md:48`：

- 普通删除（含取消）带 `outcome: 'canceled'`，并发出 `agent/inbox/discarded { message }`。
- 领取（claim）是不带 outcome 的纯删除，并发出 `agent/inbox/claimed`。
- 插入发出 `agent/inbox/inserted { message }`。
- claim 后如果 pre-step 拒绝或重写导致该消息没有写成 `user/message`，不会再发 `discarded`：拒绝会直接结束 turn（`blocked`，没有 step），重写则由消费 step 的 A 创建或 `turn/end` 按丢失清理。`agent/inbox/claimed` 的 docstring 写明 “neither discarded nor re-emitted as a user/message”（`DSH/packages/core/agent/src/runtime-types.ts:385-394`、`DSH/packages/core/agent-loop/src/agent.ts:341-344`）。
- 消费者要移除消息时，应使用 claimed/discarded 通知，而不是依赖 splice 前的 `session/event` 投影。

payload 见 `DSH/packages/core/agent/src/runtime-types.ts:394,402`：

```ts
'agent/inbox/claimed'({ agent, message, turn })
'agent/inbox/discarded'({ agent, message })
```

发射点见 `DSH/packages/core/agent-loop/src/inbox.ts:205`（claimed）和 `:311`（discarded）。

行为细节（按 dsh-v0.4.0-alpha.1 核验）：

  - `Agent.inbox` 是公开的持久待办访问面（`DSH/packages/core/agent/src/runtime-types.ts:234`）；
    `Inbox.remove(messageId)` 删除一条仍在待办的消息并返回它是否仍在待办
    （`DSH/packages/core/agent-loop/src/inbox.ts:245-250`），经 splice 同步 emit `agent/inbox/discarded`。
  - step 出错：catch 里 `inbox.returnClaims()` 把本 step 已领取的消息退回 `next-turn`，
    再 append `turn/end error`；异常传出 `turn()`，`kick` 的 finally 置 idle，`wakeRequested`
    为 false 时不重新唤醒（`agent.ts:403-411`、`:276-289`）。未被领取的消息因此留在 inbox，
    直到下一次唤醒。
  - pre-step 拒绝：`turnEnds = blocked; return false`，不走 `returnClaims`；已领取的消息
    不退回，未领取的留在 inbox，同样 idle（`agent.ts:341-344`）。
  - 运行中的 driver 收到 `steer` 不会 latch：`wakeDriver` 只在 maintenance 或已 abort 时
    置 `wakeRequested`（`agent.ts:237-248`）。
  - 用户 `cancel()`（不带 `keepInbox`）清空 inbox 并把 `wakeRequested` 置 false；abort 之后
    到达的 waking 消息改投 `next-turn` 并 latch，收尾时重新唤醒（`agent.ts:194-204`、
    `:283-288`）。

批量删除的同步性：

- `Inbox.clear()` 先置 `claimDiscarded = true`，再 `splice('next-step')`、`splice('next-turn')`（`DSH/packages/core/agent-loop/src/inbox.ts:189-193`）。
- `splice` 走 `mutate`：append `agent/inbox/spliced`（`inbox.ts:309`）后，对本次 removed 逐条同步 `dispatch.emit('agent/inbox/discarded', { message })`（`inbox.ts:311`）。
- `claim()` 在末尾同样用同步 `for` 发 `agent/inbox/claimed`（`inbox.ts:201-207`）。
- `dispatch.emit` 对已注册 listener 做同步 `for` 调用（`DSH/packages/core/agent/src/dispatch.ts:104-121`）；`agent.cancel()` 调 `inbox.clear()`（`DSH/packages/core/agent-loop/src/agent.ts:194-204`）。
- 因此一次同步 `cancel()/clear()` 触发的多条 `agent/inbox/discarded` 都落在同一同步栈；若调用方在逐条丢弃之间 `await`，该性质不成立。

## 4. agent/error

`DSH/packages/core/agent/src/runtime-types.ts:499`：

```ts
'agent/error'({ agent, turn, step, error })
```

它与 `turn/end.reason.kind === 'error'` 不是同一个事件；两者可能描述同一个 `turn/step` 的失败。

## 5. 证据

| 事实 | 位置 |
|---|---|
| compaction 事件 payload | `DSH/packages/compaction/compaction/src/types.ts:30-113` |
| 成功压缩顺序 | `DSH/packages/compaction/compaction/README.zh.md:95` |
| 压缩锁/失败闭合 | `DSH/packages/compaction/compaction/README.zh.md:73` |
| 手动压缩 idle task | `DSH/packages/compaction/compaction/src/index.ts:137-146` |
| 自动压缩钩子（pre-step/request-finish） | `DSH/packages/compaction/compaction-basic/src/index.ts:182-295` |
| `runMaintenance` 保持 idle | `DSH/packages/core/agent/src/runtime-types.ts:259-267` |
| maintenance 期间锁存唤醒 | `DSH/packages/core/agent-loop/src/agent.ts:206-227,237-259`；状态映射 `:154-166` |
| claim 后 reject/rewrite 无 discarded | `DSH/packages/core/agent/src/runtime-types.ts:385-394`；`DSH/packages/core/agent-loop/src/agent.ts:341-344` |
| `compact-checkpoint` source | `DSH/packages/compaction/compaction/src/checkpoint.ts:23-32` |
| `compact-checkpoint` 构造 | `DSH/packages/compaction/compaction-basic/src/region.ts:636` |
| inbox claimed/discarded | `DSH/packages/core/agent-loop/README.zh.md:48`；`DSH/packages/core/agent/src/runtime-types.ts:394,402`；`DSH/packages/core/agent-loop/src/inbox.ts:205,311` |
| agent/error payload | `DSH/packages/core/agent/src/runtime-types.ts:499` |
| start 同步 append、summary/end 同步栈连续写入 | `DSH/packages/compaction/compaction-basic/src/region.ts:288,313-315,726-768` |
| `session/event` 同步广播、监听器隔离、append 抛错条件 | `DSH/packages/core/session-store/src/index.ts:461-474,481-505` |
| end 至多一次尝试、未配对 start 锁压缩 | `DSH/packages/compaction/compaction-basic/src/region.ts:314,320-326,386-399,827-860` |
| step/turn/status 写入方唯一 | `DSH/packages/core/agent-loop/src/agent.ts:164,215,221,251,285,329,353,380,415` |
| 压缩入口在 await 链上、失败计数 | `DSH/packages/core/agent-loop/src/agent.ts:206-227,303-313,340,496-510,634-637`；`DSH/packages/compaction/compaction-basic/src/index.ts:355-395,418-494` |
| summary 时刻 ctx 投影不变、替换在 checkpoint 生效 | `DSH/packages/llm/token-meter/src/surface-projection.ts:54-74`；`DSH/packages/llm/token-meter/src/usage-projection.ts:151-213` |
| 工具结果修剪的触发点与阈值（§2.6） | `DSH/packages/compaction/compaction-basic/src/index.ts:365-366,418-494`；`DSH/packages/compaction/compaction-basic/src/config.ts:21,252-255` |
| `compaction/prune` + 替换 `tool/result` 的写入形状（§2.6） | `DSH/packages/compaction/compaction-tool-result-pruner/src/index.ts:142-190`；`DSH/packages/compaction/compaction-tool-result-pruner/src/config.ts:10-14` |
| 正常结果以 `'append'` 追加、同样带 `sourceEventSeqs`（§2.6） | `DSH/packages/core/agent-loop/src/agent.ts:366-373`；`DSH/packages/core/tools/src/batch.ts:247-272` |

---

## 6. 版本沿革

> 本节只记自 dsh-v0.2.2-rc.5 至 dsh-v0.4.0-alpha.1 的语义变化；行号对应 tag checkout。

### 6.1 实质变化

- **`agent/request` 不再是自动压缩入口：自 dsh-v0.3.0-rc.2。** git 佐证：dsh-v0.2.2-rc.5 的 `compaction-basic`
  注册 `agent/pre-step`、`agent/status`、`agent/request`、`agent/request-error` 四个钩子，dsh-v0.3.0-rc.2 起移除
  `agent/request`，hook 自该版标 `@deprecated`（`DSH/packages/core/agent/src/runtime-types.ts:424-439`）。
  对 §2.5 的影响：入口集合变小，结论更强。
- **`Session.append` 与 `session/event` 广播搬到 `dsh-session-store`：自 dsh-v0.3.0-rc.2。**
  语义不变：五类抛错条件都在（`DSH/packages/core/session-store/src/index.ts:461-474,482,490-491`）；
  广播仍是 push 之后同步逐监听器调用、异常隔离到 `logger.warn`（`:481-505`、`:62-80`）；
  细节：监听器快照改为 push 前收集（`:489`）。
- **`agent/request-error` 移除，`agent/request-finish` 取代：自 dsh-v0.4.0-alpha.1。** git tag 佐证：dsh-v0.3.0-rc.5
  及更早的 tag 仍是 `agent/request-error`（compaction-basic 照常监听），`agent/request-finish` 仅出现在 dsh-v0.4.0-alpha.1；
  upgrade-guide 以 v0.3.0-rc.4 条目归档（`DSH/docs/upgrade-guide/v0.3.0-rc.4/agent-request-finish-event/guide.zh.md`）。
  compaction-basic 的 overflow 恢复随之迁移，并**新增 max-tokens 截断补救重试**（输出被截的回复在
  `beforeResend` 里压缩后重发，`DSH/packages/compaction/compaction-basic/src/index.ts:241-295`）。
- **`compactPressure` 的 `compactionRetries` 重试循环移除：自 dsh-v0.4.0-alpha.1**（commit
  `582899bf95`）。每次调用只做一对 start → summary → end；跨 step 的重复压缩改由
  `compactIfNeeded` 的 `maxPressureFailures` 连续失败计数约束。
- **摘要请求输出预算与失败暂停：自 dsh-v0.4.0-alpha.1**（commit `3f03f5f5c2`；首个包含 tag 即
  dsh-v0.4.0-alpha.1）：
  摘要请求发出前先估输入，输出上限取 `min(maxTokens, room − min(32768, room ÷ 4))`，低于 `minSummaryTokens`
  （默认 `min(16384, maxTokens)`）不发出；放不下先裁工具结果中段（`summaryToolResultLimits` 默认 2048/1536/448）
  再整条省略（`maxSummaryOmissions` 默认 3）；步骤边界连续失败 `maxPressureFailures`（默认 3）次后同模型暂停摘要。
  此 `maxTokens` 是 compaction-basic 自己的摘要上限（默认 = headroomTokens），与阈值公式里会话路由请求的
  `reservedCompletionTokens` 是两回事。
- **空 seed 不再追加 `session/end-seed`（dsh-v0.3.0-rc.2 事实）** 对 §2.5「直到出现更晚的 `session/end-seed`」**无影响**：
  解锁条件本身没变（`DSH/packages/compaction/compaction-basic/src/region.ts:386-399`），`mode: 'restore'`
  （`ctx.agents.resume()`）仍在日志尾追加 end-seed（`DSH/packages/core/session-store/src/index.ts:278-280`），
  而空 seed 新会话 seq 0 的标记本来就不可能晚于任何 start。
- Cordis `ctx.emit()` 改抛 `AggregateError` 不影响本文：agent 通知（`DSH/packages/core/agent/src/dispatch.ts:104-121`）
  与 session 观察者（`DSH/packages/core/session-store/src/index.ts:62-80`）都绕过它自行隔离。

### 6.2 精度备注

- `turn/end` / `step/end` 另有一条非 driver 写入路径：restore 打开存储数据时 `interruptedTurnClosers`
  （`DSH/packages/core/session/src/repair.ts:209-211`）给中断尾部补 closer，由 `dsh-session-data-persisted`
  在 Session 存在前写入（`DSH/packages/session/session-data-persisted/src/index.ts:79-82`；只读模式仅留在内存，`:111`）；
  发生在 agent 启动前，不影响「start 与 end 之间无 step/turn 事件」。
- `inbox.clear()` 先置 `claimDiscarded = true`（`DSH/packages/core/agent-loop/src/inbox.ts:190`），随后的
  `returnClaims()`（`:164-166`）成为空操作；与 §3 的 cancel 条目一致。
- §2.2 的 `141k/128k → 140k/128k` 是 L4 实测数字，未按 dsh-v0.4.0-alpha.1 重测；机制部分（§2.2 证据）成立。
