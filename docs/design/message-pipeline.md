# 消息流水线

## 事件订阅

| 事件 | 用途 |
|---|---|
| `session/event` `assistant/message` | 主要输出：按 content block 渲染，触发 0.5s 工具窗口 |
| `session/event` `assistant/attempt` | 失败/中止尝试的半截内容 |
| `session/event` `tool/call` | 记录 callId → name/args/dispatch；不重复渲染 |
| `session/event` `tool/result` | 按 callId 合并到工具块或单独结果块 |
| `session/event` `step/start` | ttft 的 t0 |
| `session/event` `turn/end` | 回合结束，flush FIFO |
| `session/event` `request/context` | ctx 分母 contextWindow |
| `agent/created` | 重新钉主 agent 实例 |
| `agent/status` | 主 agent 状态变化；发送 `[状态变更]` |
| `sessionProjections`（可选） | 优先读 contextPressure/contextBreakdown |

> 只用 `assistant/message` 非流式，不订阅 `agent/assistant-stream` 作为主输出。

## 1. assistant/message → 完整块

```text
on assistant/message:
  blocks = message.content（有序）
  if blocks 中没有 tool-call:
      render 所有 reasoning/text block → 一个完整块
      emitCompleteBlock()
  else:
      start ToolSettleBatch(blocks, 0.5s)
```

- 一条 assistant/message = 一个 step = 一个基础气泡。
- 多个 reasoning/text block 在同一个气泡内按顺序渲染。
- tool-call 不拆成多条 assistant/message。
- 空 content 跳过。
- `assistant/attempt` 用它的 stream 渲染 reasoning/text；没有 tool-call 时按一个块处理。

## 2. 工具 0.5s 窗口

```text
on assistant/message with tool-calls:
  batch = { calls, results: Map, deadline = now + toolSettleDelayMs }
  schedule(batch)

on tool/result:
  call = byCallId(result)
  if call in batch && now < deadline:
      batch.results[callId] = result
  else:
      emitToolResultBlock(result)

on batch deadline:
  text = thinking/text blocks
  for call in batch.calls:
      text += renderCall(call)
      if batch.results[callId]: text += renderResult(result)
  emitCompleteBlock(text)
  // 未返回的 result 之后按 tool/result 单独成块
```

- 无 tool-call：不等待 0.5s。
- 有 tool-call：整个消息块都等 0.5s，包含 thinking/text。
- 多个 call 共享一个窗口；call 顺序保留。
- 快结果挂到对应 call 下；慢调用只留调用。
- 0.5s 后返回的结果是新的完整块，标题用 `[工具名 输出]`（或等价格式）。
- `toolSettleDelayMs = 0` 时窗口为 0：立即发调用块，结果全部后发。

## 3. 完整块 → output-interval FIFO

```text
emitCompleteBlock(text):
  if outputIntervalSec == 0:
      sendNow(text)
  else:
      fifo.push(text)
      ensureTimer()
```

- FIFO 元素是最终正文；footer 在发送时加。
- 定时器到点：
  ```text
  if fifo empty: return
  blocks = fifo.splice(0)
  sendNow(merge(blocks))
  ```
- 合并格式：按顺序拼接，块之间空行或统一分隔；具体格式见 tool/render 文档。
- `outputIntervalSec = 0`：不建 FIFO、不建定时器。

### 特例

1. **用户发非实时消息**
   - 立即 `flushFifo()`。
   - 若 FIFO 为空，设 `flushNext = true`；下一个完整块到达时直接 `sendNow`，然后清标志。
   - 不能只“把 interval 调 0，发一次再调回”；FIFO 为空时下一个块会重新等 interval。
2. **`turn/end`**
   - 立即 flush 当前 FIFO。
   - 最终正文可能是 running footer；随后 `[状态变更] idle` 作为最终底栏，允许。
   - 如果 FIFO 为空，不需要额外 send。

## 4. 发送链与 footer

所有发送走同一条串行链：

```text
sendChain = sendChain.then(async () => {
  text += footer(status, metrics)   // 普通正文
  await backend.send(text)
})
```

- 状态变更：
  ```text
  on agent/status(next):
      lock/serial:
          status = next
          await backend.send(`[状态变更] ${next}`)
  ```
- 允许的结果：
  - 正文 running footer → `[状态变更] idle`
  - `[状态变更] idle` → 正文 idle footer
- 不允许：
  - `[状态变更] idle` → 正文 running footer
- 串行链 + 发送时构建 footer 保证不会出现第三种。
- `[状态变更]` 不进 output-interval FIFO，但仍走串行链。
- 实时命令直接走串行链，不进 FIFO。

## 5. 发送失败

- `imi_backend_send()` 返回 false：记日志，再发一条“消息发送失败”气泡；这条也 false 就只记日志。
- 不重放、不重试。
- 审批/问卷提示发送失败：立即 fail-closed，不等超时。
- 失败通知本身也走串行链，避免乱序。

## 6. 命令与输出

- `/output-interval`：设置 `outputIntervalSec`；0 立即发送；>0 重启/启动定时器。
- `/show-tools`、`/show-tools-result`、`/show-thinking`：实时改渲染配置；只影响之后的块。
- 命令回复直接发送，不进 FIFO。
- tool 结果块/状态块/错误块都按“完整块”处理。

## 7. 顺序与并发

- `assistant/message` 到达顺序 → 块生成顺序 → FIFO 顺序 → `sendChain` 顺序。
- 工具结果可能在 0.5s 窗口内或之后到达；窗口内合并，窗口外新块。
- 状态事件与正文发送通过串行链互斥。
- FIFO 合并与状态变更都在同一事件循环；定时器回调要防止重入。
- 所有定时器 `unref`，不阻止进程退出。

## 8. 与工具渲染的关系

- 本文件负责“何时发、合并/延迟、底部状态”。
- 每个工具的文本格式见 [tool-rendering.md](tool-rendering.md)。
- 指标计算公式见 [metrics-status.md](metrics-status.md)。
- 未决边界见 [open-questions.md](open-questions.md)。
