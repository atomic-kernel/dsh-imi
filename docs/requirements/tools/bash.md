# bash

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的划分、并入结果的判断、失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

- 调用参数：命令行（现有文档未给出参数字段名），可以多行；无参数或命令显式为空也是合法输入。
- 结果（成功）：结果文本按文本约定分为三部分——末尾连续的 DSH 状态行、可选的单独一行 `[stderr]`、以及 `[stderr]` 前后的 stdout / stderr 正文。现有文档没有为 bash 定义 `meta`，沿用通用规则。
- 状态行只从结果文本末尾识别，正文中间出现同样文本不算：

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

- 结果（失败）：`tool/result` 带 `isError` 或 `error`（错误对象含 `name` / `code` / `reason`，可缺失）。命令非零退出不是工具失败，只有 `isError`/`error` 触发错误标记。

## 2. 字段映射

| 部分 | 调用与结果合并（一条气泡） | 失败 | 没并入结果（调用气泡带 callId；结果到达后 `[工具结果]` 气泡） | 退回通用渲染 |
|---|---|---|---|---|
| 调用头 | 来源：调用参数的命令行。每行截断 `argsLineWidth`；显示行数由 `/show-tools` 行数控制（`-1` 不限制），超限在括号/fence 内追加单独一行 `...`（markdown 下行数为 1 时不追加，只用 inline code 显示第一行）。无参数/显式空命令显示 `()`；行数为 0 且命令存在时不显示括号/fence | 同左，调用头不因失败改变 | 调用气泡：同左，工具名标注 callId（`bash(callId: <callId>)`）。结果气泡：头固定为 `[工具结果] bash(callId: <callId>)`，不重复命令行 | — |
| 内容（结果正文） | 来源：结果文本剥离末尾状态行后，以最后一个单独的 `[stderr]` 行分出的 stdout / stderr。两路各按配额显示行数，每行截断 `toolResultsLineWidth`，每路超限各追加一行 `...`；没有 stdout/stderr 时显示 `(no output)` | 不拆分 stdout/stderr，不单独显示正文 | 结果气泡：正文规则同左；空结果 `(no output)`；`/show-tools-result` 行数为 0 时只有头 + 状态行 | — |
| 状态行 | 来源：结果文本末尾连续的 DSH 状态行。`[exit code: 0]` 不显示，其它保持原顺序显示在正文之后；不占行数额度、不做宽度截断 | 不剥离、不单独显示 | 结果气泡：仍保留；`/show-tools-result` 行数为 0 时显示头 + 状态行 | — |
| 错误文本 | — | 来源：`error` 的 `name` / `code` / `reason`，字段缺失时用结果文本。标记 `[工具执行失败]`（markdown `**工具执行失败**`）不占行数额度；错误正文占行数额度并受 `toolResultsLineWidth`；行数为 0 时只显示调用头 + 标记；结果被 `/show-tools-result` 过滤时不显示标记 | 结果气泡：头 + 标记 + 错误文本，规则同左；行数为 0 时显示头 + 标记 | — |

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

调用头（命令行来自调用参数）：

```text
[bash] (命令行 1
命令行 2)
```

```markdown
**bash**(`单行命令`)
```

- 每行截断 `argsLineWidth`，显示行数由 `/show-tools` 行数控制，`-1` 不限制；行数只对 bash 命令行生效。行数超限时在括号/fence 内追加单独一行 `...`（markdown 下行数为 1 时的例外见下条）。
- 无参数/显式空命令：plain `[bash] ()`，markdown `**bash**()`；即使 `/show-tools` 行数为 0 也显示 `()`（没有参数可隐藏）。
- `/show-tools` 行数为 0 且命令参数存在：plain `[bash]`，markdown `**bash**`，不显示括号/fence；这是“参数存在但被隐藏”，不是“无参数”。
- markdown 下要显示的内容只有一行时用 inline code；多行命令（含行数截断后的 `...`）用 `**bash**` + 空行 + `bash` fence（4 个反引号）。例外：`/show-tools` 行数为 1 且命令超过 1 行时，不追加 `...`，只用 inline code 显示第一行，即 `**bash**(`第一行`)`；plain 仍是 `[bash] (第一行` 加一行 `...)`。所有由 dsh-imi 生成的 markdown fence 至少 4 个反引号；参数/内容里本身有更长反引号串时动态加长分隔符（至少比内容最长反引号串多 1）。

结果（先剥离末尾状态行，再拆 stdout / stderr）：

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

- 状态行：从结果文本末尾连续剥离 DSH 状态行；只从末尾识别，正文中间出现同样文本不算。状态行保持原顺序、不占行数额度、不做宽度截断。`[exit code: 0]` 不显示；其它状态行显示。markdown 状态行在 fence 外，每行用单反引号包裹（如 `` `[exit code: 1]` ``），fence 与状态行之间空行。
- stdout / stderr：先剥离末尾状态行，再在剩余文本中查找最后一个单独的 `[stderr]` 行。没有 `[stderr]` 则全部视为 stdout；stderr 为空时去掉标记；stdout 为空但 stderr 非空时 `[stderr]` 是第一行。stdout 末尾的结构性空行会去掉；`[stderr]` 前后不额外空行。
- 没有 stdout/stderr 时显示 `(no output)`（`/show-tools-result` 行数为 0 时不显示；宿主自身可能已给 `(no output)`，不重复添加）。
- `/show-tools-result` 行数为 0：plain 调用头 + 状态行；markdown 调用头 + 空行 + 加反引号的状态行（只要结果段有内容）。
- 行数预算的配额规则见 §4。

### 3.2 并入结果，失败

只有 `tool/result` 的 `isError`/`error` 触发失败显示；命令非零退出（如 `[exit code: 1]`）不算工具失败，仍按 §3.1 显示。失败时不拆分 stdout/stderr、不剥离状态行，按错误格式显示完整错误文本。

plain：

```text
[bash] (make)
[工具执行失败]
ToolError: EACCES — denied
```

markdown：

`````markdown
**bash**(`make`)

**工具执行失败**

````text
ToolError: EACCES — denied
````
`````

- 错误标记固定为 `[工具执行失败]` / `**工具执行失败**`，不占行数额度。
- 错误文本优先用 `name: code — reason` 拼装（name/code 都有才拼，reason 非空才追加）；字段缺失时用结果文本；都为空时用 `（未知错误）`。错误正文占行数额度，每行受 `toolResultsLineWidth`；markdown 错误正文统一 `text` fence。
- `/show-tools-result` 行数为 0 时只显示调用头 + 错误标记（正文不显示）；结果被 `/show-tools-result` 正则过滤时不显示错误标记，只显示调用头。

### 3.3 没并入结果（两条气泡）

调用气泡（结果未到，工具名标注 callId）：

```text
[bash(callId: c1)] (echo hi)
```

```markdown
**bash(callId: c1)**(`echo hi`)
```

结果到达后另起一条 `[工具结果]` 气泡：头为 `[工具结果] bash(callId: c1)`（markdown `**[工具结果]** bash(callId: c1)`），不重复命令行；正文与状态行规则同 §3.1。头与正文之间 plain 单换行、markdown 空行，不插 `---`。

成功，plain：

```text
[工具结果] bash(callId: c1)
hi
```

成功，markdown：

`````markdown
**[工具结果]** bash(callId: c1)

````text
hi
````
`````

失败，plain：

```text
[工具结果] bash(callId: c1)
[工具执行失败]
ToolError: EACCES — denied
```

失败，markdown：

`````markdown
**[工具结果]** bash(callId: c1)

**工具执行失败**

````text
ToolError: EACCES — denied
````
`````

- `/show-tools-result` 行数为 0 时显示头 + 状态行（失败时显示头 + 标记）；空结果（没有 stdout/stderr，也没有状态行）显示 `(no output)`。
- `/show-tools` 或 `/show-tools-result` 任一不匹配时结果气泡为空；调用气泡在结果被 `/show-tools-result` 过滤时不标 callId。

### 3.4 退回通用渲染的情形

现有文档没有规定 bash 退回通用渲染的情形：无参数/显式空命令显示 `[bash] ()` / `**bash**()`，不是退回通用渲染。其余沿用通用规则。

### 3.5 聚合与并入助手正文

- 开启 `/output-interval` 聚合（生效间隔 > 0）时，同一次发送里的多个块按 FIFO 顺序拼成一条气泡：块之间 plain 插入 `\n<separator>\n`（`separator` 为空串时为 `\n\n`），markdown 插入 `\n\n---\n\n`；分隔行不落进代码 fence。整条气泡只有一个 footer，在 flush 时生成一次（正文与 footer 之间 plain 单换行、markdown 空行）。块的生成、顺序与 footer 见 [完整块与输出顺序](../output-flow.md)。
- bash 的调用头与结果之间不插分隔行：plain 单换行，markdown 空行（只要结果段有内容）；markdown 的 `text` fence 与状态行之间同样是空行、无 `---`。`separator` 只影响 plain，markdown 忽略它。
- 调用出现在助手正文块（A）的可吸收期（A 仍处于工具窗口）内时，作为一段并入 A，按调用顺序追加在正文之后；该段与思考段、正文、其它工具段之间用分隔（plain `separator`，markdown `---`）：

plain：

```text
[思考（共1行）] · 3s
思考内容
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
正文内容
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[bash] (echo hi)
hi
```

markdown：

`````markdown
_思考（共1行） · 3s_
> 思考内容

---

正文内容

---

**bash**(`echo hi`)

````text
hi
````
`````

- 被 `/show-*` 隐藏的段不产生分隔行：调用不可见时整段（调用头 + 结果）不渲染，调用可见但结果被过滤时只保留调用头。分隔只在非空段/块之间插入，不产生首尾分隔。

### 3.6 非预期工具调用与非预期未结束工具调用

两者都不受 `/show-*` 影响，plain 与 markdown 同形。

非预期工具调用/结果（所属 step/turn 结束后才到达的调用或结果、没有对应调用的结果）：每条实时输出一个提示，不进入 FIFO、不带 footer。调用提示是提示标签 + 工具名（标注 callId）+ 普通调用头去掉开头 `[bash]` 后的部分，参数行数、宽度限制同普通调用头；结果提示的工具名标注 callId（查不到调用记录时只显示 `callId <id>`），正文复用 `[工具结果]` 气泡的结果规则与 §3.2 的错误规则，没有正文时只有头。

```text
[WARNING：非预期工具调用] bash(callId: c1) (echo hi)
[WARNING：非预期工具结果] bash(callId: c1)
<结果文本>
```

非预期未结束工具调用（`step/end` 时仍未收到结果的调用）：调用块定稿为只有一行的警告内容，随其后的 flush 发送（带 footer）。

```text
[WARNING：非预期未结束工具调用] bash(callId: c1)
```

## 4. 预算分配（`/show-*`）

| 开关 | 对 bash 的作用 |
|---|---|
| `/show-tools` 正则 | 按工具名（JS 正则、区分大小写）决定调用是否可见；调用不可见时结果也不渲染 |
| `/show-tools-result` 正则 | 只在调用可见时生效，按工具名决定结果是否可见；不匹配时只显示调用头（不标 callId），`[工具结果]` 气泡为空 |
| `/show-tools` 行数 | 只对 bash 命令行生效：命令行的显示行数（默认 1，`-1` 不限制，`0` 隐藏命令、只留 `[bash]` / `**bash**`），超限追加单独一行 `...`；markdown 下行数为 1 时不追加 `...`，只显示第一行 |
| `/show-tools-result` 行数 | stdout/stderr 正文与错误正文的行数预算 B：`-1` 不限制（两路全量）；`0` 不显示正文（调用头 + 状态行仍显示，失败时只剩调用头 + 错误标记）；`>0` 按下面的配额规则（默认 3） |
| `toolResultsLineWidth`（默认 500） | stdout/stderr 每行、错误文本每行的最大宽度；状态行不做宽度截断 |
| `argsLineWidth`（默认 150） | 调用头里命令行每一行的最大宽度 |

`/show-tools-result` 行数 B > 0 时的配额：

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
- 有意语义：奇数 B 且两路都有内容时，每路都向上取整，所以最多 `2 * ceil(B/2)` 行（例如 B=1 → 最多 2 行，B=21 → 最多 22 行）。这是为了保持两路公平，不改成严格 ≤ B。
- 占行数额度的行：stdout 行、stderr 行（空白行也占）。
- 不占行数额度的行：`[stderr]` 标记、状态行、`...` 行、调用头、错误标记；`...` 也不占宽度预算。

## 5. 已知限制

- stdout/stderr 只按文本约定拆分；内容本身出现单独 `[stderr]` 行时可能拆错（取最后一个）。
- 输出内容恰好以状态行文本结尾时会被当状态行剥离；`[exit code: 0]` 一律隐藏。
- `[output truncated; ...]` 由宿主拼在对应流末尾；stdout 的通知可能出现在 `[stderr]` 之前，因此不保证能被“末尾剥离”捕获；未捕获时留在正文并计入预算。
- 奇数预算的 `ceil` 语义见 §4；奇数 B 可能显示 `2 * ceil(B/2)` 行。
- 宽度截断按 UTF-16 长度计算，可能把 emoji 等代理对字符从中间切开。
