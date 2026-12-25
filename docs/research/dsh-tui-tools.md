# dsh-tui 工具显示研究

> 研究记录，按 dsh-tui v0.21.3（TUI = /tmp/dsh-TUI）与 DSH dsh-v0.4.0-alpha.1（DSH = /tmp/dsh-tag）核验（2026-12-24）；
> 行号对应各自 tag checkout。路径缩写见 [README](README.md)。
> 结论概述：card 类型、各工具 `presentCall`/`presentResult` 字段与 `meta` 形状、job 工具只有 `presentCall`、
> `running | ok | error` 三态、model order 提交、present 的 `Presented ` 行解析均成立；引用为 DSH 0.4.0
> 拆分后的包源码与 TUI v0.21.3 的 TS 源码。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. 不是按工具名硬编码

dsh-tui 的工具体验不是“识别 bash/read/write/edit 名字然后硬编码”，而是：

1. DSH 工具自己声明渲染意图：`presentCall` / `presentResult`；
2. 视图类型是少数几种 card：`generic` / `terminal` / `diff` / `read` / `search` / `files`
   （DSH 另有 `web` 结果视图，TUI 未实现）；
3. dsh-tui 只负责画这些 card。

未知工具没有 presenter 时，才走通用 `Name(args)` + 原始输出。

证据：`DSH/packages/core/tools/src/presentation.ts:46,140`（`ToolCallView` / `ToolResultView`；
`WebResultView` 在 `:347`）；TUI 的 `files` card 是本地类型
（`TUI/src/adapter/ports/channel-view.ts:233,291`）；调 presenter 的入口
`TUI/src/dsh-adapter/backend/translate.ts:297-345`（`presentCallView` / `presentResultView`，
`tool?.presentCall === undefined` 时走 `presentToolView` / 通用 fallback）。

## 2. 专用渲染

| 工具 | card / 识别字段 | 展示 | 截断/状态 |
|---|---|---|---|
| bash / pwsh | `terminal`；`command`、`description`、`workdir`、`run_in_background` | 头部 `Bash(command)`；正文=输出；末尾 `[exit code: N]` / `[killed by signal: X]`；成功/失败都有时长 | 正文 3 行；退出码/信号行不裁；前台非零退出不算 isError；后台/错误退化为 generic |
| read | `read`；`file_path`、`offset`、`limit` | 头部 `Read <path> (range)`；正文=文件内容，模型文本里自带 `N: text` 行号 | 正文 3 行；TUI 不另画行号槽；语法高亮（`lang` 取自路径后缀） |
| write | `diff`；`file_path`、`content` | 标题 `Write <path>`；整段内容按新增行 `+` | diff 最多 8 行；结果优先用 `meta.diffs` |
| edit | `diff`；`file_path`、`old_string`、`new_string`、`replace_all` | 标题 `Edit <path>`；old/new diff；结果用 `meta.diffs` | diff 最多 8 行；write/edit 的 old/new 片段没有文件行号（apply_patch 形态才有） |
| glob | `search`；`pattern`、`path` | 标题 `Glob <pattern> in <path>`；正文=路径列表 | 预览行数受限；超过上限时末尾 `… (<total> total)` |
| grep | `search`；`pattern`、`path`、`include` | 标题 `Grep <pattern> in <path> (<include>)`；正文=按文件分组的 `line: text` | 预览行数受限；截断时末尾 `… (<total> total)` |
| present | `files`；dsh-tui 本地 adapter（工具无 presenter）；`files[].path/description` | 标题本地化为 `交付(<N> 个文件 · <总大小>)`（英文 `Present(<N> files · ...)`）；正文=每个文件的名称/大小/时间；单文件折叠时显示目录/描述 | 卡内行数受限；总大小仅在所有文件都拿到 size 时显示；结果 `Presented <path>` 只用于解析绝对路径与 size/mtime |
| 未识别工具 | `generic` | `Name(args)` + 输出 | 参数 JSON 压空白、160 字符；正文 3 行；单行 1000 字符 |

glob/grep 的 search card 直接使用 `result.meta` 的结构化形状（`paths` / `matches`），不解析模型可见文本；
`truncated` 时用 `… (<total> total)` 表示截断前完整结果数。present 的 `files` card 不是 dsh-tools presenter：
dsh-tui 在 `dsh-adapter/present-tool.ts` 里从调用参数和结果 `Presented` 行本地合成，按位置配对后读取文件大小/mtime。

证据：`DSH/packages/fs/tool-fs-search/src/glob.ts:292`（`Glob` 标题、`kind: 'search'`）、`:365-367`
（`presentationMeta` 带 `items/truncated/seen`）、`grep.ts:247`、`presentation.ts:41-42`（`SearchMeta`
的 `matches`/`paths` 两形状，带 `truncated` + `total`）；search card 渲染
`TUI/src/components/messages/AssistantToolUseMessage.tsx:704-723`；present 卡
`TUI/src/dsh-adapter/present-tool.ts:100-109`（`presentToolView`）、`:59-62`（按 `Presented <absolute>` 行
位置配对）、`TUI/src/dsh-adapter/backend/translate.ts:244-252`（`presentedPathsOf`）、卡片标题
`TUI/src/i18n.ts:1203-1204`。

`job_output` / `job_kill` / `job_list` 只有 `presentCall` 标题（`Read output from background job <id>` /
`Kill background job <id>` / `List background jobs`），没有 `presentResult`，所以 dsh-tui 正文就是宿主 raw
result；折叠态同样受 3 行正文预算。`job_output` 的 `[status: …]` 只是 raw result 的最后一行，并不是预算外状态行。
证据：`DSH/packages/jobs/tool-jobs/src/index.ts:528,551,597`。

通用 fallback 的实际形状（dsh-tui）：

```text
● Name(args)                  · 1.2s
 ⎿ 输出第 1 行
   输出第 2 行
```

- `args` 是原始 JSON 字符串，不是 key=value；空白压成单空格，160 字符截断
  （`TUI/src/channel/transcript.ts:4`（`ARGS_PREVIEW_LIMIT = 160`）、`:29-32`（`preview` 压空白））。
- 输出取 `tool/result` 的 `message.content` 里所有 `type:'text'` block；空输出只显示头部
  （`TUI/src/dsh-adapter/channel/transcript.ts:206-208`（`toolResultText`））。
- 错误：正文变红，错误文本是 `<error.name>: <error.code> — <detail>`
  （`transcript.ts:297-312`（`toolFailureText`））。
- 超时/取消没有独立状态/图标，只表现为 error 文本（`ToolTimeoutError: TOOL_TIMEOUT`、`AbortError: ABORTED`
  等；`DSH/packages/guard/timeout-policy/src/index.ts:25,46`）。
- 运行中/完成/失败只有 `running | ok | error` 三种状态
  （`TUI/src/channel/projection.ts:954,1011-1039`）。

各工具字段与 meta 的 DSH 侧出处：

- bash：`DSH/packages/shell/tool-bash/src/index.ts:140-158`（前台 `card: 'terminal'`，标题=command，
  `description`/`cwd`；后台 generic）、`:163-177`（`presentBashResult`：exit 标记转卡片 pill，后台/
  promoted/错误退化为 generic）、`:574`（`presentationMeta: (_args, value) => ({ cwd: value.cwd })`——
  meta 只有 `cwd`）；`[exit code: N]` / `[killed by signal: X]` 等标记发射在
  `DSH/packages/shell/tool-bash/src/render.ts:56-63`，恢复（标记 → 结构化退出状态）在
  `DSH/packages/shell/shell/src/render.ts:37-43`（`parseExitStatus`）。
- read：`DSH/packages/fs/tool-fs/src/read.ts:147-157`（`presentationMeta`：`path/offset/lines/totalLines/lang`）、
  `:190-216`（`presentResult` → `read` card，从持久化 meta 重建、replay 安全）、`:214-227`
  （`presentCall` → generic 头 `Read <path> (a - b)`）。
- write / edit：`DSH/packages/fs/tool-fs/src/write.ts:135-150`（diff card，标题 `Write <path>`，
  `diffsFromMeta(result.meta)`）、`edit.ts:153-167`（同款，`Edit <path>`）；`diff.ts:35,76`
  （`computeHunkDiffs` / `diffsFromMeta`）；apply_patch 形态在 `apply-patch.ts:45,53-54`。
- TUI 侧 diff/search/terminal/通用卡的行数与折叠预算：`TUI/src/components/messages/AssistantToolUseMessage.tsx:292`
  （`TEXT_BODY_MAX_LINES = 3`）、`:295`（`DIFF_BODY_MAX_LINES = 8`）、`:1266`（diff 8 / 其余 3）、
  `:1286-1297`（退出码/信号行在预算外）、`:752`（`capLines`）；单行 1000 字符
  `TUI/src/utils/fold-long-lines.ts:21`（`LONG_LINE_MAX_CHARS = 1000`）。

## 3. 生命周期、并行与特殊工具

- `tool/call` 在执行开始（审批/运行之前）append：dsh-tui 用它新建 `status:'running'` 的工具行
  （`DSH/packages/core/tools/src/batch.ts:238-246`（`BatchSettlement.start` append `tool/call`）；
  `TUI/src/channel/projection.ts:911-968`（`applyToolCall`））。
- `tool/result` 按 `callId` 找到同一行原地更新：时长、`ok/error`、结果文本、diff/terminal 视图
  （`projection.ts:969-1050`（`applyToolResult`））。
- 只有 `running | ok | error`，没有 timeout/cancelled 状态；找不到 `tool/call` 的 result 会丢弃
  （`projection.ts:997`，card 未登记直接 return）。
- 没有参数流式生成态；`tool-call-delta` 只用于 TPS/token 估计，不画卡
  （`TUI/src/channel/projection.ts:478-505`（`isTokenDelta`/`tokenDeltaEstimate` 仅消费
  `tool-args` delta）；`TUI/src/dsh-adapter/backend/translate.ts:224`）。DSH 没有通用 `tool.output`
  durable 事件。
- 一条 `assistant/message` 里 N 个 tool-call → N 张独立卡；并行结果按 **model order** 提交，不会先完成的先插队
  （`DSH/packages/core/tools/src/batch.ts:104-110`（"Results and contexts commit in model order"）、
  `:134-150`（`commitReady` 按槽位顺序提交））。
- `tool/result.meta` 是持久化的 presenter payload：read/write/edit 带结构化行/diff 字段（见 §2）；
  bash 只有 `cwd`，stdout/stderr 只能从合并 text 解析。
- 特殊工具：`ask_user_question` 抑制工具卡，走问卷面板（`projection.ts:918-924`，card `question`）；
  `todo_write` 有专用展示（`:926-933`，card `todo`）；job 和 subagent 各自是独立行/卡，不是普通 tool 卡
  （subagent 名单 `TUI/src/dsh-adapter/channel/projection-helpers.ts:7-18`，含
  `subagent_claude_code` / `subagent_codex`，保留 `spawn_teammate` 兼容）。

## 版本沿革

- DSH 侧源码按 0.4.0 的包布局引用（`dsh-tools` → `packages/core/tools`，`dsh-tool-bash` →
  `packages/shell/tool-bash`，`dsh-tool-fs` → `packages/fs/tool-fs`，`dsh-tool-fs-search` →
  `packages/fs/tool-fs-search`，`dsh-tool-jobs` → `packages/jobs/tool-jobs`，超时策略 →
  `packages/guard/timeout-policy`）。
- 「参数 JSON 压空白 + 160 字符」截断：`TUI/src/channel/transcript.ts:4,29-32`（`ARGS_PREVIEW_LIMIT = 160`，
  空白压成单空格后截断）。
