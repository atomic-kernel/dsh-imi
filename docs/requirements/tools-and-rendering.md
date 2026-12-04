# 工具与渲染

## 总则

- 所有工具调用和结果都要显示；查不到 `callId` 的孤立 result 除外（只记 warning，不发气泡）。
- 仅 bash、read、write、edit、问卷、子 agent 工具做专门格式；其他工具用通用格式。
- `tool/call` 是调用展示来源；`assistant/message` 的 tool-call block 只用于预登记 callId/name/args。
- A 的 0.5s 窗口内，call 及其结果会并入 A；窗口外的 call 各自成为独立块 B；已关闭块的结果成为 C。见 [完整块与输出顺序](output-flow.md)。
- 参数默认截断前 100 字符（YAML 可配）；输出按行数限制。
- 结果行数由 `/show-tools-result` 控制；参数行数由 `/show-tools` 控制。

## bash

```text
[bash] (命令第一行，默认截断 100 字符
命令第二行，默认截断 100 字符
命令第三行)
<输出>
```

- 命令行的行数由 `/show-tools <regex> <行数>` 控制；`-1` 不限制；只对 bash 生效。
- 输出：
  - 没有 stdout/stderr：`（无输出）`
  - 有 stdout、无 stderr：stdout
  - 有 stderr：stdout + `[stderr]` + stderr
- 最终状态行只在需要时显示：
  - `[exit code: N]`（非 0）
  - `[still running after xxxxms; moved to background job bash-xxxxx]`
  - `[killed by signal: SIGXXX]`
- 最终状态行不计入结果行数。
- bash 结果行数按 `ceil(limit/2)` 分给 stdout 和 stderr；`limit=0` 时只显示最终状态行，并显示 `[exit code: 0]`。
- A 窗口内返回的 bash 结果并入 A；未吸收的 call 走 B；B 窗口外返回的结果走 C。

## read / write / edit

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

- 文件名优先取工具结果的结构化路径，缺失时回退到参数路径。
- 内容行数由 `/show-tools-result` 控制。
- read/write/edit 优先使用工具结果的结构化信息（行号、写入内容、diff）；缺失时回退到结果正文。

## 通用工具

```text
[工具名] (raw 结构化参数)
<工具输出>
```

- 参数默认压空白并截断 100 字符；空参数省略括号。
- 输出取 `tool/result` 的 text block；空输出只显示头部。
- 错误显示 `[工具失败]` 和 `error.name: code — detail`。
- 超时/取消没有独立状态，按错误文本显示。

## 问卷与子 agent

- 问卷工具特殊处理；具体展示格式由实现定稿。
- 子 agent 自身输出屏蔽；主 agent 与子 agent 的交互（list、wait、发消息、收结果）要显示。
- 具体工具名和格式由实现映射；不要把子 agent 内部 transcript 全部搬进主窗口。

## 显示控制命令

```text
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] <行数>
```

- `/show-tools`：过滤显示哪些工具；参数行数只对 bash 多行命令生效；`-1` 不限制。
- `/show-tools-result`：过滤哪些工具显示结果；结果行数限制；`-1` 不限制。
- `/show-thinking`：控制是否显示思考；行数限制；`-1` 不限制。
- 默认值、过滤叠加/持久化语义在实现前统一确认。
