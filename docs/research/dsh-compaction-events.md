# DSH 压缩、inbox 通知与错误事件

> 适用范围：本机 `@deepseek-ai/dsh@0.2.2-rc.5`，session format v4。
> **版本适用**：以下内容对 DSH 0.3.0-rc.1 也适用（2026-12-13 复核，session format 仍为 v4）。唯一的实质变化是
> **`agent/request` 不再是自动压缩入口**（§2.4 / §2.5 入口表已就地标注）；其余只是行号漂移或 `Session.append` 搬到
> `dsh-session-store`，只列在文末 [§6 版本差异](#6-版本差异030-rc1)。
> 本文只记录 DSH 行为事实，dsh-imi 的展示取舍写在
> [输出流控需求](../requirements/output-flow.md)、[状态显示与转变时序](../requirements/status-flow.md) 和 [输出状态机设计](../design/output-flow.md)。

## 1. 结论

- `compaction/start`、`compaction/summary`、`compaction/end`、`compaction/prune` 都是 **log-only** session 事件；它们不携带 `surfaceOp`，不直接进入模型表层。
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

`dsh-compaction/src/types.ts:21-75`：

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

`dsh-compaction/README.zh.md:95` 给出成功路径：

```text
compaction/start          // 仅日志，获取锁
compaction/summary        // 仅日志，记录摘要
user/message              // source=compact-checkpoint，表层替换
compaction/end            // 仅日志，释放锁
```

- 替换位于锁的起止范围内；`start` 与 `end` 之间崩溃会留下未匹配的 start。
- 失败路径是 `compaction/start` → `compaction/end { error }`，没有 `compaction/summary`。
- `compaction/summary` 后的 `user/message` 使用 `compactCheckpointSource`，`source.kind === 'compact-checkpoint'`；证据：`dsh-compaction/src/checkpoint.ts:30-50`、`dsh-compaction-basic/src/region.ts:412`。
- 同一 `compactionId` 的 `compaction/summary` 最多一条：事务在 `compaction/start` 后只 append 一次 summary，且会话格式校验把重复 summary 判为 `compaction/summary repeats` 格式错误（`dsh-compaction-basic/src/region.ts:210-251`、`dsh-session-format-v0-to-v1/src/relationships.ts:295-300`）。消费端不需要去重状态。
- `compaction/prune` 是 log-only，不产生 `compaction/summary`；没有表层摘要可展示。
- 上下文占用投影在 `compaction/summary` 时刻不变。summary 只为紧随其后的替换“记价”：`foldSurfaceProjection` 对它返回 `deltaTokens: 0` 并布防 claim，表层 token 总量要到 checkpoint `user/message`（`surfaceOp: replace`）消费 claim 时才减少；`projectedTokens = pressureTokens + surfaceTokens - sampledSurfaceTokens`。所以要在压缩气泡里显示压缩后的占用，必须到 `compaction/end` 再读。证据：`dsh-token-meter/src/surface-projection.ts:64-93`、`dsh-token-meter/src/usage-projection.ts:167-213`。实测（L4 真实 DSH，手动 `/compact`）：压缩前 footer 与 K_start 都是 `141k/128k`，`compaction/end` 时读到的是 `140k/128k`。

### 2.3 手动压缩与 idle

- `dsh-compaction/src/index.ts:142-151`：显式压缩会“synchronously start an idle task”，随后 append 一条独立的 `compaction/start`。
- `dsh-agent/src/runtime-types.ts:224-232`：`runMaintenance()` 在 true idle 阶段运行非 turn 维护任务；public status 保持 `idle`，不产生 `running → idle`。
- `dsh-agent-loop/src/agent.ts:204-225`：`runMaintenance()` 把 phase 设为 `maintenance`；`get status`（`:158-168`）把 maintenance 映射为 `idle`。`:226-252` 的 `wakeDriver()` 在 maintenance 期间不启动 driver，只把 `wakeRequested` 锁存；maintenance 结束后才重新 `wakeDriver()`，因此此时 `followup/steer` 写入 inbox 后，`running`/`turn/start` 要等压缩结束。
- 因此手动 `/compact` 的 `compaction/start.turn` 可以是 `null`，状态机不能依赖 `turn/start`/`turn/end` 来结束它。

### 2.4 自动压缩时机

- 自动压缩注册在 `agent/pre-step`、`agent/request` 和 `agent/request-error` 钩子里，await 完成后才继续（`dsh-compaction-basic/src/index.ts:151-250`）。
   0.3.0-rc.1 起 `compaction-basic` 只挂 `agent/pre-step`（`:191-228`）与 `agent/request-error`（`:240-284`），`agent/request` hook 仍在但已 `@deprecated`（`dsh-agent/src/runtime-types.ts:363-374`）；旁证 `dsh-compaction-basic/README.zh.md:121`「模型切换检查在 `agent/pre-step` listener 内运行…因此不需要 `agent/request` listener」。
- 手动 `/compact` 的 `compactNow` 走 `agent.runMaintenance()`（idle，见 §2.3）。
- 因此 `compaction/start..end` 不会跨 `turn/start`：新 turn 的自动压缩发生在其 `turn/start` 之后；`turn/start` 时仍 active 的压缩只可能是缺失 end 的异常状态。更强的结论见 §2.5：start 与 end 之间没有任何 step/turn 事件和状态翻转。

### 2.5 事务边界：start / summary / end 的三条保证

适用 `dsh-compaction-basic` 的 `compactSurfaceRegion`（`src/region.ts:173-276`）。

**start → summary → end 保序。**

- `compaction/start` 在首个 await 之前同步 append（`region.ts:210`；首个 await 是 `:223` 的 `summarizeCompaction`）。
- 成功路径里，摘要返回后 `compaction/summary`、checkpoint `user/message`、`compaction/end` 在同一个同步栈里连续 append（`region.ts:235-237`；`commitCompactionBody` 的注释是 “without yielding”），中间没有 await。
- `session/event` 是 commit 之后按 seq 的同步广播，监听器异常被隔离、不影响 append（`dsh-session/src/index.ts:972-985`）。单个同步观察者看到的顺序恒为 start → summary → end；失败路径是 start → `end { error }`，没有 summary。

**有 start 不保证有 end；代码保证的是最多一次 end 尝试。**

- 成功：一条 end（`region.ts:237`）。
- 提交之前的任何失败（摘要失败、选中范围变化、取消）：catch 里补一条 `compaction/end { error }`（`:245`）。
- 没有 end 的三种情况，都是异常级：
  1. 第一条 end 自己 append 失败。`closing` 在 append 之前已置位（`:236`），catch 里不再补写（`:242-250`）；注释原话 “a failed close deliberately leaves the unmatched start detectable”。这时 summary 可能已经写入。
  2. catch 里补的 `end { error }` 也 append 失败。
  3. 进程在 start 之后、end 之前退出。
- `session.append` 会抛的条件（`dsh-session/src/index.ts:952-985`）：不在 SessionStore 里、`session/created` 未完成、发布期间重入、surface/格式校验不过、`log.push` 失败。
- 没有加载期修复：没有任何代码给未配对的 start 补 end（v0→v1 迁移只改写旧事件类型）。
- 未配对 start 的后果：`inspectCompactionEntryState`（`region.ts:566-600`）把它当作仍然持有的压缩锁，之后的压缩在 `assertCompactionInactive`（`:308-320`）抛 busy，直到出现更晚的 `session/end-seed`。它不拦 turn：`dsh-agent-loop` 里没有压缩锁检查。

**start 与 end 之间不会有 step/turn 事件，也不会有状态翻转。**

- 写入方唯一。`turn/start`、`step/start`、`step/end`、`turn/end` 只在 `turn()` 里 append（`dsh-agent-loop/src/agent.ts:342,367,394,428`）；`agent/status` 只由 `setPhase` 发（`:167`），调用点只有四处：进 maintenance（`:213`）、maintenance 回 idle（`:219`）、`idle → running`（`:249`，`wakeDriver`）、`running → idle`（`:283`，`kick` 的 finally）。
- 压缩入口都在 driver 的 await 链上，压缩挂起时循环停在 await 上：

  | 入口 | 位置 | 所在的边界 |
  |---|---|---|
  | 手动 `/compact` | `compactNow` → `runMaintenance(job)`（`agent.ts:204-225`） | 进入要求 idle（`:205`）；maintenance 期间 `wakeDriver` 只锁存唤醒、不启动 driver（`:237-246`）；回 idle（`:219`）与随后的唤醒（`:221`）都在 `await job()` 之后 |
  | `agent/pre-step` | `preStep()` 的 waterfall（`:302`），被 `turn()` await（`:353`） | `turn/start` 之后、`step/start`（`:367`）之前 |
  | `agent/request` | `prepareRequest()` 的 waterfall（`:636`），被 `step()` await（`:451`）。**0.3.0-rc.1 已无压缩入口**（hook 在 `:612-615`，被 `step()` await 于 `:432`） | `step/start` 之后、`user/message` 与模型请求之前 |
  | `agent/request-error` | `step()` 的 waterfall（`:554`） | 失败的 `assistant/attempt` 之后、重试之前 |

- 中断不破坏：`cancel()` 只是 abort signal；`compactSurfaceRegion` 先补 `end { error }` 再抛出，钩子返回后循环才继续走 `step/end`、`turn/end`、idle。摘要器即使不响应 abort，循环也只是继续等。
- 连续压缩：`compactPressure` 的重试循环（`dsh-compaction-basic/src/index.ts:353-365`）每轮是一对完整的 start → summary → end；`compaction/prune` 在 `compactRegion` 之前单独写入（`:303-307`、`:346-349`），不在任何 start 与 end 之间。
- 例外：不由 driver 写入的事件（如后台任务的 `job/settled`）仍可能落在 start 与 end 之间；end 没写出来的崩溃级路径下，后续边界事件会跟在孤立的 start 之后。

## 3. inbox 通知

`dsh-agent-loop/README.zh.md:71`：

- 普通删除（含取消）带 `outcome: 'canceled'`，并发出 `agent/inbox/discarded { message }`。
- 领取（claim）是不带 outcome 的纯删除，并发出 `agent/inbox/claimed`。
- 插入发出 `agent/inbox/inserted { message }`。
- claim 后如果 pre-step 拒绝或重写导致该消息没有写成 `user/message`，不会再发 `discarded`：拒绝会直接结束 turn（`blocked`，没有 step），重写则由消费 step 的 A 创建或 `turn/end` 按丢失清理。`agent/inbox/claimed` 的 docstring 写明 “neither discarded nor re-emitted as a user/message”（`dsh-agent/src/runtime-types.ts:320-333`、`dsh-agent-loop/src/agent.ts:349-357`）。
- 消费者要移除消息时，应使用 claimed/discarded 通知，而不是依赖 splice 前的 `session/event` 投影。

payload 见 `dsh-agent/src/runtime-types.ts:329,337`：

```ts
'agent/inbox/claimed'({ agent, message, turn })
'agent/inbox/discarded'({ agent, message })
```

发射点见 `dsh-agent-loop/src/inbox.ts:111`（claimed）和 `:225`（discarded）。

- 2026-12-13 按已安装的 0.3.0-rc.1 复核（上文行号对应 0.2.2-rc.5；下列为 0.3.0-rc.1）：
  - `Agent.inbox` 是公开的持久待办访问面（`dsh-agent/src/runtime-types.ts:198-199`）；
    `Inbox.remove(messageId)` 删除一条仍在待办的消息并返回它是否仍在待办
    （`dsh-agent-loop/src/inbox.ts:240-250`），经 splice 同步 emit `agent/inbox/discarded`。
  - step 出错：catch 里 `inbox.returnClaims()` 把本 step 已领取的消息退回 `next-turn`，
    再 append `turn/end error`；异常传出 `turn()`，`kick` 的 finally 置 idle，`wakeRequested`
    为 false 时不重新唤醒（`agent.ts:271-284`、`:385-421`）。未被领取的消息因此留在 inbox，
    直到下一次唤醒。
  - pre-step 拒绝：`turnEnds = blocked; return false`，不走 `returnClaims`；已领取的消息
    不退回，未领取的留在 inbox，同样 idle（`agent.ts:336-339`）。
  - 运行中的 driver 收到 `steer` 不会 latch：`wakeDriver` 只在 maintenance 或已 abort 时
    置 `wakeRequested`（`agent.ts:232-243`）。
  - 用户 `cancel()`（不带 `keepInbox`）清空 inbox 并把 `wakeRequested` 置 false；abort 之后
    到达的 waking 消息改投 `next-turn` 并 latch，收尾时重新唤醒（`agent.ts:168-199`、
    `:276-282`）。

批量删除的同步性：

- `Inbox.clear()` 先 `splice('next-step')` 再 `splice('next-turn')`（`dsh-agent-loop/src/inbox.ts:97-99`）。
- `splice` 走 `mutate`：append `agent/inbox/spliced` 后，对本次 removed 逐条同步 `dispatch.emit('agent/inbox/discarded', { message })`（`inbox.ts:186-225`）。
- `claim()` 在末尾同样用同步 `for` 发 `agent/inbox/claimed`（`inbox.ts:108-112`）。
- `dispatch.emit` 对已注册 listener 做同步 `for` 调用（`dsh-agent/src/dispatch.ts:120-135`）；`agent.cancel()` 调 `inbox.clear()`（`dsh-agent-loop/src/agent.ts:192-194`）。
- 因此一次同步 `cancel()/clear()` 触发的多条 `agent/inbox/discarded` 都落在同一同步栈；若调用方在逐条丢弃之间 `await`，该性质不成立。

## 4. agent/error

`dsh-agent/src/runtime-types.ts:430`：

```ts
'agent/error'({ agent, turn, step, error })
```

它与 `turn/end.reason.kind === 'error'` 不是同一个事件；两者可能描述同一个 `turn/step` 的失败。

## 5. 证据

| 事实 | 位置 |
|---|---|
| compaction 事件 payload | `dsh-compaction/src/types.ts:21-75` |
| 成功压缩顺序 | `dsh-compaction/README.zh.md:95` |
| 压缩锁/失败闭合 | `dsh-compaction/README.zh.md:73` |
| 手动压缩 idle task | `dsh-compaction/src/index.ts:142-151` |
| 自动压缩钩子（pre-step/request/request-error） | `dsh-compaction-basic/src/index.ts:151-250` |
| `runMaintenance` 保持 idle | `dsh-agent/src/runtime-types.ts:224-232` |
| maintenance 期间锁存唤醒 | `dsh-agent-loop/src/agent.ts:204-225,226-252`；状态映射 `:158-168` |
| claim 后 reject/rewrite 无 discarded | `dsh-agent/src/runtime-types.ts:320-333`；`dsh-agent-loop/src/agent.ts:349-357` |
| `compact-checkpoint` source | `dsh-compaction/src/checkpoint.ts:30-50` |
| `compact-checkpoint` 构造 | `dsh-compaction-basic/src/region.ts:412` |
| inbox claimed/discarded | `dsh-agent-loop/README.zh.md:71`；`dsh-agent/src/runtime-types.ts:329,337`；`dsh-agent-loop/src/inbox.ts:111,225` |
| agent/error payload | `dsh-agent/src/runtime-types.ts:430` |
| start 同步 append、summary/end 同步栈连续写入 | `dsh-compaction-basic/src/region.ts:210,221-251,471-522` |
| `session/event` 同步广播、监听器隔离、append 抛错条件 | `dsh-session/src/index.ts:952-985` |
| end 至多一次尝试、未配对 start 锁压缩 | `dsh-compaction-basic/src/region.ts:236-250,308-320,566-600` |
| step/turn/status 写入方唯一 | `dsh-agent-loop/src/agent.ts:167,213,219,249,283,342,367,394,428` |
| 压缩入口在 await 链上、重试循环 | `dsh-agent-loop/src/agent.ts:204-225,302,353,451,554,636`；`dsh-compaction-basic/src/index.ts:303-307,346-365` |
| summary 时刻 ctx 投影不变、替换在 checkpoint 生效 | `dsh-token-meter/src/surface-projection.ts:64-93`；`dsh-token-meter/src/usage-projection.ts:167-213` |

---

## 6. 版本差异（0.3.0-rc.1）

> 第 1-5 节除 §2.4 / §2.5 的 `agent/request` 入口外全部成立；本节只列有实质变化或搬家的条目，
> 其余行号漂移见 §6.3 对照表，正文不重写。

### 6.1 实质变化

- **`agent/request` 不再是自动压缩入口。** `dsh-compaction-basic/src/index.ts:181-285`（`_registerAutomaticCompaction`）只注册
  `agent/pre-step`（`:191-228`：`:202` 模型切换压力，`:217` 步前压力）和 `agent/request-error`（`:240-284`：`:255` `compactIfNeeded(agent, 'context-overflow', …)`）；
  `agent/status`（`:229`）与 `session/event`（`:234`）监听只重试计数。全仓 `ctx.on('agent/request')` 只剩 `dsh-timeline`。
  对 §2.5 的影响：入口集合变小，结论更强；重试路径（`agent/request-error` 返回 retry → `agent.ts:545` `continue`）不经过 `agent/pre-step`，
  重试前只可能由 `agent/request-error` 监听器压缩（`dsh-agent-loop/README.zh.md:101`）。
- **`Session.append` 与 `session/event` 广播搬到 `dsh-session-store`**（v0.2.3-alpha.3 `session-store-package`）：
  `dsh-session-store/src/index.ts:367-380`（`append`）、`:461-473`（`publicationEntry` 重入保护）、`:481-501`（`commit`）、`:61-79`（`invokeContainedSessionObservers`）。
  语义不变：五类抛错条件都在（不在 SessionStore `:464`、`session/created` 未完成 `:467`、发布期重入 `:470`、载荷/surface 校验 `:201,482`、`log.push`/`data.append` 失败 `:490-491`）；
  广播仍是 push 之后同步逐监听器调用、异常隔离到 `logger.warn`；细节：监听器快照改为 push 前收集（`:487-489`）。
- **空 seed 不再追加 `session/end-seed`**（v0.2.3-alpha.3）对 §2.5「直到出现更晚的 `session/end-seed`」**无影响**：
  解锁条件本身没变（`dsh-compaction-basic/src/region.ts:314-316`），`mode: 'restore'`（`ctx.agents.resume()`）仍在日志尾追加 end-seed（`dsh-session-store/src/index.ts:279-280`），
  而空 seed 新会话 seq 0 的标记本来就不可能晚于任何 start。
- Cordis `ctx.emit()` 改抛 `AggregateError`（v0.2.3-alpha.3）不影响本文：agent 通知（`dsh-agent/src/dispatch.ts:120-137`）与 session 观察者都绕过它自行隔离。
- `dsh-agent-loop/README.zh.md` 整体重写：inbox 通知段从 `:71` 移到 `:48`，文字等价。

### 6.2 精度备注

- `turn/end` / `step/end` 另有一条非 driver 写入路径：restore 打开存储数据时 `interruptedTurnClosers`（`dsh-session/src/repair.ts:94-96`）给中断尾部补 closer，由 `dsh-session-data-persisted/src/index.ts:82-86` 在 Session 存在前写入；发生在 agent 启动前，不影响「start 与 end 之间无 step/turn 事件」。
- `inbox.clear()` 现在先置 `claimDiscarded = true`（`inbox.ts:190`），随后的 `returnClaims()`（`:164-166`）成为空操作；与 §3 复核段的 cancel 条目一致。
- §2.2 的 `141k/128k → 140k/128k` 是 0.2.2-rc.5 下的 L4 实测数字，新版未重跑；机制部分（§2.2 证据）成立。

### 6.3 行号漂移对照

| 文档位置 | 原引用 | 0.3.0-rc.1 |
|---|---|---|
| §2.1 payload | `dsh-compaction/src/types.ts:21-75` | `:24-89`（start `:24`、summary `:34-67`、end `:72`、prune `:82-89`） |
| §2.2 `compact-checkpoint` 构造 | `dsh-compaction-basic/src/region.ts:412` | `:418` |
| §2.2 `compaction/summary repeats` | `dsh-session-format-v0-to-v1/src/relationships.ts:295-300` | `:295-301`（判定 `:298`） |
| §2.2 ctx 投影 | `dsh-token-meter/src/surface-projection.ts:64-93` | `:64-96` |
| §2.2 事务只 append 一次 summary | `region.ts:210-251` | `:211-252` |
| §2.3 `runMaintenance` 约定 | `dsh-agent/src/runtime-types.ts:224-232` | `:223-232` |
| §2.3 `runMaintenance()` / `wakeDriver()` / 锁存 | `dsh-agent-loop/src/agent.ts:204-225,226-252,237-246` | `:201-222`、`:232-254`、`:234-243` |
| §2.3 状态映射 | `agent.ts:158-168` | `:154-166` |
| §2.5 `compactSurfaceRegion` | `region.ts:173-276` | `:174-277` |
| §2.5 start 同步 append / 首个 await / 同栈 / 成功 end / catch 补 end / `closing` 置位 | `region.ts:210,223,235-237,237,245,236` | `:211,224,236-238,238,246,237`（catch 不再补写 `:243-251`） |
| §2.5 `assertCompactionInactive` / `inspectCompactionEntryState` | `region.ts:308-320` / `:566-600` | `:309-321` / `:572-606` |
| §2.5 prune 先于 compactRegion / 重试循环 | `dsh-compaction-basic/src/index.ts:303-307,346-349,353-365` | `:333-337`、`:376-379`、`:383-395` |
| §2.5 `setPhase` 四个调用点 | `agent.ts:213,219,249,283`（`setPhase` `:167`） | `:210,216,246,280`（`setPhase` `:159-166`，发射 `:164`） |
| §2.5 turn/step append 点 | `agent.ts:342,367,394,428` | `:324,348,375,410` |
| §2.5 入口：`preStep` waterfall / `turn()` await / `request-error` / `agent/request` | `agent.ts:302,353,554,636,451` | `:298-308,335,530-540,612-615,432` |
| §3 README inbox 通知 | `dsh-agent-loop/README.zh.md:71` | `:48` |
| §3 claimed docstring / claim 后 reject | `runtime-types.ts:320-333` / `agent.ts:349-357` | `:319-329` / `:336-346`（reject `:336-339`，claim `:290`） |
| §3 claimed / discarded 发射点 | `inbox.ts:111,225` | `:205,311` |
| §3 `Inbox.clear()` / `claim()` / `splice`→`mutate` | `inbox.ts:97-99,108-112,186-225` | `:189-193`、`:201-207`、`:280-317`（append `:309`、discarded `:310-312`） |
| §3 `dispatch.emit` / `agent.cancel()` 调 `clear()` | `dispatch.ts:120-135` / `agent.ts:192-194` | `:120-137` / `:189-199`（调用 `:191`） |
| §5 start append / 同栈 / commit | `region.ts:210,221-251,471-522` | `:211,222-252,477-528`（"without yielding" 在 `:476`） |
| §5 append 与广播 | `dsh-session/src/index.ts:952-985,972-985` | `dsh-session-store/src/index.ts:367-380,461-501`（隔离 `:61-79`） |

完全未动：`dsh-compaction/README.zh.md:73,95`；`dsh-compaction/src/index.ts:142-151`；`dsh-compaction/src/checkpoint.ts:30-50`；
`dsh-token-meter/src/usage-projection.ts:167-213`；`dsh-agent/src/runtime-types.ts:329,337,430`。
