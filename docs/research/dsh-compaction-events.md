# DSH 压缩、inbox 通知与错误事件

> 适用范围：本机 `@deepseek-ai/dsh@0.2.2-rc.5`，session format v4。
> 本文只记录 DSH 行为事实，dsh-imi 的展示取舍写在
> [输出流控需求](../requirements/output-flow.md)、[状态显示与转变时序](../requirements/status-flow.md) 和 [输出状态机设计](../design/output-flow.md)。

## 1. 结论

- `compaction/start`、`compaction/summary`、`compaction/end`、`compaction/prune` 都是 **log-only** session 事件；它们不携带 `surfaceOp`，不直接进入模型表层。
- 一次成功的摘要压缩在日志里的顺序是：
  `compaction/start` → `compaction/summary` → 一条承载摘要的 `user/message`（source `compact-checkpoint`）→ `compaction/end`。
- `compaction/summary` 本身带 `summary: ContentBlock[]`；表层替换由紧随其后的 `user/message` 完成。两者不能重复展示。
- `compaction/start.turn` 可以是 `null`：表示 turn 之间的独立手动压缩。手动 `/compact` 在 idle 维护任务里运行，public status 保持 `idle`，不产生 `running → idle`。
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
- 同一 `compactionId` 的 `compaction/summary` 最多一条：事务在 `compaction/start` 后只 append 一次 summary，且会话格式校验把重复 summary 判为 `compaction/summary repeats` 格式错误（`dsh-compaction-basic/src/region.ts:204-251`、`dsh-session-format-v0-to-v1/src/relationships.ts:295-300`）。消费端不需要去重状态。
- `compaction/prune` 是 log-only，不产生 `compaction/summary`；没有表层摘要可展示。

### 2.3 手动压缩与 idle

- `dsh-compaction/src/index.ts:142-151`：显式压缩会“synchronously start an idle task”，随后 append 一条独立的 `compaction/start`。
- `dsh-agent/src/runtime-types.ts:224-232`：`runMaintenance()` 在 true idle 阶段运行非 turn 维护任务；public status 保持 `idle`，不产生 `running → idle`。
- `dsh-agent-loop/src/agent.ts:204-225`：`runMaintenance()` 把 phase 设为 `maintenance`；`get status`（`:158-168`）把 maintenance 映射为 `idle`。`:226-252` 的 `wakeDriver()` 在 maintenance 期间不启动 driver，只把 `wakeRequested` 锁存；maintenance 结束后才重新 `wakeDriver()`，因此此时 `followup/steer` 写入 inbox 后，`running`/`turn/start` 要等压缩结束。
- 因此手动 `/compact` 的 `compaction/start.turn` 可以是 `null`，状态机不能依赖 `turn/start`/`turn/end` 来结束它。

### 2.4 自动压缩时机

- 自动压缩注册在 `agent/pre-step`、`agent/request` 和 `agent/request-error` 钩子里，await 完成后才继续（`dsh-compaction-basic/src/index.ts:151-250`）。
- 手动 `/compact` 的 `compactNow` 走 `agent.runMaintenance()`（idle，见 §2.3）。
- 因此 `compaction/start..end` 不会跨 `turn/start`：新 turn 的自动压缩发生在其 `turn/start` 之后；`turn/start` 时仍 active 的压缩只可能是缺失 end 的异常状态。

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
