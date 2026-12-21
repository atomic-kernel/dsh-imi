# present

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的划分、并入结果的判断、失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

- 调用参数：`files`（本次声明的文件列表，每项含路径和可选的说明 `description`）。
- 结果（成功）：结果文本里可解析的 `Presented <path>` 行（按调用顺序一一对应）。渲染器不读文件系统；路径是否可读由核心注入的判定（只 `stat` 不读字节）给出，可读的绝对路径作为文件部件随本块发送（见 [媒体](../media.md) §2.2）。
- 结果（失败）：`tool/result` 带 `isError` 或 `error`（错误对象含 `name` / `code` / `reason`，可缺失）。

## 2. 字段映射

| 部分 | 调用与结果合并（一条气泡） | 失败 | 没并入结果（调用气泡带 callId；结果到达后 `[工具结果]` 气泡） | 退回通用渲染 |
|---|---|---|---|---|
| 调用头 | 来源：调用参数 `files`，显示本次声明的文件数。plain `[present] N 个文件`，markdown `**present**(N 个文件)` | 同左，调用头不因失败改变 | 调用气泡：同左，工具名标注 callId（`present(callId: <callId>)`）。结果气泡：头固定为 `[工具结果] present(callId: <callId>)`，不显示文件数 | 没有合法 `files` 时回退通用参数形式 |
| 内容（结果正文） | 来源：调用参数 `files` 与结果文本里解析后的 `Presented <path>` 行。每个声明的文件显示一行“路径 + 说明”：路径优先用 `Presented <path>`（按调用顺序一一对应），对不上时用调用参数里的路径；有说明时追加 ` — <description>`。行数/宽度预算同工具结果；`/show-tools-result` 行数为 0 时只显示调用头。markdown 用 `text` fence | 不显示正文，结果换成错误文本 | 结果气泡：没有调用参数，只显示结果里的 `Presented` 路径，不显示调用参数里的 description；没有可解析路径时回退宿主结果文本；空结果 `(no output)`；行数为 0 时只有头 | 结果一侧：只有结果、没有调用参数且没有可解析的 `Presented` 路径时回退宿主结果文本（按通用结果规则显示）；有调用参数时现有文档没有规定结果的回退情形 |
| 状态行 | — | — | — | — |
| 错误文本 | — | 来源：`error` 的 `name` / `code` / `reason`，字段缺失时用结果文本。标记 `[工具执行失败]`（markdown `**工具执行失败**`）不占行数额度；错误正文占行数额度并受 `toolResultsLineWidth`；行数为 0 时只显示调用头 + 标记；结果被 `/show-tools-result` 过滤时不显示标记 | 结果气泡：头 + 标记 + 错误文本，规则同左；行数为 0 时显示头 + 标记 | 沿用通用规则 |

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

plain：

```text
[present] 2 个文件
/tmp/a.pdf — 报告
/tmp/b.xlsx
```

markdown：

`````markdown
**present**(2 个文件)

````text
/tmp/a.pdf — 报告
/tmp/b.xlsx
````
`````

- 调用头显示本次声明的文件数 `N 个文件`；没有合法 `files` 时回退通用参数形式。
- 有调用参数时，每个声明的文件显示一行“路径 + 说明”（` — <description>`）：路径优先用结果文本里解析后的 `Presented <path>`（按调用顺序一一对应），对不上时用调用参数里的路径。
- 行数/宽度预算同工具结果；`/show-tools-result` 行数为 0 时只显示调用头。
- 不显示文件大小/修改时间（渲染不读文件系统）。
- markdown：调用头形如 `**present**(N 个文件)`，结果用 `text` fence；call 与 result 之间空行，不插 `---`。

### 3.2 并入结果，失败

错误结果仍显示工具调用头，结果换成错误文本。错误文本优先用 `name: code — reason` 拼装（name/code 都有才拼，reason 非空才追加）；字段缺失时用结果文本；都为空时用 `（未知错误）`。

plain：

```text
[present] 2 个文件
[工具执行失败]
ToolError: EACCES — denied
```

markdown：

`````markdown
**present**(2 个文件)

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
[present(callId: c1)] 2 个文件
```

```markdown
**present(callId: c1)**(2 个文件)
```

结果到达后另起一条 `[工具结果]` 气泡：头为 `[工具结果] present(callId: c1)`（markdown `**[工具结果]** present(callId: c1)`）。结果气泡没有调用参数，因此只显示结果里的路径，不显示调用参数里的 description。头与正文之间 plain 单换行、markdown 空行，不插 `---`。

成功，plain：

```text
[工具结果] present(callId: c1)
/tmp/a.pdf
/tmp/b.xlsx
```

成功，markdown：

`````markdown
**[工具结果]** present(callId: c1)

````text
/tmp/a.pdf
/tmp/b.xlsx
````
`````

失败，plain：

```text
[工具结果] present(callId: c1)
[工具执行失败]
ToolError: EACCES — denied
```

失败，markdown：

`````markdown
**[工具结果]** present(callId: c1)

**工具执行失败**

````text
ToolError: EACCES — denied
````
`````

- `/show-tools-result` 行数为 0 时只显示头（失败时显示头 + 标记）；空结果 `(no output)`；没有可解析的 `Presented` 路径时回退宿主结果文本。
- `/show-tools` 或 `/show-tools-result` 任一不匹配时结果气泡为空；调用气泡在结果被 `/show-tools-result` 过滤时不标 callId。

### 3.4 退回通用渲染的情形

- 调用头：没有合法 `files` 时回退通用参数形式（显示压成一行并截断 `argsLineWidth` 的原始参数）。
- 结果：只有结果、没有调用参数且没有可解析的 `Presented` 路径时回退宿主结果文本，按通用结果规则显示。
- 调用头回退通用参数形式时结果如何显示，现有文档没有单独规定；沿用通用规则。

### 3.5 聚合与并入助手正文

- 开启 `/output-interval` 聚合（生效间隔 > 0）时，同一次发送里的多个块按 FIFO 顺序拼成一条气泡：块之间 plain 插入 `\n<separator>\n`（`separator` 为空串时为 `\n\n`），markdown 插入 `\n\n---\n\n`；分隔行不落进代码 fence。整条气泡只有一个 footer，在 flush 时生成一次（正文与 footer 之间 plain 单换行、markdown 空行）。块的生成、顺序与 footer 见 [完整块与输出顺序](../output-flow.md)。
- present 的调用头与结果之间不插分隔行：plain 单换行，markdown 空行（只要结果段有内容）。`separator` 只影响 plain，markdown 忽略它。
- 调用出现在助手正文块（A）的可吸收期（A 仍处于工具窗口）内时，作为一段并入 A，按调用顺序追加在正文之后；该段与思考段、正文、其它工具段之间用分隔（plain `separator`，markdown `---`）。
- 被 `/show-*` 隐藏的段不产生分隔行：调用不可见时整段（调用头 + 结果）不渲染，调用可见但结果被过滤时只保留调用头。分隔只在非空段/块之间插入，不产生首尾分隔。

### 3.6 非预期工具调用与非预期未结束工具调用

两者都不受 `/show-*` 影响，plain 与 markdown 同形。

非预期工具调用/结果（所属 step/turn 结束后才到达的调用或结果、没有对应调用的结果）：每条实时输出一个提示，不进入 FIFO、不带 footer。调用提示是提示标签 + 工具名（标注 callId）+ 普通调用头去掉开头 `[present]` 后的部分（文件数），参数行数、宽度限制同普通调用头；结果提示的工具名标注 callId（查不到调用记录时只显示 `callId <id>`），正文复用 `[工具结果]` 气泡的结果规则（只有结果、没有调用参数：只显示路径）与 §3.2 的错误规则，没有正文时只有头。

```text
[WARNING：非预期工具调用] present(callId: c1) 2 个文件
[WARNING：非预期工具结果] present(callId: c1)
/tmp/a.pdf
/tmp/b.xlsx
```

非预期未结束工具调用（`step/end` 时仍未收到结果的调用）：调用块定稿为只有一行的警告内容，随其后的 flush 发送（带 footer）。

```text
[WARNING：非预期未结束工具调用] present(callId: c1)
```

## 4. 预算分配（`/show-*`）

| 开关 | 对 present 的作用 |
|---|---|
| `/show-tools` 正则 | 按工具名（JS 正则、区分大小写）决定调用是否可见；调用不可见时结果也不渲染 |
| `/show-tools-result` 正则 | 只在调用可见时生效，按工具名决定结果是否可见；不匹配时只显示调用头（不标 callId），`[工具结果]` 气泡为空 |
| `/show-tools` 行数 | 不生效（只对 bash 命令行生效） |
| `/show-tools-result` 行数 | 文件行（每个文件一行）的行数预算：默认 3 行，`-1` 不限制，`0` 只显示调用头；超出追加单独一行 `...`。失败时错误正文占同一预算 |
| `toolResultsLineWidth`（默认 500） | 每个文件行（路径 + 说明）、错误文本每行的最大宽度 |
| `argsLineWidth`（默认 150） | 调用头只有数量 `N 个文件`，现有文档没有为它规定宽度截断；回退通用参数形式时用于原始参数 |

- 占行数额度的行：每个文件行、错误正文的每一行。
- 不占行数额度的行：调用头、`...` 标记、错误标记。

## 5. 已知限制

- C 块没有调用参数，present 只显示路径，不显示调用参数里的 description。
- present 的渲染不读文件系统，因此不显示 dsh-tui 文件卡里的大小/修改时间；依赖结果文本的 `Presented <path>` 行。可读的 `Presented` 路径另作为文件发送，不受 `/show-tools-result` 控制。
- 宽度截断按 UTF-16 长度计算，可能把 emoji 等代理对字符从中间切开。
