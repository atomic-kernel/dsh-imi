# DSH 异步消息：job、subagent 与 inbox

> 适用范围：本机 `@deepseek-ai/dsh@0.2.2-rc.5`，标准 `dsh-base` / `dsh-agent-loop` / `dsh-jobs` / `dsh-tool-jobs`。
> 本文只记录 DSH 行为事实；dsh-imi 的取舍写在 `docs/design/output-flow.md`。
> 核心 turn/step/tool 文法见 [事件序列](dsh-agent-event-sequence.md)；本文只讨论文法外的异步 job/subagent/inbox。

## 1. 结论

- `job/registered` / `job/settled` 是 **log-only** 的 session 事件：它们进入会话日志并参与 `session/event`，但**不是模型消息**，也不要求模型消费。
- 后台任务完成时，真正面向模型的通知是 `dsh-tool-jobs` 创建的 `user/message`，`source.kind = 'tool-jobs'`。
- `subagent-settled` / `agent-message` 也是 `user/message` 的 source；它们通过 `agent/inbox/spliced` 插入 `next-step` 或 `next-turn`。
- `agent/inbox/spliced` 是正式的 session event，`target` 为 `next-step | next-turn`，`inserted` 是 `UserMessage[]`；append 提交后 inbox 投影同步更新。
- JS 是单线程，回调不会并行执行；但异步生产者可以在任意时刻 append，所以这些事件与核心 `RUN/TURN/STEP/TOOL` 文法的**相对位置不稳定**。commit 后的 session seq 才是稳定顺序。
- 因此不能把异步消息套进核心文法的“`tool/result` 恒早于 `idle`”或“D 必须全局最后”假设。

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
- agent 忙时注入 `next-step`，空闲时 `followup` 唤醒新 turn；
- 模型已通过 `job_output` 收走 / 注册表报告 `awaited` / teardown 的结算会跳过，不再通知；
- 通知仍待领时被 `job_output` 收走会撤回。

因此：

- **前台 bash 的完成**已经由 `tool/result` 展示，`job/settled` 再展示会重复；
- **后台 job 的完成**应展示 `tool-jobs` 的 `user/message`，而不是 `job/settled`；
- 如果 profile 没有挂 `dsh-tool-jobs`，后台完成本来就不会通知模型，dsh-imi 不应伪造一条聊天通知。

## 3. subagent 与 inbox splice

`dsh-subagent/lib/index.js:486` 创建 `source.kind = 'subagent-settled'` 的 notice；它包含：

- `summary`：完成摘要；
- `senderSessionId`：子 agent 的 session id；
- `stopReason?`；
- content 里通常还有 closing message 的全文。

旧会话日志里可以看到它插在 turn 中间：

```text
seq 206  turn/start
seq 207  agent/inbox/spliced  target=next-turn
seq 208  step/start
seq 209  user/message        source=subagent-settled
seq 210  agent/inbox/spliced  target=next-step  inserted=[user]
seq 211  assistant/message
```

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
- `target=next-step` 表示当前 turn 的下一步消费；`next-turn` 表示等下一个 turn。
- 空 `inserted` 的 splice 是 marker/removal，不应展示。

## 4. 顺序

- `session/event` 同步、post-commit、按 seq 广播；commit 后的顺序稳定。
- `agent/status` 是 live emit，无 seq；和 `session/event` 不是同一条流。
- `job/settled`、`agent/inbox/spliced`、异步 `user/message` 的 **append 时机**由外部异步任务决定，可以落在 turn/step 的任意位置。
- 单线程保证回调不并行，但不保证它们相对核心文法的位置；不要用 `TURN/STEP` 文法推断它们的先后。
- `assistant/message` / `tool/result` / `turn/end` / `idle` 的核心顺序仍成立；异步事件是文法外的旁路。

## 5. 对 dsh-imi 的含义

- 异步消息作为独立旁路输出，不进 output-interval FIFO。
- 异步消息不带 footer；它不是模型 turn/step，footer 的 ctx/status/tps/ttft 对它没有意义。
- D 只能保证是本轮 turn 输出的最后一条；异步消息可以在 D 之后。
- 展示源选 `user/message` 的异步 source；不要用 `agent/inbox/spliced.inserted` 再发一次。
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
| `subagent-settled` source | `DSH/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:486` |
| 旧会话 mid-turn 插入 | `session.v4.jsonl` seq 206-211（本机历史会话） |
