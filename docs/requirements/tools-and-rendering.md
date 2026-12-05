# 工具与渲染

> 本文只写渲染文本、截断和 `/show-*` 的渲染效果；块的生成/可见性/顺序/FIFO/footer 见
> [完整块与输出顺序](output-flow.md)，命令语法/默认值/回复见 [命令与配置](commands-and-config.md)。

## 1. 总则

- 所有工具调用和结果默认都要渲染，但问卷工具例外：按第 11 节专用格式，不显示普通工具卡，也不受 `/show-tools`/`/show-tools-result` 影响。调用/结果的可见性顺序和孤立结果处理见 [完整块与输出顺序](output-flow.md)。
- 仅 bash、read、write、edit 做专门格式；问卷走专用格式（第 11 节）；其它工具用通用 fallback。
- 工具调用先显示调用信息；结果到达后显示结果。
- 参数压空白并截断 `toolArgMaxChars`（默认值见 [命令与配置](commands-and-config.md) §5）。
- 结果最多 N 行，由 `/show-tools-result` 控制；`-1` 不限制，`0` 只显示头部。
- 截断标记：行截断追加一行 `…`；单行超过 1000 字符截断并追加 `…`。
- 输出纯文本，不做 ANSI 颜色；diff 保留 `+/-` 前缀（如果结果文本里有）。
- 不显示工具时长；不做 stdout/stderr 拆分；不做结构化 diff 渲染。

## 2. bash

```text
[bash] (命令行 1
命令行 2)
<输出>
```

- 命令行来自调用参数；每行截断 `toolArgMaxChars`，显示行数由 `/show-tools` 控制；`-1` 不限制，`0` 只显示 `[bash]`。
- 输出直接使用工具结果文本；**不解析、不拆分 stdout/stderr**，也不额外生成
  `[exit code]` / 后台 / signal 行（宿主文本里有什么就显示什么）。
- 没有输出文本时显示 `（无输出）`。
- 结果行数由 `/show-tools-result` 控制；超出时保留前 N 行并追加 `…`。
- 结果行数 `0` 时只显示头部。

## 3. read / write / edit

```text
[read] 文件名
<读取内容>
```

```text
[write] 文件名
<结果文本>
```

```text
[edit] 文件名
<结果文本>
```

- 文件名优先取结果里的路径，缺失时取参数路径；都没有时省略文件名。
- read 显示结果文本；空结果 `（无输出）`。不额外添加行号（宿主文本已有行号就保留）。
- write/edit 只显示结果文本；write 空结果 `（已写入）`，edit 空结果 `（已修改）`。
- 不做专门 diff 渲染；结果文本里有 diff 就原样显示。
- 结果行数由 `/show-tools-result` 控制。

## 4. 通用工具

```text
[工具名] (raw 参数)
<工具输出>
```

- 参数压空白、截断 `toolArgMaxChars`；空参数省略括号。
- 输出取工具结果文本；空输出只显示头部。
- 错误：

```text
[工具失败] 工具名(raw 参数)
<错误文本>
```

- 错误文本优先用 `name: code — detail` 拼装；字段缺失时用结果文本；
  结果文本也为空时用 `（未知错误）`。
- 超时/取消没有独立状态，按错误文本显示。
- 不显示时长。

## 5. 独立工具结果

独立结果（C）的文本格式：

```text
[工具结果] 工具名
<结果文本>
```

- 错误时用 `[工具失败] 工具名`。
- 不重复参数/调用头；工具名取调用记录，缺失时用 `工具`。
- 空结果 `（无输出）`；错误文本按第 4 节。

## 6. 尝试

模型失败/中止/重试时有可见内容：

```text
[尝试]
<思考/正文>
```

- 顺序：思考在前，正文在后；没有内容不发。
- 不加失败/中止标记；不合并同一 step 的多次尝试；每次一条。
- 思考显示由 `/show-thinking` 控制；正文不额外截断（交给 backend 分段）。

## 7. 思考

```text
[思考] · 12s
<思考文本>
```

- 同一助手消息的多个思考块按顺序用换行连接。
- 思考时长取整数秒；>= 1s 时显示在 `[思考]` 后（` · 12s`），无法计算时省略。dsh-imi 按 dsh-tui 的“累计活跃区间”口径，用 `assistant/message` 的 `data.stream` 时间重建；与 dsh-tui 的本地 wall clock 可能有少量偏差。见 [思考显示与计时](../research/dsh-tui-thinking.md)。
- 同一消息有多个思考段时，时长按整段合并后的时长显示。
- `/show-thinking` 控制是否显示和显示行数。
- 超出保留前 N 行并追加 `…`；`-1` 不限制；`0` 只显示 `[思考]`。
- 关闭思考后，只有思考、没有正文/工具的助手消息不发气泡。
- 思考作为助手气泡的一部分渲染。

## 8. 异步通知

source → 标签映射（哪些来源展示见 [完整块与输出顺序](output-flow.md) §4.1）：

| source | 标签 |
|---|---|
| `tool-jobs` | `[任务]` |
| `subagent-settled` | `[子 agent]` |
| `agent-message` | `[agent]` |
| `team-message` | `[team]` |
| `webhook` | `[webhook]` |
| `schedule` | `[schedule]` |

- 格式：`[标签]\n<消息文本>`。
- 消息文本最多 20 行，超出追加 `…`。
- `subagent-settled` 受 `/show-subagent-result` 控制；off 时整条不显示。
- 不做 `tool-jobs` / `subagent-settled` 去重；不做其它来源扩展。
- 空消息不渲染；N 的块/聚合/footer 行为见 [完整块与输出顺序](output-flow.md) 第 4 节。

## 9. 压缩块

压缩开始：

```text
[压缩] 已开始压缩。
```

压缩摘要：

```text
[压缩摘要]
<摘要全文>
```

- 压缩块的生成/可见性/FIFO/footer/零间隔见 [完整块与输出顺序](output-flow.md)；本文只定义文本。
- 摘要全文由宿主提供，不截断、不做二次摘要；`/compact` 回执不受 `/show-compact` 影响。
- `K_summary` 从 `compaction/summary` 渲染；随后的 `compact-checkpoint` user/message 不重复显示（见 output-flow）。

## 10. `/show-*` 的渲染效果

命令语法、默认值、成功/错误回复见 [命令与配置](commands-and-config.md) §3；这里只定义渲染影响：

- `/show-tools` 按工具名（JS 正则、区分大小写）决定调用是否可见，并控制 bash 命令行显示行数。
- `/show-tools-result` 只在对应调用可见时生效，按工具名决定结果是否可见和显示行数。
- `/show-thinking` 控制思考块是否渲染及行数。
- `/show-compact` 控制 K_summary 是否渲染；K_start 总是渲染。
- `/show-subagent-result` 控制 `[子 agent]` 结论是否渲染；主 agent→子 agent 的 tool/call 不受影响。
- 行数 `-1` 不限制，`0` 只显示头部；输出为空时按各节规则。
- 只影响之后渲染的内容，不重写已发出的气泡；不持久化。
- 问卷不受 `/show-tools`/`/show-tools-result` 影响；见第 11 节。

## 11. 问卷

问卷使用专用格式，不走普通工具卡：

- `ask_user_question` 的 `tool/call` 和 `tool/result` 不渲染为工具卡，不出现在 A 的工具段、B 或 C 中；不受 `/show-tools`/`/show-tools-result` 影响。块级隐藏规则见 [完整块与输出顺序](output-flow.md) §2。
- 问卷提示由核心按 [审批与问卷](interactions.md) §3.1 实时发送，不带 footer，不进入 FIFO、不参与聚合；格式固定为 `[问卷] (<n>/<N>) <问题>` + 选项 + `/reply <自定义回答>`。
- 问卷答案/工具结果不回显为工具结果；用户只看到提示、指导气泡和后续对话。
- 问卷不使用 `/show-tools-result` 的行数/过滤；题干和选项由宿主提供，dsh-imi 只加页号和序号。

## 12. 不变量

1. bash 不拆分 stdout/stderr，不解析 exit code。
2. 工具参数/结果的行数/截断可配置。
3. 问卷不重复普通工具卡，且不受 `/show-*` 影响；子 agent 内部 transcript 不搬进主窗口。
4. 过滤只影响之后渲染的内容，不重写已发出的气泡。
5. 工具可见性先 call 后 result；call 不可见时 result 不渲染（语义见 output-flow）。
6. 问卷等待时只接受选项序号、`/reply <自定义回答>` 和 `/esc`；其它输入回指导气泡。
