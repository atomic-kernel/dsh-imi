# DSH assistant 输出通道研究

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。
> **版本适用**：以下内容对 DSH 0.3.0-rc.2 / dsh-tui 0.21.3 也适用（2026-12-15 复核，行为结论全部成立）。文中行号对应原基线；
> 新版里文件搬家的引用只列在文末 [§8 版本差异](#8-版本差异030-rc2--0213)，未列出的原样成立。
> dsh-tui 0.21.x 的 `lib/types/*.js` 已打包为 `lib/bundle/chunks/chunk-*.js`，本文 TUI 路径对应哪个 chunk 见 §8.2。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。
> 核心文法、turn/step/tool 配对见 [事件序列](dsh-agent-event-sequence.md)；本文重点讲 durable 与 live 两条通道及信息差。

## 1. durable `session/event`

与 assistant 输出直接相关的 durable 事件：

| 事件 | data |
|---|---|
| `assistant/message` | `{ turn, step, message: AssistantMessage, stream: AssistantStreamRecord[], usage?, interrupted? }` |
| `assistant/attempt` | `{ turn, step, stream: AssistantStreamRecord[] }`；失败/中止/重试的尝试，没有 surface message |
| `tool/call` | `{ turn, step, callId, name, arguments }` |
| `tool/result` | `{ turn, step, message, error?, meta? }` |
| `turn/start` / `turn/end` | turn 边界 |
| `step/start` / `step/end` | step 边界 |

`assistant/message` 的 `message.content` 是组装后的 block 数组；`stream` 是**这一步完整的 timed chunk 序列**，不是摘要。`assistant/message.time` 是**结算时间**，不是开始时间。

`stream` 的类型是 compact `AssistantStreamRecord[]`，不是展开后的逐 chunk 数组：

- `text-chunks` / `reasoning-chunks`：`{ time0, index, dt: number[], texts: string[] }`；
- `tool-call-chunks`：`{ time0, index, dt, id, name?, args: string[] }`；
- raw `chunk`：`{ time, chunk }`；`block-start`/`block-end`/`usage`/`finish` 都属于这一类。

`text-delta` / `reasoning-delta` / `tool-call-delta` 是展开后的 chunk 类型；消费 durable stream 时用 `expandAssistantStream()` 还原（或按 `texts`/`args` 成员逐项展开）。packed run 的成员时间按 `time0 + dt` 逐个累加，raw `chunk` 直接用 `time`；`block-start` 是 raw `chunk`，不是 `time0`。

首 token / 首条 record 的读取：

- `isTokenDelta()`：非空 text/reasoning、非空 Tool-call arguments，或 name-bearing tool-call 才算 token；
- `assistantStreamFirstTokenTime()`：直接从 compact stream 算首个 token 时间；
- 首条 record 时间（ttft 口径，通常是 `block-start`）需要按上面的规则取最早 record（raw `chunk` 记录的 `time` 与 packed run 的 `time0`/成员时间比较）。

没有 `assistant/delta` / `assistant/stream` 这种 session 事件；`assistant/chunk` 在 rc.5 不实时发射（只在旧日志/迁移代码里）。

证据：`DSH/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:338-355`、`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:903-975`、`DSH/node_modules/@deepseek-ai/dsh-llm/lib/types/assistant-stream.d.ts:16-40,71-78,105-116`、`DSH/node_modules/@deepseek-ai/dsh-llm/lib/index.js:1348-1394,1403-1410,1453-1476`。

## 2. live `agent/assistant-stream`

逐 token 的通道是 **`agent/assistant-stream`**，不是 session/event：

```text
start { attemptId, revision, turn, step }
chunk { attemptId, revision, index, time, chunk }
end   { attemptId, revision, index, outcome }
```

`chunk` 类型：

- `block-start` / `block-end`
- `text-delta`
- `reasoning-delta`
- `tool-call-delta`
- `usage`
- `finish`

特点是 process-local、瞬态，不可回放；要用 `setup(agentCtx)` 里的 `agentCtx.on('agent/assistant-stream', ...)` 或根 ctx 按 `payload.agent` 过滤。`agent.followup()` 没有 stream 回调。

证据：`DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:132-163,394-406`、`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:886`。

## 3. 信息差：完整消息 vs 流式

**成功结算的 step：信息基本等价，只是延迟。** `assistant/message` 内嵌 `stream`，text/reasoning/tool-call/usage/block 边界都在；每个 delta 的时间可以用 `stream` 的 `time0 + dt` 重建（compact record 需先展开或按成员累加，见 §1）。缺的是实时性、`attemptId`、start/end 信封。

**失败/中止的 attempt：只订阅 `assistant/message` 会缺内容。** 没有可见前缀的失败尝试只有 `assistant/attempt`，没有 `assistant/message`。要显示半截内容，必须处理 `assistant/attempt`。

**裁剪差异：** `max-tokens` 截断时，无法安全执行的 tool call 会从 `message.content` 丢掉，但 `stream` 里还在；取消时未派发的 tool call 也不在 `content`，但在 `stream` 里。

**结论：**

- 只做“结算后一次性发块 + 解析 `stream` 算思考时长”：`assistant/message` 足够。
- 要做“实时思考中/实时计时/按状态转变发块”：必须加 `agent/assistant-stream`。
- 要覆盖失败/中止：加 `assistant/attempt`。

证据：`DSH/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:330-355`、`DSH/node_modules/@deepseek-ai/dsh-llm/lib/types/assistant-stream.d.ts:11-71`、`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:903-942`。

## 4. `assistant/message` 是 per-step，不是 per-turn

一个 step = 一次模型调用；一个 turn 可以包含多个 step。**每条 `assistant/message` 只覆盖它自己的 step**；`stream` 也是这一步的，不是整个 turn 的。

常见场景：

```text
turn 1
  step 1: reasoning -> tool-call
  assistant/message { turn: 1, step: 1, content: [reasoning, tool-call], stream: step1 }
  tool/call -> tool/result
  step 2: reasoning -> text
  assistant/message { turn: 1, step: 2, content: [reasoning, text], stream: step2 }
  turn/end
```

所以：

- 最终文本结算那条 `assistant/message` 里的思考，是**同一 step 内、紧邻这段文本的思考**，不是“自上次结算/上次 turn 以来的所有思考”。
- 工具调用会把 turn 切成多个 step；第一个思考在 step 1 的 message 里，第二个思考在 step 2 的 message 里。
- 要拿到整个 turn 的所有思考，需要收集该 turn 所有 step 的 `assistant/message`（或 `assistant/attempt`），或者用 live stream 在状态转变时逐块处理。
- 同一个 step 内如果有多个 reasoning block，它们都在该 step 的 `message.content` / `stream` 里；dsh-tui live 会把它们合并成一行，结算时用完整 blocks 覆盖。

证据：`DSH/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:338-347`、`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:962-975`、`TUI/lib/types/dsh-adapter/backend/translate.js:400-419`。

## 5. content 形状与空消息

`assistant/message` 的 `message.content` 可以是多种形状：

| step 内容 | 是否发 `assistant/message` | `message.content` |
|---|---|---|
| 只有 tool-call，没有 reasoning | 是 | `[tool-call]`，没有 reasoning block |
| 只有 reasoning，没有 text/tool | 是 | `[reasoning]`，不是空数组；turn 正常结束 |
| reasoning + text | 是 | `[reasoning, text]` |
| 同一个 step 多个 tool-call | 是 | 一条 message，多个 `tool-call` block |
| 串行两轮工具调用 | 是 | 两条 message，各自属于不同 step，各含 tool-call |
| max-tokens 且只有 tool-call | 是 | `[]`（tool-call block 被裁掉） |
| 适配器返回空流但 finish 默认 stop | 是 | `[]` |
| 内置 DeepSeek / pi-ai 的 stop + 0 block | 否 | 归一化为 `EMPTY_RESPONSE`，走 `assistant/attempt` |
| error / aborted | 否 | 走 `assistant/attempt` |
| 取消且已有可见前缀 | 是 | `interrupted: true`，只保留非空 text/reasoning 前缀 |

补充：

- **reasoning 只要存在 `assistant/message` 就在 `content` 里**，同时 `event.data.stream` 保留原始 chunk；max-tokens 只裁 tool-call，不裁 reasoning/text。
- 取消时，空白 reasoning 会被丢掉；未派发的 tool-call 不在 `content`，但仍在 `stream` 里。
- `assistant/attempt` 没有 `message.content`；reasoning 只在 `attempt.stream` 里。
- 空 content 的 `assistant/message` 会正常落盘，但**不进入派生历史/模型输入**（`deriveEventMessage` 对空 content 返回 `null`）。
- `turn/end` 本身不产生 message；一个 turn 没有进入任何 step 时，没有 `assistant/message`，只有 `turn/start`/`turn/end`。
- “连续两次工具调用”要分情况：同一 step 一次返回两个 tool-call，只有一条 `assistant/message`（两个 block）；串行两轮则是两条 `assistant/message`。

证据：`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:931-969`、`DSH/node_modules/@deepseek-ai/dsh-llm/lib/index.js:1142-1145,1179-1186`、`DSH/node_modules/@deepseek-ai/dsh-session/lib/index.js:225-226`、`DSH/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js:2073`、`DSH/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js:1510-1516`。

## 6. 工具调用的结算顺序

以 `思考 -> bash(echo 1; sleep 10)` 为例：

| 顺序 | 事件 | 时间点 |
|---|---|---|
| 1 | `step/start` | 进入 step |
| 2 | `assistant/message` | 模型流结束、**工具执行之前**；含 reasoning + tool-call block |
| 3 | `agent/assistant-stream` `end` frame | `assistant/message` commit 之后 |
| 4 | `tool/call` | 每个 tool-call 被准入时，**在 prepare/审批/实际执行之前** |
| 5 | （工具执行 10 秒） | 普通 bash 没有额外 durable 事件 |
| 6 | `tool/result` | 结果就绪后，按 model order 提交 |
| 7 | `step/end` | 本 step 的所有工具结束后 |
| 8 | 下一个 `step/start` 或 `turn/end` | 模型拿到 tool/result 后继续 |

关键结论：

- **`assistant/message` 在模型生成完就落盘，不等工具执行。** 含 tool-call 的 message 在 bash 启动前就已经是 durable 事件。
- **思考块应在首个 `tool-call-delta` 或含 tool-call 的 `assistant/message` 到达时封口，绝不能等 `tool/result`。** 否则 `sleep 10` 会被算进思考时长。
- 工具报错/超时/取消不会回写或删除 `assistant/message`；tool-call block 原样保留，结果单独走 `tool/result`（`isError`）。
- 工具在派发前被取消：仍会补 `tool/call` + `tool/result`，错误文本是 `"Error: tool call aborted before dispatch"`。
- 普通工具**没有**通用的“执行中” durable 事件；只有 `tool/call` 和 `tool/result`。工具自有事件（job、PTC 等）是例外。
- 事件 `time` 是 append 时刻（`Date.now()`），不是工具开始的墙钟记录。

证据：`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:962-981`、`DSH/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:185-210,375-410`、`DSH/docs/agent-lifecycle.md:54-68,85`、`DSH/node_modules/@deepseek-ai/dsh-session/lib/index.js:1380-1388`。

## 7. 一个 `assistant/message` 里能有多少块

一个 `assistant/message` = 一个 step = 一次模型调用；`message.content` 是有序的 `ContentBlock[]`，可以包含多个 block。**不要把“一个 message”等同于“一次思考 + 一次文本”。**

| 情况 | 是否可能在一个 `assistant/message` 里 | 说明 |
|---|---|---|
| 多个 reasoning block | 是 | dsh-tui 结算时 `blocks.filter(reasoning).join('')`；live 会合并成一行 |
| 多个 text block | 数据结构支持；实际取决于 provider | 常见是一个 text block，但 block-start/end 允许多个 |
| 一个 reasoning + 一个 text | 是 | 最常见 |
| 一个 reasoning + 多个 tool-call | 是 | 仍是一条 `assistant/message`；每个 tool-call block 各产生一条 `tool/call` / `tool/result` |
| 多个 tool-call，无 reasoning | 是 | content 只有 tool-call blocks，没有 reasoning |
| text + tool-call 混排 | block 顺序允许 | 工具在 message 结算后执行；工具执行后的文本属于下一个 step/message |
| 思考→工具→思考→文本 | **不是一条** message | 工具执行把 turn 切成多个 step，每条 message 只覆盖自己的 step |
| 多次文本输出被工具打断 | **不是一条** message | 工具后的文本在新的 step/message 里 |

关键边界：

- **工具执行是 step 边界。** 模型一次生成里可以同时输出 text + tool-call；工具执行完后，下一次模型调用是新的 step，产生新的 `assistant/message`。
- **多个 tool-call 不等于多条 assistant/message。** 同一个 step 里一次返回 N 个 tool-call，仍是一条 message，content 里有 N 个 tool-call block；随后 N 条 `tool/call`、N 条 `tool/result`。
- **多个 reasoning/text block 不等于多条 message。** 它们可以在同一条 message 的 content 里；dsh-tui 的 live 会把同一 step 的 reasoning 合并，结算时用完整 blocks 覆盖。

dsh-tui 的 `join` 具体是：

- live 阶段：`agent/assistant-stream` 的 `reasoning-delta` 直接追加到当前 step 的 reasoning 行；
- 结算阶段：`assistant/message` 到达时，`applyAssistantMessage` 把该 step 的所有 `reasoning` block 用 `join('')` 合成一段文本，覆盖同一个 reasoning 行；
- translator 丢掉了 block index，所以同一 step 的多个 reasoning block 在 live 视图里也早就合并成一行了；
- 因此 **一条 `assistant/message`（一个 step）最多对应 dsh-tui 的一条 `⚓ 思考` 行**，不会对应多条；多条 `⚓ 思考` 行来自多个 step/message（例如 思考→工具→思考→文本）。

dsh-tui 的主显示是流式，不是 `assistant/message`；`assistant/message` 只负责结算/回填/持久化。

**注意区分“思考行数”和“思考轮数”：**

- 一条 `assistant/message` → 最多一条 dsh-tui `⚓ 思考` 行；
- 但这一行可以聚合同一 step 的多个 reasoning block，甚至 `reasoning → text → reasoning` 的多个思考段（dsh-tui 会 revive 同一行，不开第二行）；
- 所以“一行”不等于“一轮”。只订阅 `assistant/message` 时，如果 step 内有多次思考/文本交替，第一次思考要等到 step 结束才能看到；
- 如果模型/provider 保证每个 step 只有一轮思考，`assistant/message` 的延迟可能可接受；但数据模型不保证这一点，实时显示必须用 live stream。

证据：`DSH/node_modules/@deepseek-ai/dsh-llm/lib/types/message.d.ts:124-133`、`DSH/node_modules/@deepseek-ai/dsh-llm/lib/index.js:1067-1073,1113-1122`、`TUI/lib/types/channel/projection.js:503-545,598-611`。

---

## 8. 版本差异（0.3.0-rc.2 / 0.21.3）

> 只列文件搬家的条目；第 1-7 节的结论全部成立（durable 事件 data 形状、compact stream 记录类型、
> live 帧类型、空 content 归一化、`interrupted: true` 前缀、`deriveEventMessage` 对空 content 返回 `null`、
> `"Error: tool call aborted before dispatch"` 文案、dsh-tui 的 reasoning `join('')` 均不变），正文不重写。

### 8.1 DSH：源码按模块拆分，引用改指 `src/`

| 原引用 | 0.3.0-rc.2 | 变化 |
|---|---|---|
| `dsh-session/lib/types/types.d.ts:338-355`（`assistant/message` / `assistant/attempt`） | `dsh-session/src/types.ts:341-355` | 字段不变：`{ turn, step, message, stream: AssistantStreamRecord[], usage?, interrupted?: true }` / `{ turn, step, stream }`；类型注释仍写明 “A turn cancelled mid-stream finalizes its delivered text/reasoning prefix as this event with `interrupted: true`; undispatched tool calls are absent” |
| `dsh-agent-loop/lib/index.js:886 / 903-975`（stream 发射点、attempt/message append） | `dsh-agent-loop/src/agent.ts:468 / 481-565` | `dispatch.emit('agent/assistant-stream', { frame })` 在 `:468`；中断分支 `:481-522`、`finish.kind === 'error' \| 'aborted'` 分支 `:525-546`、成功 message `:548-565`，行号与 [事件序列 §8.2](dsh-agent-event-sequence.md) 一致 |
| `dsh-session/lib/index.js:225-226`（`deriveEventMessage` 空 content → `null`） | `dsh-session/src/surface.ts:120,141` | `if (event.data.message.content.length === 0) return null`；`Session.deriveEventMessage` 只是转发（`dsh-session-store/src/index.ts:596`） |
| `dsh-session/lib/index.js:1380-1388`（事件时间 = append 时刻） | `dsh-session-store/src/index.ts:200,448` | 仍是 `time: Date.now()` |
| `dsh-llm-deepseek/lib/index.js:2073`（`EMPTY_RESPONSE`） | `dsh-llm-deepseek/src/translate.ts:180` | `if (blocks.size === 0 && reason.kind === 'stop') throw new LlmError(…, 'EMPTY_RESPONSE')` 一字不差 |
| `dsh-llm-pi-ai/lib/index.js:1510-1516` | `dsh-llm-pi-ai/src/stream.ts:195-199` | 终态 `pending` / 空 response 映射为 `EMPTY_RESPONSE_CODE` |
| `dsh-tools/lib/pipeline.js:185-210,375-410`（`tool/call` �入时机、aborted-before-dispatch） | `dsh-tools/src/pipeline.ts:905-908` 等 | `lib/pipeline.js` 现为 357 字节 re-export 壳；`'Error: tool call aborted before dispatch'` 原句在 `:905` |
| `dsh-agent/lib/types/runtime-types.d.ts:132-163,394-406`（live 帧类型） | `dsh-agent/src/runtime-types.ts:155-180,400` | `start { attemptId, revision, turn, step }` / `chunk { …, index, time, chunk }` / `end { …, index, outcome }` 不变 |
| `DSH/docs/agent-lifecycle.md:54-68,85` | `:54-65,84` | `:84` 仍写明 `assistant/message` 记录每次成功调用（含 content-less 与 `max-tokens`），空 content 不进派生历史 |

`dsh-llm/lib/types/assistant-stream.d.ts` 的 `:16-35`（三种 packed run 类型）、`:70`（`expandAssistantStream`）、`:77`（`isTokenDelta`）、`:101,115`（首 token 时间）位置几乎未动；`dsh-llm/lib/index.js` 里对应实现在 `:1306`（`expandAssistantStream`）、`:1411`（`runFirstTokenTime`）、`:1430-1432`（`assistantStreamFirstTokenTime`）。`'assistant/chunk'` 仍只出现在 `dsh-session-format-v0-to-v1/src/*` 与 `dsh-session-format-v1-to-v2/src/*` 迁移代码里，运行时不发射。§7 的 `AssistantMessage.content: readonly ContentBlock[]` 在 `dsh-llm/lib/types/message.d.ts:152,172-175`（`ContentBlock` 见 `lib/types/types.d.ts:133`）；`tool/call` 的 append 在 `dsh-tools/src/batch.ts:243-250`（`prepare` 之前），`'Error: tool call aborted before dispatch'` 另在 `batch.ts:273`（`BatchSettlement.skip` 内联，先补 `tool/call` 再 commit `tool/result`）。

**新增事实**：`dsh-agent-loop/README.zh.md:101` 明确 live 帧的终态 outcome——最终组装或 message append 失败时 `aborted`，`committed` 出现在 durable `assistant/message` 之后；与 §6 第 3 行“`end` frame 在 `assistant/message` commit 之后”一致。

### 8.2 dsh-tui 0.21.3：`lib/types/*.js` → `lib/bundle/chunks/*.js`

| 原 TUI 引用 | 0.21.3 | 行为 |
|---|---|---|
| `lib/types/dsh-adapter/backend/session.js:254-272`（订阅两条） | `lib/bundle/chunks/chunk-IGTC5ICZ.js:3650`（`session/event`）、`:3802`（`agent/assistant-stream`） | 不变；`:3806` 另有一条 `llm/stream` 订阅，与本文无关 |
| `lib/types/dsh-adapter/backend/translate.js:145-157`（`deltaOf`） | `chunk-IGTC5ICZ.js:3541,3584` | 仍只保留 `kind/text` |
| `…/translate.js:400-419`（`applyAssistantMessage`） | `chunk-IGTC5ICZ.js:6109-6175` | `:6115` `reasoningText = blocks.filter(reasoning).join('')` 覆盖同一行；`:6167` backstop 封口 |
| `lib/types/channel/projection.js:503-545,598-611`（live reasoning 追加 / 结算覆盖） | `chunk-IGTC5ICZ.js:6025-6065`、`:6167-6171` | `reasoning-delta` → `ensureReasoning` 追加；`text-delta` → `settleLiveReasoning("first text token")` |
