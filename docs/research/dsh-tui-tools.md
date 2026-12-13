# dsh-tui 工具显示研究

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。
> **版本适用**：以下内容对 DSH 0.3.0-rc.1 / dsh-tui 0.21.2 也适用（2026-12-13 复核，行为结论全部成立）。
> 文中行号对应原基线；DSH 侧 `dsh-tool-fs` / `dsh-tool-fs-search` 源码已按工具拆分、`dsh-tools/lib/types/batch.js` 已删，
> TUI 侧 `lib/types/*.js` 已打包为 `lib/bundle/chunks/*.js`——这些只列在文末「版本差异」。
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
| glob | `search`；`pattern`、`path` | 标题 `Glob <pattern> in <path>`；正文=路径列表 | 预览行数受限；超过上限时末尾 `… (<total> total)` |
| grep | `search`；`pattern`、`path`、`include` | 标题 `Grep <pattern> in <path> (<include>)`；正文=按文件分组的 `line: text` | 预览行数受限；截断时末尾 `… (<total> total)` |
| present | `files`；dsh-tui 本地 adapter（工具无 presenter）；`files[].path/description` | 标题本地化为 `交付(<N> 个文件 · <总大小>)`（英文 `Present(<N> files · ...)`）；正文=每个文件的名称/大小/时间；单文件折叠时显示目录/描述 | 卡内行数受限；总大小仅在所有文件都拿到 size 时显示；结果 `Presented <path>` 只用于解析绝对路径与 size/mtime |
| 未识别工具 | `generic` | `Name(args)` + 输出 | 参数 JSON 压空白、160 字符；正文 3 行；单行 1000 字符 |

glob/grep 的 search card 直接使用 `result.meta` 的结构化形状（`paths` / `matches`），不解析模型可见文本；`truncated` 时用 `… (<total> total)` 表示截断前完整结果数。present 的 `files` card 不是 dsh-tools presenter：dsh-tui 在 `dsh-adapter/present-tool.js` 里从调用参数和结果 `Presented` 行本地合成，按位置配对后读取文件大小/mtime。证据：`DSH/dsh-tool-fs-search/lib/index.js:681-700,725-731,1018-1044`；`TUI/lib/types/components/messages/AssistantToolUseMessage.js:565-585,826-845`；`TUI/lib/types/dsh-adapter/present-tool.js:43-97`。

`job_output` / `job_kill` / `job_list` 只有 `presentCall` 标题（`Read output from background job <id>` / `Kill background job <id>` / `List background jobs`），没有 `presentResult`，所以 dsh-tui 正文就是宿主 raw result；折叠态同样受 3 行正文预算。`job_output` 的 `[status: …]` 只是 raw result 的最后一行，并不是预算外状态行。证据：`DSH/dsh-tool-jobs/lib/index.js:236-243,407-412,464,476-485,520-534`。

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

---

## 版本差异（DSH 0.3.0-rc.1 / dsh-tui 0.21.2）

> 结论不变（card 类型、各工具 `presentCall`/`presentResult` 字段与 `meta` 形状、job 工具只有 `presentCall`、
> `running | ok | error` 三态、model order 提交、present 的 `Presented ` 行解析均成立），不重写正文。

### DSH：源码拆分 / 文件删除

| 原引用 | 0.3.0-rc.1 | 变化 |
|---|---|---|
| `DSH/dsh-tools/lib/types/presentation.d.ts:41,130` | 同 | 行号完全相同（`ToolCallView` / `ToolResultView`） |
| `DSH/dsh-tools/lib/types/batch.js:82-89,106-118`（并行分组、model order） | `DSH/dsh-tools/src/batch.ts:70-130` | `lib/types/batch.js` 已不存在；JSDoc 仍写明 “Results and contexts commit in model order”，`commitReady` 在 `:138-150` |
| `DSH/dsh-tool-bash/lib/index.js:253-293`（渲染字段） | `DSH/dsh-tool-bash/src/index.ts:144-184` | `lib/index.js:253-293` 现为 exec-host 代码；前台 `card: 'terminal'`（`command/description/workdir/run_in_background`）、后台 generic 不变 |
| `DSH/dsh-shell/lib/index.js:31-46` | `DSH/dsh-shell/src/render.ts:10-38` | `[exit code: N]` / `[killed by signal: X]` 标记的恢复逻辑不变；标记发射在 `dsh-tool-bash/src/render.ts:59-61`（原 `render.ts:18-39`） |
| `DSH/dsh-tool-bash/lib/index.js:678`（meta 只有 `cwd`） | `DSH/dsh-tool-bash/src/index.ts:598` | `presentationMeta: (_args, value) => ({ cwd: value.cwd })` |
| `DSH/dsh-tool-fs/lib/index.js:324,594,1400`（`diffsFromMeta` / 结构化 meta） | `:353`（read `presentationMeta`）、`:475`（`diffsFromMeta`）、`:1402`（apply-patch） | 行号漂移 |
| `DSH/dsh-tool-fs/lib/index.js:360-393,617-641,1534-1555`（read / write / edit 渲染） | `:628-660`（write）、`:1550-1592`（edit）；read 在 `:353` 附近 | 源码已拆成 `src/read.ts:190,214`、`write.ts:134`、`edit.ts:152,162`、`apply-patch.ts:52-53`；`lib/index.js` 仍是打包产物 |
| `DSH/dsh-tool-fs-search/lib/index.js:681-700,725-731,1018-1044` | `src/glob.ts:292,365-367`、`src/grep.ts:253`、`src/presentation.ts` | `presentCall` 仍是 `card: 'generic', kind: 'search'`；`presentationMeta` 仍带 `truncated` |
| `DSH/dsh-tool-jobs/lib/index.js:236-243,407-412,464,476-485,520-534` | `:466,488,538` | 三个工具仍只有 `presentCall`（`Read output from background job <id>` / `List background jobs` / `Kill background job <id>`），无 `presentResult` |
| `DSH/dsh-tool-call-timeout-policy/lib/index.js:93-107` | `src/index.ts:25,46` | `TOOL_TIMEOUT` / `ToolTimeoutError` 不变 |

### dsh-tui 0.21.2：`lib/types/*.js` → `lib/bundle/chunks/*.js`

| 原 TUI 引用 | 0.21.2 | 行为 |
|---|---|---|
| `dsh-adapter/backend/translate.js:229-275`（调 presenter） | `chunks/chunk-BROQAF2F.js:3331-3348` | `tool?.presentCall === undefined` 时走 `presentToolView` / 通用 fallback |
| `…/translate.js:337-341`（取 `text` block） | `chunk-BROQAF2F.js:1712-1713`（`toolResultText`） | 不变 |
| `components/messages/AssistantToolUseMessage.js:565-585,826-845`（search card） | `chunks/chunk-6BW6ZVPB.js:2591-2602` | `view.paths` / `view.matches` 直接用 `result.meta`；`view.truncated` → `… (${view.total} total)` |
| `…/AssistantToolUseMessage.js:737-762,932-948`（通用 fallback、错误格式） | `chunk-6BW6ZVPB.js:2226-2230`（`TEXT_BODY_MAX_LINES = 3`、`⎿` gutter）；`chunk-BROQAF2F.js:1770-1779`（`toolFailureText`） | 错误文本仍是 `${name}: ${code} — ${detail}`；新增 `AUTO_REVIEW_DENIED` 专用文案 |
| `…/AssistantToolUseMessage.js:160-174,661-665,950-967`、`channel/transcript.js:3-4,16-18,249-272`（截断预算） | `chunk-6BW6ZVPB.js:1042`（`LONG_LINE_MAX_CHARS = 1e3`）、`:2226-2227`（正文 3 行 / diff 8 行）、`:2620`（`capLines`）、`:2884-2890` | 单行 1000 字符、正文 3 行成立；**参数 JSON 的“压空白 + 160 字符”截断未在 0.21.2 bundle 里定位到**，以 `view.rawInput`（DSH presenter 给的原始参数）直接渲染，本文该细节按 0.20.2 保留 |
| `dsh-adapter/present-tool.js:43-97` | `chunk-BROQAF2F.js:2866-2910`、`:3303-3304` | 仍按行 `startsWith("Presented ")` 解析绝对路径，本地合成 `files` 卡 |
| `channel/projection.js:798-850,854-940`（工具卡创建/更新） | `chunk-BROQAF2F.js:6285`（`applyToolCall` → `status: 'running'`）、`:1781-1792`（`restoreToolResult`：按 `callId` 原地更新 `ok/error`） | 找不到 `tool/call` 的 result 仍丢弃 |
| `dsh-adapter/channel/projection-helpers.js:6-18` | `chunk-BROQAF2F.js:2687-2699` | `SUBAGENT_TOOL_NAMES` 集合（新增 `subagent_claude_code` / `subagent_codex`，保留 `spawn_teammate` 兼容） |
