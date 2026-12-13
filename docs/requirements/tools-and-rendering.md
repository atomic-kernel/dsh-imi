# 工具与渲染

> 本文只写渲染文本、截断、分隔和 `/show-*` 的渲染效果；块的生成/可见性/顺序/FIFO/footer 见
> [完整块与输出顺序](output-flow.md)，命令语法/默认值/回复见 [命令与配置](commands-and-config.md)。
> 默认 plain；`markdown: true` 时启用 markdown 文本。两种模式共享块数据、过滤、行数预算和状态行规则，
> 只有文本形状与段/块拼接不同。

## 1. 总则

- 所有工具调用和结果默认都要渲染，但问卷工具例外：按第 12 节专用格式，不显示普通工具卡，也不受 `/show-tools`/`/show-tools-result` 影响。
- 仅 bash、read、write、edit、glob、grep、present、job_output、job_kill、job_list 做专门格式；问卷走专用格式（第 12 节）；其它工具用通用 fallback。
- 工具调用先显示调用信息；结果到达后显示结果。问卷的 call/result 不产生 A 段/B/C。
- 参数压空白并截断 `argsLineWidth`（默认 150）；read/write/edit 显示的文件名也按此截断。路径优先级：`result.meta.path` > 完整 `<path>` 信封 > 参数 `file_path`；都没有时回退通用参数形式。
- 工具结果/错误文本逐行截断 `toolResultsLineWidth`（默认 500）；A 吸收的工具段、B、C 共用。
- A/E 的思考与正文逐行截断 `textResultsLineWidth`（默认 10000）；N 不截断，K 摘要只按 `/show-compact-summary` 的行数截断。
- 结果最多 N 行，由 `/show-tools-result` 控制；`-1` 不限制，`0` 只显示头部（以及不占预算的状态行/错误标记/host 文本/glob-grep total 标记）。
- 截断标记统一 ASCII `...`：单行超宽保留前 N 字符并追加 `...`；行数超限追加单独一行 `...`。`...` 不占宽度/行数预算。
- 截断顺序：先按行数选行，再逐行宽度截断；行尾 `...` 表示单行超宽，单独一行 `...` 表示行数超限，两者可同时出现。
- 分隔：plain 用 `separator` 配置行；markdown 固定 `---`（前后空行）。plain 的 call 与 result 之间只用单换行；markdown 的 call 与 result 之间只用空行（不插 `---`，只要结果段有内容）。C 块头与 body 之间同样不插 `---`。
- 正文与 footer 之间：plain 单换行；markdown 空行（footer 独立段落）。footer 文本/生成时机不变。
- 输出纯文本，不做 ANSI 颜色；参数/正文不转义（模型输出本身就是 markdown）。由 dsh-imi 生成的 markdown fence 至少 4 个反引号；内容含更长反引号串时自动加长。
- 命令回复：dsh-imi 自己生成的 `/help`、`/status`、`/sessions`、`/models`、`/skills`、`/preset` 等多行文本在 markdown 下按空行分段；`/goal`、`/compact` 等宿主透传的 `result.text` 原样显示，不做段落化。
- 不显示工具时长；bash 现在解析状态行与 stdout/stderr；glob/grep 使用结构化搜索元数据；present 使用声明参数与结果路径；write/edit 现在用 `meta.diffs` 做结构化 diff。
- **callId 标注**：调用旁边没有它的结果时，调用头的工具名写成 `<工具名>(callId: <callId>)`，例如 plain `[bash(callId: c1)] (echo hi)`、markdown `**bash(callId: c1)**(`echo hi`)`；没有和调用在一起的结果（C、非预期工具结果）在结果头的工具名后同样标注，读者据此把分开的调用和结果对上。call 与 result 在同一个块里时不标。适用于：B 窗口到期仍没有结果、A 里的工具段没有结果、`step/end` 时仍未结束的 B（§7.2）、非预期工具调用（§7.1）。结果被 `/show-tools-result` 过滤时不标（结果没有发出，标了也对不上）。

## 2. 分隔与拼接

| 位置 | plain | markdown |
|---|---|---|
| 同次 flush 的块之间 | `\n<separator>\n`；`separator` 为空串时 `\n\n` | `\n\n---\n\n` |
| A/E 思考 ↔ 正文 ↔ 工具段 | 同上 | 同上 |
| A/B call ↔ result | 单换行，不插 separator | 空行（无 `---`，结果段有内容时） |
| C header ↔ body | 单换行 | 空行（无 `---`） |
| 正文 ↔ footer | 单换行 | 空行 |
| 命令多行输出 | 原有 `\n` | `\n\n` |
| 审批/问卷提示 | 不变 | 不变（已知限制，见 §13） |

- 只在非空段/块之间插入，不产生首尾分隔。
- 分隔行不落进代码 fence；markdown 的 `---` 在 render 之后拼接。
- `separator` 只影响 plain；markdown 忽略它。
- 不用于 plain 的 call/result 之间，也不用于 footer 前。

## 3. bash

### 3.1 调用头

```text
[bash] (命令行 1
命令行 2)
```

```markdown
**bash**(`单行命令`)
```

- 命令行来自调用参数；每行截断 `argsLineWidth`，显示行数由 `/show-tools` 控制；`-1` 不限制。
- 行数超限时在括号/fence 内追加单独一行 `...`。
- 无参数/显式空命令：plain `[bash] ()`，markdown `**bash**()`；即使 `maxArgLines=0` 也显示 `()`（没有参数可隐藏）。
- `maxArgLines=0` 且命令参数存在：plain `[bash]`，markdown `**bash**`，不显示括号/fence；这是“参数存在但被隐藏”，不是“无参数”。
- markdown 多行命令（含行数截断后的 `...`）用 `**bash**` + 空行 + `bash` fence（4 个反引号）；单行用 inline code。所有由 dsh-imi 生成的 markdown fence 至少 4 个反引号；参数/内容里本身有更长反引号串时动态加长分隔符（至少比内容最长反引号串多 1）。

### 3.2 结果：状态行

从结果文本末尾连续剥离 DSH 状态行；只从末尾识别，正文中间出现同样文本不算。状态行保持原顺序、不占 `maxResultLines`、不做宽度截断。

```text
[exit code: N]
[killed by signal: SIG...]
[still running after <ms>ms; moved to background job <id>]
[timed out after <ms>ms]
[stopped: ...]
[sandbox: ...]
[output truncated; full output: ...]
[some output was dropped from memory; full output: ...]
```

- `[exit code: 0]` 不显示；其它状态行显示。bash 非零 exit 不算工具错误。
- markdown 状态行在 fence 外，每行用单反引号包裹（如 `` `[exit code: 1]` ``），fence 与状态行之间空行。
- `[output truncated; ...]` 由宿主拼在对应流末尾；stdout 的通知可能出现在 `[stderr]` 之前，因此不保证能被“末尾剥离”捕获；未捕获时留在正文并计入预算（已知限制）。

### 3.3 结果：stdout / stderr

```text
stdout...
[stderr]
stderr...
[status markers]
```

- 先剥离末尾状态行，再在剩余文本中查找最后一个单独的 `[stderr]` 行。
- 没有 `[stderr]` 则全部视为 stdout。stderr 为空时去掉标记；stdout 为空但 stderr 非空时 `[stderr]` 是第一行。
- stdout 末尾的结构性空行会去掉；`[stderr]` 前后不额外空行。
- 已知限制：stdout/stderr 内容本身出现一行恰好 `[stderr]` 时可能拆错；按最后一个匹配。

### 3.4 结果预算

```text
B = maxResultLines

if B < 0: 不限制行数，两路全量
if B == 0: 不显示正文；调用头 + 状态行仍显示
if B > 0:
  q = ceil(B / 2)
  stdoutQuota = q; stderrQuota = q
  if stdoutLines < q: stderrQuota += q - stdoutLines
  if stderrLines < q: stdoutQuota += q - stderrLines
```

- 每路初始配额 `ceil(B/2)`，未用完的额度转给另一方。
- **有意语义**：奇数 B 且两路都有内容时，每路都向上取整，所以最多 `2 * ceil(B/2)` 行（例如 B=1 → 最多 2 行，B=21 → 最多 22 行）。这是为了保持两路公平，不改成严格 ≤ B。
- `[stderr]`、状态行、`...` 行都不占预算；空白行占行预算。
- 每行仍受 `toolResultsLineWidth`；每路超限时各追加一行 `...`。
- 没有 stdout/stderr 时显示 `(no output)`（B=0 时不显示；宿主自身可能已给 `(no output)`，不重复添加）。

### 3.5 输出形状

plain：

```text
[bash] (命令)
stdout 前 N 行
...
[stderr]
stderr 前 M 行
...
[exit code: 1]
```

markdown：

`````markdown
**bash**(`命令`)

````text
stdout 前 N 行
...
[stderr]
stderr 前 M 行
...
````

`[exit code: 1]`
`````

- `maxResultLines=0`：plain 调用头 + 状态行；markdown 调用头 + 空行 + 加反引号的状态行（只要结果段有内容）。
- 错误结果（`isError`）不拆分 stdout/stderr、不剥离状态行：按第 6 节错误格式显示完整错误文本。
- 工具失败与命令非零退出是两件事：只有 `tool/result` 的 `isError`/`error` 触发错误标记。

## 4. read / write / edit

```text
[read] 文件名
<读取内容>
```

```text
[write] 文件名
<宿主确认句>
- old
+ new
```

- 文件名优先取结果里的路径（`meta.path` 或结果信封的 `<path>`），缺失时取参数路径；都没有时回退通用参数形式（无参数 `()`）。
- read/write/edit 的结果文本如果是宿主信封（`<path>...</path>` + `<type>file</type>` + `<content>...</content>`），只显示 `<content>` 内的正文；信封不匹配时按原始结果文本显示。
- read 显示结果文本；空结果 `(no output)`。不额外添加行号（宿主文本已有行号就保留）。
- write 的宿主确认句来自信封正文（`Created file` / `Updated file`）；edit 通常是纯文本确认句，信封剥离只作防御。
- write/edit 的 diff 来自 `result.meta.diffs`（`FileDiff[]`：`path` / `oldText` / `newText`）：
  - `oldText` 的每个非空行前缀 `- `，`newText` 的每个非空行前缀 `+ `；空行跳过，不加前缀；
  - `oldText === null` 表示没有 before-image（纯插入/新建文件），只输出 `+` 行；
  - `oldText === ''`/`newText === ''`/仅含空行视为该侧没有行；
  - 多个 hunk 直接顺序拼接，不去重、不加空行；context 行会同时出现在 `-` 和 `+` 侧；
  - 非 `oldText/newText` 形状（patch 变体）跳过，不解析 patch。
- **write 新建文件时 DSH 的 `meta.diffs` 为空**（`before === null`），因此只显示 `Created file`；diff 只对更新已有文件出现。文档/示例不要用新建场景展示 `+` 行。
- 宿主确认句不占 `maxResultLines`，但受 `toolResultsLineWidth`；diff 行占 `maxResultLines`，也受 `toolResultsLineWidth`（前缀计入宽度）。
- `maxResultLines=0` 时只显示宿主确认句（write/edit）或只显示头部（read）；`meta.diffs` 为空只显示宿主确认句。
- 宿主和 diff 都为空时统一 `(no output)`（B=0 时只显示头部）。
- 错误结果仍显示工具调用头，结果换成错误文本（按第 6 节），不显示 diff。
- markdown：call 与 result 之间空行；read 内容用 `text` fence；write/edit 的宿主句在 fence 外，diff 用 `diff` fence。
- 不做专门行号/文件卡片；不显示 diff 的文件名。

## 5. glob / grep / present / job 与通用工具

### 5.1 glob

```text
[glob] **/*.ts in src
src/a.ts
src/b.ts
```

- 调用头取 `pattern`；有 `path` 时追加 ` in <path>`。参数压成单行并截断 `argsLineWidth`；没有合法 `pattern` 时回退通用参数形式。
- 结果优先用宿主结果里的结构化路径（`shape: 'paths'`）渲染，每行一个路径；不再显示宿主原文里的 `(Showing ...)`/spill 行。
- 结构化结果标记 `truncated` 时，末尾追加 `... (<total> total)`，`total` 是截断前的完整路径数；该行不占 `maxResultLines`。
- 行数预算仍由 `/show-tools-result` 控制；行数或宽度超限用 `...` 标记，与 total 标记合并为一行。
- 没有结构化路径、路径为空或 meta 缺失时回退宿主结果文本；空搜索显示宿主文本（通常 `No files found`）。
- `maxResultLines=0`：只显示调用头。
- markdown：调用头形如 `**glob**(<pattern> in <path>)`，结果用 `text` fence；call 与 result 之间空行，不插 `---`。

### 5.2 grep

```text
[grep] TODO in src (*.ts)
src/a.ts
12: TODO x
15: TODO y
src/b.ts
3: ok
```

- 调用头取 `pattern`；有 `path` 时追加 ` in <path>`，有 `include` 时再追加 ` (<include>)`。参数压成单行并截断 `argsLineWidth`；没有合法 `pattern` 时回退通用参数形式。
- 结果优先用宿主结果里的结构化匹配（`shape: 'matches'`）渲染：每个文件先一行路径，再逐行 `${lineNumber}: ${line}`；不再显示宿主的 `Found ...` 头。
- 结构化结果标记 `truncated` 时，末尾追加 `... (<total> total)`；行数/宽度预算和 total 标记规则同 glob。
- 没有结构化匹配、匹配为空或 meta 缺失时回退宿主结果文本；空搜索显示宿主文本（通常 `No matches found`）。
- `maxResultLines=0`：只显示调用头。
- markdown：调用头形如 `**grep**(<pattern> in <path> (<include>))`，结果用 `text` fence；call 与 result 之间空行，不插 `---`。

### 5.3 present

```text
[present] 2 个文件
/tmp/a.pdf — 报告
/tmp/b.xlsx
```

- 调用头显示本次声明的文件数 `N 个文件`；没有合法 `files` 时回退通用参数形式。
- 有调用参数时，每个声明的文件显示一行“路径 + 说明”（` — <description>`）：路径优先用结果文本里解析后的 `Presented <path>`（按调用顺序一一对应），对不上时用调用参数里的路径。
- 只有结果、没有调用参数时（独立工具结果），只显示 `Presented` 路径；没有可解析路径时回退宿主结果文本。
- 行数/宽度预算同工具结果；`maxResultLines=0` 只显示调用头。
- 不显示文件大小/修改时间（渲染不读文件系统）。
- markdown：调用头形如 `**present**(N 个文件)`，结果用 `text` fence；call 与 result 之间空行，不插 `---`。

### 5.4 job_output / job_kill / job_list

```text
[job_output] job-123 (wait)
line1
line2
...
[status: completed]

[job_kill] job-123
requested cancellation of job job-123

[job_list]
job-1 [shell] running — npm test
job-2 [subagent] completed — review
```

- 调用头只显示 job id：`job_output` 在 `wait: true` 时追加 ` (wait)`；不显示 `timeout_ms`。`job_kill` 不显示 reason；`job_list` 不带参数。id 缺失或参数非法时回退通用参数形式。
- `job_output` 结果末尾的 `[status: ...]` 是状态行：不占 `maxResultLines`，始终显示在正文之后；紧邻其前的 `[output truncated]` 也随状态行保留。
- `job_output` 正文是宿主返回的增量（可能含 `[stderr]`），按 `/show-tools-result` 行数和 `toolResultsLineWidth` 截断；没有正文时只显示状态行。
- `job_kill`、`job_list` 正文保持宿主文本；`job_list` 空列表显示 `(no background jobs)`，每行 `<id> [<kind>] <status> — <label>`。
- `maxResultLines=0`：`job_output` 显示调用头 + 状态行；`job_kill`/`job_list` 只显示调用头。
- markdown：调用头形如 `**job_output**(<id> (wait))` / `**job_kill**(<id>)` / `**job_list**()`；正文用 `text` fence；`job_output` 的状态行在 fence 外，每行用单反引号包裹（`[output truncated]` 同样）；call 与 result 之间空行，不插 `---`。

### 5.5 通用工具

```text
[工具名] (raw 参数)
<工具输出>
```

- 参数压空白、截断 `argsLineWidth`；无参数/显式空串统一 `()`：`[foo] ()` / `**foo**()`。
- 空对象 `{}` 不是无参数：`[foo] ({})` / `**foo**(`{}`)`。
- 输出取工具结果文本；空输出只显示头部（A/B），C 的空输出按第 7 节显示 `(no output)`。
- 错误时不再改变调用头，统一在结果段前加错误标记（第 6 节）。
- 不显示时长；超时/取消按错误文本显示。

## 6. 错误

工具调用本身失败（`result.isError` / `result.error`）时：

plain：

```text
[foo] ({"x":1})
[dsh错误：工具失败]
ToolError: EACCES — denied
```

markdown：

`````markdown
**foo**(`{"x":1}`)

**dsh错误：工具失败**

````text
ToolError: EACCES — denied
````
`````

- 错误标记固定为 `[dsh错误：工具失败]` / `**dsh错误：工具失败**`；不再使用 `[工具失败]`。
- 错误文本优先用 `name: code — reason` 拼装（name/code 都有才拼，reason 非空才追加）；字段缺失时用结果文本；都为空时用 `（未知错误）`。
- 错误标记不占 `maxResultLines`；错误正文占行数预算，并受 `toolResultsLineWidth`。
- `maxResultLines=0` 时只显示调用头 + 错误标记（正文不显示）。
- markdown 错误正文统一 `text` fence；write/edit 的 diff 仍用 `diff` fence。
- bash 非零 exit code 不触发错误标记；只有 `isError`/`error` 触发。
- 结果被 `/show-tools-result` 过滤时不显示错误标记，只显示调用头；C 的结果过滤同理。

## 7. 独立工具结果（C）

```text
[工具结果] 工具名(callId: <callId>)
<结果文本>
```

markdown：

```markdown
**[工具结果]** 工具名(callId: <callId>)

<结果文本 / fence>
```

- 不重复参数/调用头；工具名取调用记录并标注 callId（见第 1 节），缺失时用 `工具`。
- 头与 body 之间 plain 单换行、markdown 空行；**不插 `---`**。
- body 复用工具结果规则：通用 `(no output)`/文本；bash 走第 3 节；read/write/edit 走第 4 节；glob/grep/present 走第 5 节；job_output/job_kill/job_list 走第 5 节；错误加标记。
- C 没有 args：read 路径只能来自 `meta.path`/信封；write 新建无法从参数合成 diff，只显示宿主句。
- `/show-tools` 或 `/show-tools-result` 任一不匹配时 C 直接为空。
- 空结果：通用 `(no output)`；C 的 bash/read 同第 3/4 节；write/edit 空结果 `(no output)`。
- `maxResultLines=0`：通用/read/glob/grep/present/job_kill/job_list 只显示头部；job_output 显示头部+状态行；bash 显示头部+状态；write/edit 显示头部+宿主句；错误显示头部+标记。
- present 在 C 场景没有调用参数，因此只显示结果里的路径，不显示调用参数中的 description；job_output 在 C 场景仍保留末尾 `[status: ...]` 状态行，job_kill/job_list 的 C 结果只有正文。

### 7.1 非预期工具事件

所属 step/turn 结束后才到达的 `tool/call`、`tool/result`，或没有对应调用的结果（见 [完整块与输出顺序](output-flow.md) §2.3），每条实时输出一个提示：不进入 FIFO、不带 footer、不受 `/show-*` 影响，plain 与 markdown 同形。

```text
[WARNING：非预期工具调用] bash(callId: c1) (echo hi)
[WARNING：非预期工具结果] bash(callId: c1)
<结果文本>
```

- 调用头：普通调用头去掉开头的 `[工具名]`，接在提示标签之后，工具名标注 callId；参数行数、宽度限制同普通调用头。
- 结果：工具名取调用记录并标注 callId，查不到调用记录时只显示 `callId <id>`；正文复用 C 的结果规则（第 3/4/5 节）与第 6 节的错误规则，没有正文时只有头。

### 7.2 未结束工具调用

`step/end` 时仍未收到结果的 B（当前实现，见 [完整块与输出顺序](output-flow.md) §2.2）按完整块关闭：进入 FIFO、带 footer，不受 `/show-*` 影响，plain 与 markdown 同形。

```text
[WARNING：非预期未结束工具调用] bash(callId: c1)
```

## 8. 尝试（E）与助手（A）

A（`assistant/message`）和 E（`assistant/attempt`）共用 assistant 渲染：

- 只取 reasoning/text；顺序：思考在前，正文在后。
- 思考/正文完全不转义；模型输出本身就是 markdown。
- 思考显示由 `/show-thinking` 控制；思考行数 `-1` 不限制、`0` 只显示头部；正文无行数限制。
- 两者思考/正文都受 `textResultsLineWidth`；markdown 的 `> ` 前缀不计入宽度。

plain：

```text
[思考] · 3s
思考内容
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
正文内容
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[bash] (echo hi)
hi
```

markdown：

`````markdown
_思考 · 3s_
> 思考内容

---

正文内容

---

**bash**(`echo hi`)

````text
hi
````
`````

- 思考头：plain `[思考] · Ns` / `[思考]`；markdown `_思考 · Ns_` / `_思考_`。秒数按 `floor(ms/1000)`，原始时长 >= 1s 才显示；E 通常没有时长。
- 思考内容：plain 下一行原文；markdown 每行 `> `，空行 `>`。
- A 的思考/正文/工具段之间用分隔（plain `separator`，markdown `---`）。
- A 渲染后 trim 为空则整块丢弃；E **永远不为空**，没有思考/正文时只输出首行 `[WARNING: 非完整块] assistant/attempt`。
- E 首行固定 `[WARNING: 非完整块] assistant/attempt`（plain 单换行，markdown 空行），其后是类 A 的思考/正文；不显示 `[尝试]`。
  - `assistant/attempt` 也包括同一步内失败后重试，所以出现 E 不代表回合已结束；回合是否结束由回合结束提示表示（[完整块与输出顺序](output-flow.md) §3.3）。
- E 不吸收工具段、不会成为目标 A、不是 idle 标记。

## 9. 异步通知（N）

source → 标签映射（哪些来源展示见 [完整块与输出顺序](output-flow.md) §4.1）：

| source | 标签 |
|---|---|
| `tool-jobs` | `[任务]` |
| `subagent-settled` | `[子 agent]` |
| `agent-message` | `[agent]` |
| `team-message` | `[team]` |
| `webhook` | `[webhook]` |
| `schedule` | `[schedule]` |

- plain：`[标签]\n<消息文本>`；markdown：`**[标签]**\n\n<消息文本>`。
- 消息文本最多 20 行，超出追加 `...`；不应用 `textResultsLineWidth`（按当前决策）。
- `subagent-settled` 受 `/show-subagent-result` 控制；off 时整条不显示。非用户唤醒仍会另发一条不含结论的 `[状态变更] 模型自动唤醒`（见 [状态显示与转变时序](status-flow.md) §3.4）；`/show-*` 不过滤自动唤醒标记。
- 不做 `tool-jobs` / `subagent-settled` 去重；不做其它来源扩展。
- 空消息不渲染；N 的块/聚合/footer 行为见 [完整块与输出顺序](output-flow.md) 第 4 节。

## 10. 压缩块（K）

压缩开始（`K_start`）：

```text
[压缩] 已开始压缩，当前ctx 13k/64k (20%)
```

压缩结束（`K_end`）：

```text
[压缩] 压缩已结束，当前ctx 9k/64k (14%)，摘要：
<摘要，最多 N 行>
```

压缩中止（`K_abort`）：

```text
[压缩] 压缩已中止。
```

- `当前ctx` 与 footer 的 ctx 是同一片段、同一口径（缺失时 `--/-- (--%)`）：`K_start` 取 `compaction/start` 时刻，`K_end` 取 `compaction/end` 时刻（压缩后的占用）。
- 摘要保留的行数由 `/show-compact-summary` 控制：默认 3 行，`-1` 不限制，超出时追加单独一行 `...`；为 `0` 或摘要为空时不带“，摘要：”。摘要由宿主提供，不做二次摘要，不应用 `textResultsLineWidth`。
- markdown：`**[压缩]** 已开始压缩，当前ctx …` / `**[压缩]** 压缩已结束，当前ctx …，摘要：\n\n<摘要>` / `**[压缩]** 压缩已中止。`。
- 触发时机见 [完整块与输出顺序](output-flow.md) 2.6；压缩块是实时输出，不进入 FIFO、不带 footer。本文只定义文本。
- 随后的 `compact-checkpoint` user/message 不重复显示（见 output-flow）。

## 11. `/show-*` 的渲染效果

命令语法、默认值、成功/错误回复见 [命令与配置](commands-and-config.md) §3；这里只定义渲染影响：

- `/show-tools` 按工具名（JS 正则、区分大小写）决定调用是否可见，并控制 bash 命令行显示行数。
- `/show-tools-result` 只在对应调用可见时生效，按工具名决定结果是否可见和显示行数。
- `/show-thinking` 控制思考块是否渲染及行数。
- `/show-compact-summary` 控制 K_end 保留的摘要行数（默认 3）。
- `/show-subagent-result` 控制 `[子 agent]` 结论是否渲染；主 agent→子 agent 的 tool/call 不受影响。off 时不显示结论；非用户唤醒仍由 `[状态变更] 模型自动唤醒` 表示，标记不显示结论，也不受本开关影响。
- 行数 `-1` 不限制，`0` 只显示头部；输出为空时按各节规则。
- 只影响之后渲染的内容，不重写已发出的气泡；设置持久化到 `~/.dsh-imi/window.json`，启动时恢复。
- 问卷不受 `/show-tools`/`/show-tools-result` 影响；见第 12 节。

## 12. 问卷

问卷使用专用格式，不走普通工具卡：

- `ask_user_question` 的 `tool/call` 和 `tool/result` 不渲染为工具卡，不出现在 A 的工具段、B 或 C 中；不受 `/show-tools`/`/show-tools-result` 影响。块级隐藏规则见 [完整块与输出顺序](output-flow.md) §2。
- 问卷提示由核心按 [审批与问卷](interactions.md) §3.1 实时发送，不带 footer，不进入 FIFO、不参与聚合；格式固定为 `[问卷] (<n>/<N>) <问题>` + 选项 + `/reply <自定义回答>`。
- 问卷答案/工具结果不回显为工具结果；用户只看到提示、指导气泡和后续对话。
- 问卷不使用 `/show-tools-result` 的行数/过滤；题干和选项由宿主提供，dsh-imi 只加页号和序号。
- markdown 下问卷/审批提示保持原样（单换行），不套用命令输出的 `\n\n`；这是已知限制。

## 13. 已知限制

- stdout/stderr 只按文本约定拆分；内容本身出现单独 `[stderr]` 行时可能拆错（取最后一个）。
- 输出内容恰好以状态行文本结尾时会被当状态行剥离；`[exit code: 0]` 一律隐藏。
- `[output truncated; ...]` 在 stdout 中间时不会被末尾剥离，会作为正文显示并计入预算。
- 模型正文包含未闭合代码 fence 时，后续 `---`/footer 可能被吞进代码块；不做 markdown 解析。
- write 新建文件没有 diff（`meta.diffs` 为空）；只有更新已有文件才有 `+`/`-` 行。
- diff 只显示非空行；`FileDiff` 无法区分“零行”和“单个空行”，单个空 context 行会丢失。
- C 块没有调用参数，read 路径只能来自结果 meta/信封；write 新建无法合成 diff；present 只显示路径，不显示调用参数里的 description。
- glob/grep 的结构化 meta 缺失时回退宿主文本，可能显示完整的 `(Showing ...)`/spill 行。
- present 不读文件系统，因此不显示 dsh-tui 文件卡里的大小/修改时间；依赖结果文本的 `Presented <path>` 行。
- glob/grep 的 `... (<total> total)` 标记不占 `maxResultLines`，与普通正文行预算不同。
- job_output 的状态行依赖宿主结果末尾恰好是 `[status: ...]`；格式变化时回退普通正文，状态行可能被行数预算截断。
- job_kill/job_list 正文保持宿主文本：job_list 的尾部 job 可能被 `maxResultLines` 截断，job_kill 的 already-finished 状态是句内文本，不做单独状态行处理。
- job_output 只在 `[output truncated]` 紧邻状态行时把它一起移到预算外；其它位置的截断提示仍留在正文。
- 偶数/奇数预算的 `ceil` 语义见 §3.4；奇数 B 可能显示 `2 * ceil(B/2)` 行。
- markdown 下审批/问卷提示仍是单换行，与命令输出的段落化不一致。

## 14. 不变量

1. bash 现在解析末尾状态行，并按文本约定拆分 stdout/stderr；非零 exit 不算工具错误。
2. glob/grep 优先使用结构化搜索 meta（paths/matches），present 优先使用 args.files + `Presented` 行；三者都不读文件系统。
3. job_output 的 `[status: ...]`（以及紧邻的 `[output truncated]`）是预算外状态行；job_kill/job_list 正文保持宿主文本。
4. 工具参数/结果的行数/截断可配置；`...` 不占预算；glob/grep 的 total 标记也不占 `maxResultLines`。
5. 问卷不重复普通工具卡，且不受 `/show-*` 影响；子 agent 内部 transcript 不搬进主窗口。
6. 过滤只影响之后渲染的内容，不重写已发出的气泡。
7. 工具可见性先 call 后 result；call 不可见时 result 不渲染（语义见 output-flow）。
8. 问卷等待时只接受选项序号、`/reply <自定义回答>` 和 `/esc`；其它输入回指导气泡。
9. footer 生成逻辑和文本不变；只有 footer 前的拼接在 markdown 下变为空行。
