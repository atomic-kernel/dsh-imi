# 消息与输出

## 输入

backend 负责过滤和加工；core 只收到有效文本。

- 私聊 bot：对端消息。
- 群里真正 `@bot`：以平台 mention 元数据为准；fake-tui 必须显式 `@`。
- `allowedUsers` 非空时按用户名白名单过滤。
- 忽略 bot 自己、系统事件、纯附件、剔除 `@bot` 后为空的消息。
- 文字 + 附件只送文字。
- 剔除正文里的 bot mention；其他用户 `@` 保留。
- 引用回复拼成：

```text
> 引用内容（一行或多行，以 "> " 开头）
正文
```

backend 可以决定引用内容是否带发送者、截断长度等；引用块必须使用 `> ` 行。

## 控制输入

- 普通消息和命令原样交给 core；模型能看到完整引用块。
- 只有待处理审批/问卷消费输入时，core 去掉开头连续的 `> ` 行，用剩余正文解析答案。
- 引用内容不参与答案。
- `/cancel` 只有裸命令生效；`引用 + /cancel` 不取消。
- 引用 + `/status` 这类命令按普通消息进 agent，不执行命令。

## 输出模型

- 使用 `assistant/message`（非流式）；一条 `assistant/message` = 一个 step。
- 一条 `assistant/message` 默认渲染成一个气泡；content 里的多个 reasoning/text block 在同一条气泡内按顺序展示。
- 一条 message 可以有多个 reasoning/text block，也可以有多个 tool-call block；tool-call 不单独拆成多条 message。
- `assistant/attempt` 也要处理，用于失败/中止尝试的半截内容。
- 接受一个 step 的思考/文本等到 step 结束；不追求逐 token 实时输出。

## 工具 0.5s 合并

- `assistant/message` 没有 tool-call：立即结算为一个完整块。
- 有 tool-call：整个消息块（thinking/text/calls）进入 0.5s 等待窗口（YAML 可配）。
- 窗口内返回的 `tool/result` 挂到对应 call 下；未返回的只保留 call。
- 0.5s 到点：输出一个气泡 = thinking/text + 所有 call（按顺序）+ 已返回的 result。
- 0.5s 之后返回的 result：各自作为新的完整块。
- 同一个 assistant/message 的多个 tool-call 共享一个等待窗口。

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

## 输出间隔与 FIFO

- `/output-interval <秒>` 设置气泡发送间隔；`0` 表示立即发送，不使用 FIFO。
- FIFO 元素是已经渲染好的最终文本，不是结构化 block。
- 生产者只在块完整后入队；半截思考/文本留在生产者缓冲区。
- 定时器到点：把 FIFO 当前内容按顺序合并成一次 `imi_backend_send()`。
- 特例：
  1. 用户发非实时消息后：立即 flush 当前 FIFO；如果 FIFO 为空，下一个完整块立即发送（one-shot）。
  2. `turn/end`：立即清空 FIFO 并发送。
- 实时命令、状态变更气泡、错误等直接发送，不进 output-interval FIFO。

## 状态与底栏

- 状态变化即时发送：

```text
[状态变更] running
[状态变更] idle
```

- 其它气泡带底栏：

```text
ctx xxk/xxk(xx%) · running/idle · xx tps · ttft xxs
```

- 状态变更气泡不带底栏；它本身可以作为上一条正文的最终“底栏”。
- 状态和正文发送必须串行化，避免出现：

```text
[状态变更] idle
正文 footer: running
```

- 允许：

```text
正文 footer: running
[状态变更] idle
```

或：

```text
[状态变更] idle
正文 footer: idle
```

- 合并后的 FIFO 气泡只放一个底栏；状态和指标在发送时读取。
- 状态事件只关注主 agent；单 agent 的 `agent/status` 严格交替，不需要去抖。
