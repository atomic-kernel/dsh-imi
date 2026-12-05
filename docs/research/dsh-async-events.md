# DSH 异步消息：job、subagent 与 inbox

> 适用范围：本机 `@deepseek-ai/dsh@0.2.2-rc.5`，标准 `dsh-base` / `dsh-agent-loop` / `dsh-jobs` / `dsh-tool-jobs`。
> 本文只记录 DSH 行为事实；dsh-imi 的取舍写在 `docs/design/output-flow.md` 和 `docs/requirements/status-flow.md`。
> 核心 turn/step/tool 文法见 [事件序列](dsh-agent-event-sequence.md)；本文只讨论核心文法之外的异步 job/subagent/inbox 投递，以及这些投递在 step 内落成 `user/message` 的位置。

## 1. 结论

- `job/registered` / `job/settled` 是 **log-only** 的 session 事件：它们进入会话日志并参与 `session/event`，但**不是模型消息**，也不要求模型消费。
- 后台任务完成时，真正面向模型的通知是 `dsh-tool-jobs` 创建的 `user/message`，`source.kind = 'tool-jobs'`。
- `subagent-settled` / `agent-message` 也是 `user/message` 的 source；它们先通过 `agent/inbox/spliced` 插入 `next-step` 或 `next-turn`，只有在被某个 step 领取且该 step 正常进入 `step()` 后，才由 agent loop 写成 `user/message`（见第 4 节）。
- `agent/inbox/spliced` 是正式的 session event，`target` 为 `next-step | next-turn`，`inserted` 是 `UserMessage[]`；append 提交后 inbox 投影同步更新。
- JS 是单线程，回调不会并行执行；`job/settled` 和 inbox 插入 splice 的 append 时机由外部异步任务决定，可以落在 turn/step 的任意位置；领取 splice 固定在消费它的 `preStep`、`step/start` 之前。不能仅凭 `RUN/TURN/STEP/TOOL` 文法推断它们的先后，commit 后的 session seq 才是稳定顺序。
- 但 `tool-jobs` / `subagent-settled` / `agent-message` 的 `user/message` 是例外：它由 agent loop 在领取该消息的 step 里、`step/start` 之后写入，位置是稳定的（见第 4 节）。
- 因此不能把异步通知套进“D 必须全局最后”的假设；`tool/result` 早于 `idle` 的核心顺序仍然成立，异步通知可以在 `idle` / D 之后开启新的 run。

## 2. `job/settled` 与 `tool-jobs` 通知

`dsh-jobs/src/types.ts` 把两个事件标成 log-only：

```ts
'job/registered': JobRegisteredData  // Log-only job registration
'job/settled': JobSettledData        // Log-only terminal record
```

`dsh-jobs-local/src/index.ts:469` 在结算时执行：

```ts
session.append('job/settled', { ...data, ...settlement })
```

这表示 job 的终态事实写入了会话日志，但模型不会直接收到一条“job 结束”的聊天消息。

真正投递给模型的是 `dsh-tool-jobs`：

- 创建 `createUserMessage(...)`，`source.kind = 'tool-jobs'`，`form = 'notice'`；
- 内容形如 `background job <id> (<kind>: <label>) finished [status: ...]. Output: ...`；
- 输出放得下时内联，否则提示用 `job_output` 读取；
- agent 忙时注入 `next-step`，空闲时按默认 `wakeup` 投递用 `followup` 唤醒新 turn；`quiet` 模式或唤醒预算耗尽时改为 `inject`（见下文）；
- 模型已通过 `job_output` 收走 / 注册表报告 `awaited` / teardown 的结算会跳过，不再通知；
- 通知仍待领时被 `job_output` 收走会撤回。

因此：

- **前台 bash 的完成**已经由 `tool/result` 展示，`job/settled` 再展示会重复；
- **后台 job 的完成**应展示 `tool-jobs` 的 `user/message`，而不是 `job/settled`；
- 如果 profile 没有挂 `dsh-tool-jobs`，后台完成本来就不会通知模型，dsh-imi 不应伪造一条聊天通知；
- 默认 `completionDelivery: wakeup` 会让空闲 owner 被 `followup` 唤醒；`quiet` 模式或 `maxConsecutiveWakes` 预算耗尽时改为 `inject`，空闲 owner 不会立即产生 `user/message`，要等到下一个 step 才可见。

## 3. subagent 与 inbox splice

`dsh-subagent/lib/index.js:485-491` 创建 `source.kind = 'subagent-settled'` 的 notice；它包含：

- `summary`：完成摘要；
- `senderSessionId`：子 agent 的 session id；
- `stopReason?`；
- content 里通常还有 closing message 的全文。

旧会话日志里的真实顺序是“投递 splice → 领取 splice → step/start → user/message”（略去无关事件）：

```text
seq 215  agent/inbox/spliced  target=next-step  inserted=[subagent-settled]
seq 218  agent/inbox/spliced  target=next-step  removedCount=1  inserted=[]
seq 219  step/start
seq 220  user/message         source=subagent-settled
seq 221  assistant/message
```

- 投递 splice 可以更早，甚至落在上一个 step 中间；它只代表消息进入 inbox。
- 领取 splice（`removedCount` 非空、`inserted` 为空）发生在消费它的 `preStep`，早于 `step/start`。
- 之后的 `user/message` 才是模型可见的消息；它与投递 splice 里的 `inserted[0]` 是同一条消息（同一 id）。
- 如果 `user/message` 后面又出现 `inserted=[user]` 的 splice，那是**另一条**消息（例如 steer），不是同一条通知的重复投递。
- 如果投递发生在 idle 且用 `followup` 唤醒，顺序是：插入 splice → `agent/status running` → `turn/start` → 领取 splice → `step/start` → `user/message`。

`agent/inbox/spliced` 的字段：

```ts
{
  target: 'next-step' | 'next-turn',
  start: number,
  removedCount?: number,
  inserted: UserMessage[],
  outcome?: 'canceled',
}
```

- 每次 inbox 变更都会提交一条规范化 splice；投影注册表同步折叠，`Session.append()` 返回时实时投影已经反映。
- 插入、编辑、移除、领取、取消都走同一组 splice 坐标。
- `inserted` 里的 message 与 `user/message` 是同一条消息；监听两者会重复。
- `target=next-step` 表示“下一个 step 边界”消费，不一定是当前 turn：运行时通常是当前 turn 的下一步；agent 空闲时，`steer` / `agent-message` 以 `next-step` 投递但会唤醒，在新 turn 的第一步被消费。
- `target=next-turn` 表示“下一个 turn 边界”消费；`claim()` 只在 turn 的起点消费一条 `next-turn`，而每个 step 都会消费全部 `next-step`。
- 空 `inserted` 的 splice 是 marker/removal，不应展示。

## 4. 顺序

- `session/event` 同步、post-commit、按 seq 广播；commit 后的顺序稳定。
- `agent/status` 是 live emit，无 seq；和 `session/event` 不是同一条流。
- `job/settled` 与 inbox 插入 splice 的 append 时机由外部异步任务决定，可以落在 turn/step 的任意位置；领取 splice 固定在消费它的 `preStep`、`step/start` 之前。不要用 `TURN/STEP` 文法推断插入事件的先后。
- 本文讨论的这几种异步来源的 `user/message` 位置则稳定：
  1. 生产者调用 `inject` / `steer` / `followup`，消息先进入 inbox，append `agent/inbox/spliced`（`inserted` 非空）；
  2. 下一个 `preStep` 调用 `inbox.claim()`，append `agent/inbox/spliced`（`removedCount` 非空，`inserted` 为空）；
  3. append `step/start`；
  4. `step()` 把 claim 到的消息 append 成 `user/message`，随后才是该 step 的 `assistant/message`。
  证据：`dsh-agent-loop/src/inbox.ts:108-111`、`dsh-agent-loop/src/agent.ts:293`、`:367`、`:469-483`。
- 注意：领取不等于一定落成 `user/message`。如果 `preStep` 被拒绝（`agent/pre-step` 返回 reject），或 step 在 append 前取消，claim 到的消息可能被丢弃；`tool-jobs` 会保留暂存的读取，由 `job_output` 返回。此时不会产生 N，也不会有 `user/message`。
- 因此这几种来源的异步 `user/message` 不会落在 `turn/start` 与 `step/start` 之间，也不会插在某个 step 的 `assistant/message` 与其工具事件之间；它总在其消费 step 的 `step/start` 之后（对 dsh-imi 的 A/B 来说，也不能插入 A 的 0.5s 窗口）。
- `assistant/message` / `tool/result` / `turn/end` / `idle` 的核心顺序仍成立。异步通知可以在 `idle` 之后开启新的 run（`running → turn/start → step/start → user/message`），所以 `idle` / D 不是所有未来输出的绝对终点，但“`tool/result` 早于 `idle`”仍然成立。

## 5. 对 dsh-imi 的含义

- 异步消息 N 在 dsh-imi 中作为普通完整块进入 OutputFifo，和其他完整块一起 flush。
- 异步消息本身没有 footer；它本身是模型可见输入（会进入某个 step），不是模型输出。dsh-imi 仍在 N 所在气泡上按普通完整块规则加 footer，指标取当前/最近快照。
- D 只能保证是本轮 turn 输出的最后一条；异步通知可以在 D 之后，以另一个 run 的 `user/message` 出现。
- 展示源选 `user/message` 的异步 source；不要用 `agent/inbox/spliced.inserted` 再发一次。注意 `user/message` 在领取时才出现；`quiet` 模式下空闲 owner 可能延迟到下一个 step。
- `job/settled` 不直接展示；展示 `tool-jobs` 通知。
- `subagent-settled` 的 closing message 可能很长，需要截断/摘要。

## 6. 证据

| 事实 | 位置 |
|---|---|
| job 事件 log-only | `DSH/node_modules/@deepseek-ai/dsh-jobs/src/types.ts:54-64` |
| `job/settled` append | `DSH/node_modules/@deepseek-ai/dsh-jobs-local/src/index.ts:469` |
| `tool-jobs` user message | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/lib/index.js:328-338` |
| job 通知投递/撤回 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/README.zh.md:40-44,95-99` |
| inbox splice 规范 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/README.zh.md:71` |
| `agent/inbox/spliced` 类型 | `DSH/node_modules/@deepseek-ai/dsh-agent/src/types.ts:110`；`dsh-session/src/known-event-types.ts:24` |
| `subagent-settled` source | `DSH/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:485-491` |
| inbox 领取 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/inbox.ts:108-111` |
| 异步 `user/message` 的 append | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:469-483` |
| 旧会话真实顺序 | `session.v4.jsonl` seq 215-221（本机历史会话：投递 splice → 领取 splice → step/start → user/message） |
