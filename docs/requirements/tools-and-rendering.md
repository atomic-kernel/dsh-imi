# 工具与渲染

> 本文只写用户最终看到的工具文本。工具何时单独成泡、何时并入助手气泡见
> [完整块与输出顺序](output-flow.md)。

## 1. 总则

- 所有工具调用和结果默认都要显示；`/show-tools*` 过滤见第 8 节。
  查不到对应调用的孤立结果只记警告，不发气泡。
- 可见性顺序：先 `/show-tools` 判断调用；调用不可见时，它的结果也不显示，不能出现只有 result 的气泡。调用可见时，才用 `/show-tools-result` 判断结果。
- 仅 bash、read、write、edit 做专门格式；其它工具用通用 fallback。
- 工具调用先显示调用信息；结果到达后显示结果。
- 已经发出的气泡不原地更新：结果晚到就单独发结果气泡。
- 参数默认压空白并截断 `toolArgMaxChars`（默认 100）。
- 结果默认最多 20 行；由 `/show-tools-result` 控制；`-1` 不限制，`0` 只显示头部。
- 截断标记：行截断追加一行 `…`；单行超过 1000 字符截断并追加 `…`。
- 输出纯文本，不做 ANSI 颜色；diff 保留 `+/-` 前缀（如果结果文本里有）。
- 不显示工具时长；不做 stdout/stderr 拆分；不做结构化 diff 渲染。

## 2. bash

```text
[bash] (命令行 1
命令行 2)
<输出>
```

- 命令行来自调用参数；默认显示 1 行，每行截断 `toolArgMaxChars`。
- 显示行数由 `/show-tools` 控制；`-1` 不限制，`0` 只显示 `[bash]`。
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

调用气泡已经发出、或没有可接收的调用气泡时：

```text
[工具结果] 工具名
<结果文本>
```

- 错误时用 `[工具失败] 工具名`。
- 不重复参数/调用头；工具名取调用记录，缺失时用 `工具`。
- 空结果 `（无输出）`；错误文本按第 4 节。
- 查不到调用记录的孤立结果不发气泡，只记警告。
- 独立结果也必须先通过 `/show-tools`：对应调用被 `/show-tools` 过滤掉时，结果不发（即使 `/show-tools-result` 匹配）。
- 调用已发出/已关闭的独立结果按本节显示；调用名通过 `/show-tools` 且结果通过 `/show-tools-result` 才渲染结果。

## 6. 尝试

模型失败/中止/重试时有可见内容：

```text
[尝试]
<思考/正文>
```

- 顺序：思考在前，正文在后；没有内容不发。
- 不加失败/中止标记；不合并同一 step 的多次尝试；每次一条。
- 思考显示由 `/show-thinking` 控制；正文不额外截断（交给 backend 分段）。
- 在聚合模式下作为普通完整块参与合并；不单独改变 idle 规则。

## 7. 思考

```text
[思考] · 12s
<思考文本>
```

- 同一助手消息的多个思考块按顺序用换行连接。
- 思考时长取整数秒；>= 1s 时显示在 `[思考]` 后（` · 12s`），无法计算时省略。计算口径见 [思考显示与计时](../research/dsh-tui-thinking.md)。
- 同一消息有多个思考段时，时长按整段合并后的时长显示。
- `/show-thinking` 控制是否显示和显示行数；默认 on、20 行。
- 超出保留前 N 行并追加 `…`；`-1` 不限制；`0` 只显示 `[思考]`。
- 关闭思考后，只有思考、没有正文/工具的助手消息不发气泡。
- 思考是助手气泡的一部分，不单独出 footer。

## 8. 异步通知

展示下面六类来源，其它来源忽略：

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
- 空消息不发；N 是普通完整块，进入 OutputFifo，可以和其他块聚合；footer 在 flush 时生成。
- 异步通知不恢复临时零间隔；N-only idle 时由 idle footer 作为 idle 提示，不额外发 D。见 [完整块与输出顺序](output-flow.md) 第 4 节。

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

- `compaction/start` 产生压缩开始块 `K_start`，总是显示。
- `compaction/summary` 产生压缩摘要块 `K_summary`；仅 `/show-compact` 为 on 时显示。
- 两者都是普通完整块，进入 OutputFifo，footer 在 flush 时生成；不是状态提示。
- `K_start` 是压缩零间隔的第一个块；`K_summary` 是最后一个块，interval 在 `compaction/end` 恢复。
- 摘要全文由宿主提供，不截断、不做二次摘要；`/compact` 回执不受 `/show-compact` 影响。
- `K_summary` 从 `compaction/summary` 渲染；随后的 `compact-checkpoint` user/message 不重复显示。

## 10. 显示控制命令

```text
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] <行数>
/show-compact [on/off]
/show-subagent-result [on/off]
```

- 默认：`/show-tools` = `.*` + 1 行；`/show-tools-result` = `.*` + 20 行；
  `/show-thinking` = on + 20 行。
- 正则按 JS 语法，区分大小写，匹配工具名。
- 最后一次设置覆盖前一次；只影响之后渲染的内容，不重写历史气泡。
- 不持久化；重启/新窗口恢复默认。
- 非法正则或参数错误回错误，保持旧设置。
- `/show-tools` 先决定调用是否可见；只有调用可见时，`/show-tools-result` 才决定结果是否可见。
- 调用被 `/show-tools` 过滤掉时，结果也不显示，不能出现只有 result 的气泡；独立结果 C 也必须先通过 `/show-tools`。
- 两个正则都按工具名匹配；`/show-tools-result` 不覆盖 `/show-tools` 的调用过滤。
- `/show-subagent-result [on/off]`：控制 `[子 agent]` 结论通知，默认 on；主 agent 发给子 agent
  的消息/子 agent 工具调用属于 tool/call，不受此开关影响。
- `/show-compact [on/off]`：控制压缩摘要块 K_summary 是否显示；默认 off；K_start 总是显示。
- 不提供“只看进度”的开关。

## 11. 不变量

1. 所有工具调用和结果默认显示，孤立结果除外。
2. 已经发出的气泡不修改；晚到结果单独成泡。
3. bash 不拆分 stdout/stderr，不解析 exit code。
4. 工具参数/结果的行数/截断可配置；默认 100 字符 / 20 行。
5. 问卷不重复普通工具卡；子 agent 内部 transcript 不搬进主窗口。
6. 过滤只影响之后渲染的内容，不重写历史气泡。
7. 压缩开始块 K_start 和压缩摘要块 K_summary 都是普通完整块；`/show-compact` 只控制 K_summary。
8. 工具可见性先 call 后 result；call 被 `/show-tools` 过滤时 result 不可见。
