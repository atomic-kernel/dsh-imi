# dsh-tui 工具显示研究

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. 不是按工具名硬编码

dsh-tui 的工具体验不是“识别 bash/read/write/edit 名字然后硬编码”，而是：

1. DSH 工具自己声明渲染意图：`presentCall` / `presentResult`；
2. 视图类型是少数几种 card：`generic` / `terminal` / `diff` / `read` / `search` / `files`（web 有类型，TUI 未实现）；
3. dsh-tui 只负责画这些 card。

未知工具没有 presenter 时，才走通用 `Name(args)` + 原始输出。

证据：`DSH/dsh-tools/lib/types/presentation.d.ts:41,130`；`TUI/lib/types/dsh-adapter/backend/translate.js:229-275`。

## 2. 专用渲染

| 工具 | card / 识别字段 | 展示 | 截断/状态 |
|---|---|---|---|
| bash / pwsh | `terminal`；`command`、`description`、`workdir`、`run_in_background` | 头部 `Bash(command)`；正文=输出；末尾 `[exit code: N]` / `[killed by signal: X]`；成功/失败都有时长 | 正文 3 行；退出码/信号行不裁；前台非零退出不算 isError；后台/错误退化为 generic |
| read | `read`；`file_path`、`offset`、`limit` | 头部 `Read <path> (range)`；正文=文件内容，模型文本里自带 `N: text` 行号 | 正文 3 行；TUI 不另画行号槽；语法高亮 |
| write | `diff`；`file_path`、`content` | 标题 `Write <path>`；整段内容按新增行 `+` | diff 最多 8 行；结果优先用 `meta.diffs` |
| edit | `diff`；`file_path`、`old_string`、`new_string`、`replace_all` | 标题 `Edit <path>`；old/new diff；结果用 `meta.diffs` | diff 最多 8 行；write/edit 的 old/new 片段没有文件行号（apply_patch 形态才有） |
| glob | `search`；`pattern`、`path` | 路径列表 | 预览行数受限 |
| grep | `search`；`pattern`、`path`、`include` | `path:line: text` 列表 | 预览行数受限 |
| 未识别工具 | `generic` | `Name(args)` + 输出 | 参数 JSON 压空白、160 字符；正文 3 行；单行 1000 字符 |

通用 fallback 的实际形状（dsh-tui）：

```text
● Name(args)                  · 1.2s
 ⎿ 输出第 1 行
   输出第 2 行
```

- `args` 是原始 JSON 字符串，不是 key=value；空白压成单空格，160 字符截断。
- 输出取 `tool/result` 的 `message.content` 里所有 `type:'text'` block；空输出只显示头部。
- 错误：正文变红，错误文本是 `<error.name>: <error.code> — <detail>`。
- 超时/取消没有独立状态/图标，只表现为 error 文本（`ToolTimeoutError: TOOL_TIMEOUT`、`AbortError: ABORTED` 等）。
- 运行中/完成/失败只有 `running | ok | error` 三种状态。

证据：`TUI/lib/types/components/messages/AssistantToolUseMessage.js:737-762,932-948`；`TUI/lib/types/channel/transcript.js:249-272`；`TUI/lib/types/dsh-adapter/backend/translate.js:337-341`。

## 3. 生命周期、并行与特殊工具

- `tool/call` 在**审批/执行之前** append；dsh-tui 用它新建 `status:'running'` 的工具行。
- `tool/result` 按 `callId` 找到同一行原地更新：时长、`ok/error`、结果文本、diff/terminal 视图。
- 只有 `running | ok | error`，没有 timeout/cancelled 状态；找不到 `tool/call` 的 result 会丢弃。
- 没有参数流式生成态；`tool-call-delta` 只用于 TPS，不画卡。DSH 没有通用 `tool.output` durable 事件。
- 一条 `assistant/message` 里 N 个 tool-call → N 张独立卡；并行结果按 **model order** 提交，不会先完成的先插队。
- `tool/result.meta` 是持久化的 presenter payload：read/write/edit 带结构化行/diff 字段；bash 只有 `cwd`，stdout/stderr 只能从合并 text 解析。
- 特殊工具：`ask_user_question` 抑制工具卡，走问卷面板；`todo_write` 有专用展示；job 和 subagent 各自是独立行/卡，不是普通 tool 卡。

证据：`TUI/lib/types/channel/projection.js:798-850,854-940`；`DSH/dsh-tools/lib/types/batch.js:82-89,106-118`；`TUI/lib/types/dsh-adapter/channel/projection-helpers.js:6-18`。
