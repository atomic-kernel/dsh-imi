# grep

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的划分、并入结果的判断、失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

- 调用参数：`pattern`（搜索模式）；可选 `path`（搜索目录）、`include`（文件过滤）。
- 结果（成功）：优先使用宿主结果 `meta` 里的结构化匹配（`shape: 'matches'`）：每个文件先一行路径，再逐行 `${lineNumber}: ${line}`。结构化结果可带 `truncated` 标记与 `total`（规则同 glob）。没有结构化匹配时使用宿主结果文本（空搜索通常是 `No matches found`）。
- 结果（失败）：`tool/result` 带 `isError` 或 `error`（错误对象含 `name` / `code` / `reason`，可缺失）。

## 2. 字段映射

| 部分 | 调用与结果合并（一条气泡） | 失败 | 没并入结果（调用气泡带 callId；结果到达后 `[工具结果]` 气泡） | 退回通用渲染 |
|---|---|---|---|---|
| 调用头 | 来源：`pattern`，有 `path` 时追加 ` in <path>`，有 `include` 时再追加 ` (<include>)`；压成单行并截断 `argsLineWidth`。plain `[grep] <pattern> in <path> (<include>)`，markdown `**grep**(<pattern> in <path> (<include>))` | 同左，调用头不因失败改变 | 调用气泡：同左，工具名标注 callId（`grep(callId: <callId>)`）。结果气泡：头固定为 `[工具结果] grep(callId: <callId>)`，不重复参数 | 没有合法 `pattern` 时回退通用参数形式 |
| 内容（结果正文） | 来源：`meta` 里的结构化匹配（`shape: 'matches'`），每个文件先一行路径，再逐行 `${lineNumber}: ${line}`；不显示宿主的 `Found ...` 头。标记 `truncated` 时末尾追加 `... (<total> total)`；行数、宽度与 total 标记规则同 glob。没有结构化匹配时显示宿主结果文本（空搜索通常 `No matches found`）。markdown 用 `text` fence | 不显示正文，结果换成错误文本 | 结果气泡：正文只来自结果，规则同左（空结果 `(no output)`；`/show-tools-result` 行数为 0 时只有头） | 没有结构化匹配、匹配为空或 meta 缺失时回退宿主结果文本，按通用结果规则显示 |
| 状态行 | —（`... (<total> total)` 是结果正文的末行，不占行数额度，见 §4） | — | — | — |
| 错误文本 | — | 来源：`error` 的 `name` / `code` / `reason`，字段缺失时用结果文本。标记 `[工具执行失败]`（markdown `**工具执行失败**`）不占行数额度；错误正文占行数额度并受 `toolResultsLineWidth`；行数为 0 时只显示调用头 + 标记；结果被 `/show-tools-result` 过滤时不显示标记 | 结果气泡：头 + 标记 + 错误文本，规则同左；行数为 0 时显示头 + 标记 | 沿用通用规则 |

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

plain：

```text
[grep] TODO in src (*.ts)
src/a.ts
12: TODO x
15: TODO y
src/b.ts
3: ok
```

markdown：

`````markdown
**grep**(`TODO in src (*.ts)`)

````text
src/a.ts
12: TODO x
15: TODO y
src/b.ts
3: ok
````
`````

- 调用头取 `pattern`；有 `path` 时追加 ` in <path>`，有 `include` 时再追加 ` (<include>)`。参数压成单行并截断 `argsLineWidth`。
- 结果优先用宿主结果里的结构化匹配（`shape: 'matches'`）渲染：每个文件先一行路径，再逐行 `${lineNumber}: ${line}`；不再显示宿主的 `Found ...` 头。
- 结构化结果标记 `truncated` 时，末尾追加 `... (<total> total)`；行数/宽度预算和 total 标记规则同 glob。
- 没有结构化匹配、匹配为空或 meta 缺失时回退宿主结果文本；空搜索显示宿主文本（通常 `No matches found`）。
- `/show-tools-result` 行数为 0：只显示调用头。
- markdown：调用头形如 `**grep**(<pattern> in <path> (<include>))`，结果用 `text` fence；call 与 result 之间空行，不插 `---`。

### 3.2 并入结果，失败

错误结果仍显示工具调用头，结果换成错误文本。错误文本优先用 `name: code — reason` 拼装（name/code 都有才拼，reason 非空才追加）；字段缺失时用结果文本；都为空时用 `（未知错误）`。

plain：

```text
[grep] TODO in src (*.ts)
[工具执行失败]
ToolError: EACCES — denied
```

markdown：

`````markdown
**grep**(`TODO in src (*.ts)`)

**工具执行失败**

````text
ToolError: EACCES — denied
````
`````

- 错误标记固定为 `[工具执行失败]` / `**工具执行失败**`，不占行数额度；错误正文占行数额度，每行受 `toolResultsLineWidth`；markdown 错误正文统一 `text` fence。
- `/show-tools-result` 行数为 0 时只显示调用头 + 错误标记（正文不显示）；结果被 `/show-tools-result` 正则过滤时不显示错误标记，只显示调用头。

### 3.3 没并入结果（两条气泡）

调用气泡（结果未到，工具名标注 callId）：

```text
[grep(callId: c1)] TODO in src (*.ts)
```

```markdown
**grep(callId: c1)**(`TODO in src (*.ts)`)
```

结果到达后另起一条 `[工具结果]` 气泡：头为 `[工具结果] grep(callId: c1)`（markdown `**[工具结果]** grep(callId: c1)`），不重复参数；正文只来自结果，规则同 §3.1。头与正文之间 plain 单换行、markdown 空行，不插 `---`。

成功，plain：

```text
[工具结果] grep(callId: c1)
src/a.ts
12: TODO x
15: TODO y
src/b.ts
3: ok
```

成功，markdown：

`````markdown
**[工具结果]** grep(callId: c1)

````text
src/a.ts
12: TODO x
15: TODO y
src/b.ts
3: ok
````
`````

失败，plain：

```text
[工具结果] grep(callId: c1)
[工具执行失败]
ToolError: EACCES — denied
```

失败，markdown：

`````markdown
**[工具结果]** grep(callId: c1)

**工具执行失败**

````text
ToolError: EACCES — denied
````
`````

- `/show-tools-result` 行数为 0 时只显示头（失败时显示头 + 标记）；空结果 `(no output)`。
- `/show-tools` 或 `/show-tools-result` 任一不匹配时结果气泡为空；调用气泡在结果被 `/show-tools-result` 过滤时不标 callId。

### 3.4 退回通用渲染的情形

- 调用头：没有合法 `pattern` 时回退通用参数形式（显示压成一行并截断 `argsLineWidth` 的原始参数）。
- 结果：没有结构化匹配、匹配为空或 meta 缺失时回退宿主结果文本，按通用结果规则显示（可能显示完整的 `(Showing ...)`/spill 行）。
- 两处回退互相独立：现有文档没有规定调用头回退时结果也要回退，或结果回退时调用头也要回退。

### 3.5 聚合与并入助手正文

- 开启 `/output-interval` 聚合（生效间隔 > 0）时，同一次发送里的多个块按 FIFO 顺序拼成一条气泡：块之间 plain 插入 `\n<separator>\n`（`separator` 为空串时为 `\n\n`），markdown 插入 `\n\n---\n\n`；分隔行不落进代码 fence。整条气泡只有一个 footer，在 flush 时生成一次（正文与 footer 之间 plain 单换行、markdown 空行）。块的生成、顺序与 footer 见 [完整块与输出顺序](../output-flow.md)。
- grep 的调用头与结果之间不插分隔行：plain 单换行，markdown 空行（只要结果段有内容）。`separator` 只影响 plain，markdown 忽略它。
- 调用出现在助手正文块（A）的可吸收期（A 仍处于工具窗口）内时，作为一段并入 A，按调用顺序追加在正文之后；该段与思考段、正文、其它工具段之间用分隔（plain `separator`，markdown `---`）。
- 被 `/show-*` 隐藏的段不产生分隔行：调用不可见时整段（调用头 + 结果）不渲染，调用可见但结果被过滤时只保留调用头。分隔只在非空段/块之间插入，不产生首尾分隔。

### 3.6 非预期工具调用与非预期未结束工具调用

两者都不受 `/show-*` 影响，plain 与 markdown 同形。

非预期工具调用/结果（所属 step/turn 结束后才到达的调用或结果、没有对应调用的结果）：每条实时输出一个提示，不进入 FIFO、不带 footer。调用提示是提示标签 + 工具名（标注 callId）+ 普通调用头去掉开头 `[grep]` 后的部分，参数行数、宽度限制同普通调用头；结果提示的工具名标注 callId（查不到调用记录时只显示 `callId <id>`），正文复用 `[工具结果]` 气泡的结果规则与 §3.2 的错误规则，没有正文时只有头。

```text
[WARNING：非预期工具调用] grep(callId: c1) TODO in src (*.ts)
[WARNING：非预期工具结果] grep(callId: c1)
src/a.ts
12: TODO x
```

非预期未结束工具调用（`step/end` 时仍未收到结果的调用）：调用块定稿为只有一行的警告内容，随其后的 flush 发送（带 footer）。

```text
[WARNING：非预期未结束工具调用] grep(callId: c1)
```

## 4. 预算分配（`/show-*`）

| 开关 | 对 grep 的作用 |
|---|---|
| `/show-tools` 正则 | 按工具名（JS 正则、区分大小写）决定调用是否可见；调用不可见时结果也不渲染 |
| `/show-tools-result` 正则 | 只在调用可见时生效，按工具名决定结果是否可见；不匹配时只显示调用头（不标 callId），`[工具结果]` 气泡为空 |
| `/show-tools` 行数 | 不生效（只对 bash 命令行生效） |
| `/show-tools-result` 行数 | 匹配行（文件路径行与 `行号: 内容` 行；回退宿主文本时为文本行）的行数预算：默认 3 行，`-1` 不限制，`0` 只显示调用头；超出追加单独一行 `...`，与 total 标记合并为一行。失败时错误正文占同一预算 |
| `toolResultsLineWidth`（默认 500） | 每个匹配行（回退宿主文本时为文本每行）、错误文本每行的最大宽度 |
| `argsLineWidth`（默认 150） | 调用头 `<pattern> in <path> (<include>)` 压成单行后的最大宽度 |

- 占行数额度的行：匹配行（回退宿主文本时为文本行）、错误正文的每一行。
- 不占行数额度的行：`... (<total> total)` 标记（含与行数/宽度超限合并后的 `...`）、调用头、错误标记。

## 5. 已知限制

- glob/grep 的结构化 meta 缺失时回退宿主文本，可能显示完整的 `(Showing ...)`/spill 行。
- glob/grep 的 `... (<total> total)` 标记不占行数额度，与普通正文行预算不同。
- 宽度截断按 UTF-16 长度计算，可能把 emoji 等代理对字符从中间切开。
