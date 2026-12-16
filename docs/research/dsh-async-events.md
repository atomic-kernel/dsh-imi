# DSH 异步消息：job、subagent 与 inbox

> 适用范围：本机 `@deepseek-ai/dsh@0.2.2-rc.5`，标准 `dsh-base` / `dsh-agent-loop` / `dsh-jobs` / `dsh-tool-jobs`。
> **版本适用**：以下内容对 DSH 0.3.0-rc.2 也适用（2026-12-15 复核，行为结论全部成立）。文中行号对应 0.2.2-rc.5；
> 新版里文件搬家或行号漂移较大的引用只列在文末 [§8 版本差异](#8-版本差异030-rc2)，未列出的原样成立。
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

### 2.1 完成通知的唤醒与不唤醒

`dsh-tool-jobs` 只有在 `delivery === 'wakeup' && owner.status === 'idle'` 时才
`owner.followup(message)`，即开一个新 run；其余情况一律 `owner.inject(message)`，
进入 `next-step`，**不调用 wakeDriver**。源码：
`dsh-tool-jobs/src/index.ts:398-410`；`inject`/`followup` 的 target 与 wakeup 语义见
`dsh-agent-loop/src/agent.ts:171-190`。

因此“有通知但不唤醒”的情况：

- **owner 正在运行**（`status !== 'idle'`）：走 `inject`；run 已经存在，通知等下一个
  step，不构成一次新的唤醒。
- **`completionDelivery: quiet`**：即使 owner 空闲也走 `inject`，无人唤醒。
- **`maxConsecutiveWakes` 已用尽**：空闲 owner 也走 `inject`；预算只有在
  `agent/inbox/claimed` 领取 `source.kind === 'user'` 的用户消息时重置
  （`dsh-tool-jobs/src/index.ts:269-274`）。预算耗尽后，通知会静默等到用户下一次输入
  或其它唤醒。
- **driver 退休窗口竞态**：结算发生在 turn 循环最后一次检查 inbox 与提交 idle 之间时，
  插件仍把 owner 看作 busy，走 `inject`；随后 owner 变 idle，没人再唤醒。该已知限制见
  `dsh-tool-jobs/README.zh.md` 的“已知限制”。

还有一类不是“不唤醒”，而是**根本没有通知**：

- `event.cause === 'teardown'`、`event.job.owner === undefined`、owner agent 已不存在；
- 模型已通过 `job_kill` 的结果或一次 live wait 收走结算（`awaited`）；
- 结算由被 steer 打断的 `job_output` 读取携带（`releasedReads` /
  `suppressedSettlements`）；
- job 被移除，待领通知被删除；
- profile 没有挂 `dsh-tool-jobs`：它同时是 job producer 的 controller，未挂载时后台 job
  本身无法启动（`dsh-tool-jobs/README.zh.md`：“组合中未加载 `tool-jobs` 的 agent 无法
  启动后台工作”）。所以这通常不是“有 job 但没有完成通知”的场景。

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

### 3.1 subagent settlement 的投递

`notifySettlement()` 按 parent 状态选择投递方式（`dsh-subagent/lib/index.js:2185-2220`）：

- parent 空闲：`sendWaking(parent, message, 'queue')` → `followup` + `wake`；开新 run。
- parent 运行中：`sendWaking(parent, message, 'steer')` → `steer` + `wake`；run 已存在，
  通知等下一个 step，不会另起 run。
- parent 正在 closing：直接 `parent.inject(message)`；没有 wake。
- parent 不存在、不是同一 root、`activation.accepted === false` 或
  `activation.delivery === 'caller'`：不投递。
- maintenance（idle 手动压缩）期间 parent 的 public status 是 `idle`，走 `followup`；
  `wakeDriver` 会把 wake latch 到 maintenance 结束，通知不会立刻写入。

`steer`/`followup` 的 target 语义见 `dsh-agent-loop/src/agent.ts:171-190`。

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
- 因此这几种来源的异步 `user/message` 不会落在 `turn/start` 与 `step/start` 之间，也不会插在某个 step 的 `assistant/message` 与其工具事件之间；它总在其消费 step 的 `step/start` 之后（对 dsh-imi 的 A/B 来说，也不能插入 A 的工具窗口）。
- `assistant/message` / `tool/result` / `turn/end` / `idle` 的核心顺序仍成立。异步通知可以在 `idle` 之后开启新的 run（`running → turn/start → step/start → user/message`），所以 `idle` / D 不是所有未来输出的绝对终点，但“`tool/result` 早于 `idle`”仍然成立。

### 4.1 “延迟到后续 step 才写入”的具体场景

`user/message` 不是投递时写，而是消费它的 step 在 `step/start` 之后写；因此以下场景会晚到：

- **job 在 step 执行中完成**：`dsh-tool-jobs` 对繁忙 owner 走 `inject`，target `next-step`；
  当前 step 不会看到它。下一个 `preStep` 才 claim，随后 `step/start`、`user/message`。
  由于 `next-step` 非空会阻止 turn 结束（`dsh-agent-loop/src/agent.ts:400-407`），通常
  是同一 turn 的下一步，不是下一 turn。
- **空闲但 `quiet` / 唤醒预算耗尽 / driver 退休竞态**：`inject` 写在 idle 的 inbox 里，
  没有 step 来消费；只有未来某个原因开了 run/step 才会写成 `user/message`，否则永远不写。
- **parent 运行中的 subagent settlement**：`steer`，target `next-step`；同样等下一个
  step 才写。
- **`followup`**：target `next-turn`；即使它立即唤醒了空闲 owner，`user/message` 也在
  新 run 的 `step/start` 之后。运行中的 owner 收到 followup 时，可能等到下一 turn。
- **maintenance（idle 手动压缩）**：wake 被 latch 到 maintenance 结束，之后才
  `turn/start`/`step/start`，通知才可能被写。

## 5. 对 dsh-imi 的含义

- 异步消息 N 在 dsh-imi 中作为普通完整块进入 OutputFifo，和其他完整块一起 flush。
- 异步消息本身没有 footer；它本身是模型可见输入（会进入某个 step），不是模型输出。dsh-imi 仍在 N 所在气泡上按普通完整块规则加 footer，指标取当前/最近快照。
- D 只能保证是本轮 turn 输出的最后一条；异步通知可以在 D 之后，以另一个 run 的 `user/message` 出现。
- 展示源选 `user/message` 的异步 source；不要用 `agent/inbox/spliced.inserted` 再发一次。注意 `user/message` 在领取时才出现；`quiet` 模式下空闲 owner 可能延迟到下一个 step。
- `job/settled` 不直接展示；展示 `tool-jobs` 通知。
- `subagent-settled` 的 closing message 可能很长，需要截断/摘要。

## 6. source 白名单不是封闭集合

`MessageSourceMap` 是**可合并扩展的 sum type**，不是运行时注册表。源码注释明确说：

> Merge-extensible sum type — each producer declares its own `kind` in its own module;
> there is no shared catch-all `plugin` kind. ... consumers fall through unknown kinds.

`dsh-llm/src/message.ts:103-115`。因此：

- dsh-imi 的 N 白名单只是“展示策略”，不是 DSH 的完整 source 清单；插件可以声明新的
  `source.kind`，再通过 `followup`/`steer` 唤醒 agent。
- 当前版本至少有一个非白名单唤醒：goal round driver 用 `source.kind = 'goal'` 和
  `agent.followup(message)` 启动下一轮（`dsh-goal-round-driver/src/index.ts:190-208`）。
- `/plan <message>` 在命令内部用 `source.kind = 'user'` 和 `agent.steer(message)`
  （`dsh-plan-mode/src/index.ts:260-268`）；dsh-imi 看到的是命令，N 只认白名单，
  也不会为这条内部 user message 生成 N。
- `agent/status` 的 `idle → running` 与 `turn/start` 是统一的“run 开始”信号，但它们
  不携带“为什么开始”。可统一订阅的观察点是 `agent/status`、`turn/start`、
  `session/event user/message`、`agent/inbox/*`；没有 host 级的
  “异步通知 source 注册/查询”接口。
- 因此状态证据不能只依赖 source 白名单。dsh-imi 的基线是：非用户
  `idle → running` 立即发一条 `[状态变更] 模型自动唤醒`；用户唤醒不发用户起始
  气泡，用户侧按“未结算消息”计数判断 running/idle。

## 7. 证据

| 事实 | 位置 |
|---|---|
| job 事件 log-only | `DSH/node_modules/@deepseek-ai/dsh-jobs/src/types.ts:54-64` |
| `job/settled` append | `DSH/node_modules/@deepseek-ai/dsh-jobs-local/src/index.ts:469` |
| `tool-jobs` user message | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/lib/index.js:328-338` |
| `tool-jobs` 唤醒/注入决策 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/src/index.ts:398-410` |
| `tool-jobs` 唤醒预算重置 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/src/index.ts:269-274` |
| `tool-jobs` 不通知条件 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/src/index.ts:370-429` |
| `tool-jobs` driver 退休竞态 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/README.zh.md` 已知限制 |
| `tool-jobs` 是 producer controller | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/README.zh.md` “可能出什么问题” |
| job 通知投递/撤回 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/README.zh.md:40-44,95-99` |
| inbox splice 规范 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/README.zh.md:71` |
| `agent/inbox/spliced` 类型 | `DSH/node_modules/@deepseek-ai/dsh-agent/src/types.ts:110`；`dsh-session/src/known-event-types.ts:24` |
| `subagent-settled` source | `DSH/node_modules/@deepseek-ai/dsh-subagent/src/continuation-messages.ts:29-39` |
| subagent settlement 投递决策 | `DSH/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:2185-2220` |
| subagent `sendWaking` / `deliver` | `DSH/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:1795-1822` |
| schedule 固定 `followup` | `DSH/node_modules/@deepseek-ai/dsh-schedule/src/runtime.ts:352-362` |
| `inject`/`steer`/`followup` 目标与 wakeup | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:171-190` |
| `MessageSourceMap` 可合并扩展 | `DSH/node_modules/@deepseek-ai/dsh-llm/src/message.ts:103-115` |
| goal 自动轮次唤醒 | `DSH/node_modules/@deepseek-ai/dsh-goal-round-driver/src/index.ts:190-208` |
| `/plan <message>` 内部 steer | `DSH/node_modules/@deepseek-ai/dsh-plan-mode/src/index.ts:260-268` |
| `agent/status` 只在状态变化时发 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:157-168` |
| next-step 阻止 turn 结束 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:400-407` |
| inbox 领取 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/inbox.ts:108-111` |
| 异步 `user/message` 的 append | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:469-483` |
| 旧会话真实顺序 | `session.v4.jsonl` seq 215-221（本机历史会话：投递 splice → 领取 splice → step/start → user/message） |

---

## 8. 版本差异（0.3.0-rc.2）

> 只列文件搬家或行号漂移较大的条目；第 1-6 节的结论全部成立，`tool-jobs` 的 wakeup/inject 决策、
> `maxConsecutiveWakes` 预算、README 的“已知限制”（driver 退休窗口竞态，`README.zh.md:171-178`）与
> “通知投递通道”（`:95-99`）均原样保留。

| 原引用 | 0.3.0-rc.2 | 变化 |
|---|---|---|
| `dsh-subagent/lib/index.js:2185-2220`（`notifySettlement`） | `dsh-subagent/src/manager.ts:1323-1338` | `lib/index.js` 仍是打包产物，但源码已按模块拆分，引用改指 `src/manager.ts`。四种分支不变：`!activation.accepted \|\| delivery === 'caller'` 不投递；parent 在 closing → `parent.inject`（`:1335`）；否则 `sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')`（`:1338`） |
| `dsh-subagent/lib/index.js:1795-1822`（`sendWaking` / `deliver`） | `dsh-subagent/src/manager.ts:849-861` | 同上；`delivery === 'steer' ? parent.steer : parent.followup` + `wake` |
| `dsh-agent-loop/README.zh.md:71`（inbox splice 规范） | `:48` | 段落不变（`outcome: 'canceled'` / `claimed` / `inserted` 三种通知）；`:117` 新增一段描述 `returnClaims`（step 出错时已领取消息退回 `next-turn`），与 [压缩与 inbox 通知](dsh-compaction-events.md) §3 的复核一致 |
| `dsh-agent-loop/src/inbox.ts:108-111`（`claim()` 发 `claimed`） | `:201-207` | 逻辑不变：`mutate('next-step', …)`，`target === 'next-turn'` 时再 `mutate('next-turn', 0, 1, …)`，末尾同步 `for` 发 `agent/inbox/claimed` |
| `dsh-agent-loop/src/agent.ts:469-483`（异步 `user/message` append） | `:449-458` | 仍在 `step/start`（`:348`）之后、模型请求之前逐条 `session.append('user/message', …, { surfaceOp: 'append' })` |
| `dsh-agent-loop/src/agent.ts:400-407`（next-step 阻止 turn 结束） | `:415` | `if (!this.inbox.hasPending) return false` |
| `dsh-agent-loop/src/agent.ts:293`（`preStep` 里 claim） | `:290` | 紧接着 `ToolStep.capture(…)`（`:295`）再走 `agent/pre-step` waterfall |
| `dsh-agent-loop/src/agent.ts:171-190`（`steer`/`followup` target） | `:177-187` | 不变（含 `inject` `:185-187`） |
| `dsh-llm/src/message.ts:103-115`（`MessageSourceMap`） | `:130-161` | "Merge-extensible sum type" 注释原句不变；成员无新增 |
| `dsh-tool-jobs/lib/index.js:328-338`（user message 文案） | `lib/index.js:186-196`（源码 `src/index.ts:137-183`，文案 `:154-159`） | 文案不变：`background job <id> (<kind>: <label>) finished [status: …]` |
| `dsh-tool-jobs/src/index.ts:398-410` / `:269-274` / `:370-429` | `:400-412` / `:270-276` / `:372-431` | 行号漂移；决策树不变（`delivery === 'wakeup' && owner.status === 'idle'` 且预算内才 `followup`，否则 `inject`） |

其余仅行号漂移：`dsh-jobs/src/types.ts:54-64` → `:56-64`；`dsh-jobs-local/src/index.ts:469` → `:474`；
`dsh-session/src/known-event-types.ts:24` → `:25`；`dsh-subagent/src/continuation-messages.ts:29-39` → `:30-38`；
`dsh-schedule/src/runtime.ts:352-362` → `:366,389`；`dsh-goal-round-driver/src/index.ts:190-208` → `:194,208`；
`dsh-plan-mode/src/index.ts:260-268` → `:294-299`（plan-mode 未被移除，仍是 `source.kind = 'user'` + `steer`）。
`dsh-agent/src/types.ts:110`（`agent/inbox/spliced` 字段）行号完全相同。
