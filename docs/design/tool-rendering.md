# 工具渲染

> 负责把 `tool/call` 和 `tool/result` 渲染成文本。
> 块归属、0.5s 窗口和发送顺序见 [输出状态机、FIFO 与发送链](output-flow.md)。

## 输入

- `tool/call`：name、arguments（JSON 字符串）、callId、turn/step；这是工具调用的展示来源。
- `tool/result`：message.content 的 text block、`isError`、`error`、`meta`。
- `assistant/message` 的 tool-call block 只用于预登记 `callId → name/args`，不直接渲染。
- `tool/result` 不带工具名，用 callId 回查。
- 参数默认压空白并截断 `toolArgMaxChars`（默认 100）。
- 输出行数由 `/show-tools-result` 控制；参数行数由 `/show-tools` 控制。

## 特殊工具

### bash

```text
[bash] (命令行 1
命令行 2
命令行 3)
<输出>
```

- 命令行每行截断 `toolArgMaxChars`；行数由 `/show-tools <regex> <n>` 控制；`-1` 不限制。
- 输出：
  - 无 stdout/stderr：`（无输出）`
  - stdout only：stdout
  - stderr：stdout + `[stderr]` + stderr
- 最终状态行：
  - 非 0：`[exit code: N]`
  - 后台：`[still running after xxxxms; moved to background job bash-xxxxx]`
  - 信号：`[killed by signal: SIGXXX]`
- 最终状态行不占结果行数。
- 结果行数 `L`：stdout/stderr 各 `ceil(L/2)` 行；`L=0` 时只显示最终状态行，并显示 `[exit code: 0]`。
- 结果行数 `-1` 不限制。

**实现风险**：DSH bash 结果是否保留 stdout/stderr 分离尚未完全确认；如果只有合并文本，`[stderr]` 段需要降级或从原始输出解析。见 [open-questions.md](open-questions.md)。

### read / write / edit

```text
[read] 文件名
<读取内容>
```

```text
[write] 文件名
<写入内容>
```

```text
[edit] 文件名
<修改内容/diff>
```

- 文件名取 `file_path`。
- read 显示读取正文；write 显示写入内容；edit 显示 old/new diff。
- 结果行数由 `/show-tools-result` 控制。
- 是否保留 DSH 的行号/前缀，按最小实现决定。

### 问卷

- 问卷工具不重复画普通 tool 卡；它和审批/问卷交互面板共用一次展示。
- 具体格式由交互层决定；避免“工具卡 + 问卷提示”重复。

### 子 agent

- 子 agent 自身 transcript 屏蔽。
- 主 agent 与子 agent 的交互工具（list/wait/send/receive result）显示调用和结果。
- 具体工具名和结果摘要由实现映射；不要把子 agent 内部所有消息搬进主窗口。

## 通用 fallback

```text
[工具名] (raw 参数)
<输出>
```

- 参数 JSON 压空白，截断 `toolArgMaxChars`；空参数省略括号。
- 输出取 `tool/result` 的 text block；空输出只保留头部。
- 错误：

```text
[工具失败] 工具名(raw 参数) · 1.2s
<error.name>: <error.code> — <detail>
```

- 超时/取消没有独立状态，按 error 文本显示。
- 时长 = `result.time - call.time`。

## 行数/截断

- 参数：`toolArgMaxChars`，默认 100。
- 结果：`/show-tools-result <regex> <n>`，默认待定；`-1` 不限制。
- 单行超过 1000 字符：截断并标注。
- 块的总长由 backend 按平台限制分段；core 不再使用 `maxReplyChars`。
- ANSI/颜色：dsh-imi 输出纯文本，不做颜色；保留 diff 的 `+/-` 前缀。

## 过滤命令

```text
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] <行数>
```

- `/show-tools`：显示哪些工具调用；参数行数只对 bash 多行命令生效；`-1` 不限制。
- `/show-tools-result`：显示哪些工具结果；结果行数限制；`-1` 不限制。
- `/show-thinking`：是否显示思考；行数限制；`-1` 不限制。
- 过滤在渲染时应用；已发送的文本不被后续命令重写。
- 默认值、过滤叠加、持久化语义见 [open-questions.md](open-questions.md)。

## 工具生命周期

- `tool/call` 是工具调用的展示来源；`assistant/message` 的 tool-call block 只用于预登记 callId/name/args。
- 在 A 的 0.5s 窗口内，`tool/call` 及其 `tool/result` 追加到 A；窗口外的 call 各自成为 B。
- B 的结果在窗口内返回就并入 B；已关闭块的结果成为 C。
- 查不到 callId 的孤立 result 不渲染气泡，只记 warning。
- 多个 call 按 `tool/call` 发生顺序；并行结果按 model order 提交。
- 不做“运行中原地更新”：dsh-imi 的气泡不可编辑；运行状态由 footer 表示。
