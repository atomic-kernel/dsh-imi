# 完整块与输出流控

> 本文同时包含对外行为和内部实现约束，不再拆成 requirements/design 两份。
> 工具文本格式见 [tool-rendering](../design/tool-rendering.md)；状态/底栏见 [status-footer](status-footer.md)。

## 1. 输出总览

```text
完整块 -> FIFO 队列 -> 延迟聚合 -> imi_backend_send()
```

- **完整块**是一个不会再被追加内容的最小输出单元；只有完整块才能进入 FIFO。
- FIFO 元素是已经渲染好的纯文本，不是结构化 block；半截思考/文本留在生产者缓冲区。
- `output-interval = 0`：没有 FIFO、没有定时器，每个完整块立即发送。
- `output-interval > 0`：定时器到点，把 FIFO 当前内容按顺序合并成一个气泡发送。
- footer 不在 FIFO 文本里，发送时再追加；见 [status-footer](status-footer.md)。
- 实时命令、`[状态变更]`、错误等不进入 output-interval FIFO，但仍走串行发送链。

### 1.1 事件与生产者

| 事件 | 作用 |
|---|---|
| `session/event` `assistant/message` | 主要输出；一个 step 一条，生成思考/文本/工具块 |
| `session/event` `assistant/attempt` | 失败/中止尝试的半截内容 |
| `session/event` `tool/result` | 按 `callId` 合并到 0.5s 窗口或单独结果块 |
| `session/event` `tool/call` | 记录 callId → name/args/dispatch，不重复渲染 |
| `session/event` `turn/end` | flush FIFO |
| `agent/status` | 状态变更；不进 FIFO，见 [status-footer](status-footer.md) |
| `session/event` `step/start` / `request/context` | 指标/ctx；见 [status-footer](status-footer.md) |

- 发送统一走串行链；状态变更和正文互斥，见 [status-footer](status-footer.md)。

## 2. 完整块的定义与来源

### 2.1 assistant/message

- 使用 `assistant/message`（非流式）；一条 message = 一个 step。
- 一条 message 默认是一个基础气泡。
- content 里的多个 reasoning block **合并为一个思考块**，并带这一 step 的思考时长；这与 dsh-tui 合并同一 step 的思考行一致。
- content 里的多个 text block 按顺序合并为正文；不会按 block 拆成多个气泡。
- tool-call block 参与 0.5s 工具窗口；见 2.2。
- `assistant/attempt` 用它的 stream 渲染思考/文本，作为一个完整块；失败提示另计。

### 2.2 工具 0.5s 窗口

- assistant/message 没有 tool-call：立即结算为完整块。
- 有 tool-call：整个消息块（思考/文本/calls）进入 0.5s 等待窗口（YAML `toolSettleDelayMs`，默认 500ms）。
- 窗口内返回的 `tool/result` 挂到对应 call 下；未返回的只保留调用。
- 窗口到点：输出一个完整块 = 思考/文本 + 所有 call（按顺序）+ 已返回的 result。
- 窗口之后返回的 result：各自作为新的完整块。
- 同一个 assistant/message 的多个 tool-call 共享一个窗口。

示例：调用 A、B；A 在窗口内返回，B 在窗口后返回。

```text
气泡 1
[思考] <时间>
<思考内容>

[A] <参数>
<A 输出>

[B] <参数>
```

```text
气泡 2
[B 输出]
<B 输出>
```

- `toolSettleDelayMs = 0`：窗口为 0，立即发调用块，结果后发。
- 空 content 的 assistant/message 跳过。

### 2.3 状态变更不是 output-interval 完整块

- `[状态变更] running/idle` 是实时控制消息，不进 FIFO。
- 它和正文共享串行发送链；状态/底栏顺序见 [status-footer](status-footer.md)。

## 3. FIFO 与延迟聚合

```text
emitCompleteBlock(text):
  if outputIntervalSec == 0:
      sendNow(text)
  else:
      fifo.push(text)
      ensureTimer()

on timer:
  if fifo empty: return
  blocks = fifo.splice(0)
  sendNow(merge(blocks))
```

- 合并按 FIFO 顺序拼接；块之间用统一分隔（空行或渲染层约定的分隔）。
- 一次定时触发只调用一次 `imi_backend_send()`；backend 负责物理分段。
- FIFO 清空后定时器不重复发送。
- 所有定时器 `unref`。

### 3.1 特例

1. **用户发非实时消息后**
   - 立即 flush 当前 FIFO。
   - 如果 FIFO 为空，设 one-shot `flushNext = true`；下一个完整块到达时直接发送，然后清标志。
   - 不能只“把 interval 调 0，发一次再调回”；FIFO 为空时下一个块会重新等 interval。
2. **`turn/end`**
   - 立即 flush 当前 FIFO。
   - 最终正文 footer 可能是 running；随后 `[状态变更] idle` 可作为最终底栏。
3. **实时命令/状态/错误**
   - 直接走串行发送链，不进 FIFO。

## 4. 批量工具结果

- 0.5s 窗口内快结果合并到调用块；窗口外结果单独成块。
- 批量工具块与普通正文一样渲染成字符串后进入 FIFO。
- 工具输出行数/参数截断由 `/show-tools`、`/show-tools-result`、`toolArgMaxChars` 控制；见 [tool-rendering](../design/tool-rendering.md)。
- 工具结果晚到不会回头修改已发出的调用块；后端不支持编辑气泡。

## 5. 命令

- `/output-interval <秒>`：设置 `outputIntervalSec`；0 立即发送，>0 启用 FIFO。
- `/show-tools`、`/show-tools-result`、`/show-thinking`：实时改渲染配置，只影响之后的块。
- 命令回复不进 output-interval FIFO。

## 6. 失败与顺序

- `imi_backend_send()` false：记日志，再发一条“消息发送失败”气泡；这条也 false 就只记日志。
- 不重放、不重试。
- 审批/问卷提示发送失败：立即 fail-closed。
- 输出顺序：完整块生成顺序 → FIFO 顺序 → 串行发送链顺序。
- 状态变更与正文发送互斥；见 [status-footer](status-footer.md)。
