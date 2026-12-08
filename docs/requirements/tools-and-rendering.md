# 工具与渲染

> 本文只写渲染文本、截断、分隔和 `/show-*` 的渲染效果；块的生成/可见性/顺序/FIFO/footer 见
> [完整块与输出顺序](output-flow.md)，命令语法/默认值/回复见 [命令与配置](commands-and-config.md)。
> 默认 plain；`markdown: true` 时启用 markdown 文本。两种模式共享块数据、过滤、行数预算和状态行规则，
> 只有文本形状与段/块拼接不同。

## 1. 总则

- 所有工具调用和结果默认都要渲染，但问卷工具例外：按第 11 节专用格式，不显示普通工具卡，也不受 `/show-tools`/`/show-tools-result` 影响。
- 仅 bash、read、write、edit 做专门格式；问卷走专用格式（第 11 节）；其它工具用通用 fallback。
- 工具调用先显示调用信息；结果到达后显示结果。问卷的 call/result 不产生 A 段/B/C。
- 参数压空白并截断 `argsLineWidth`（默认 150）；read/write/edit 显示的文件名也按此截断。路径优先级：`result.meta.path` > 完整 `<path>` 信封 > 参数 `file_path`；都没有时回退通用参数形式。
- 工具结果/错误文本逐行截断 `toolResultsLineWidth`（默认 500）；A 吸收的工具段、B、C 共用。
- A/E 的思考与正文逐行截断 `textResultsLineWidth`（默认 10000）；N/K 不截断。
- 结果最多 N 行，由 `/show-tools-result` 控制；`-1` 不限制，`0` 只显示头部（以及不占预算的状态行/错误标记/host 文本）。
- 截断标记统一 ASCII `...`：单行超宽保留前 N 字符并追加 `...`；行数超限追加单独一行 `...`。`...` 不占宽度/行数预算。
- 截断顺序：先按行数选行，再逐行宽度截断；行尾 `...` 表示单行超宽，单独一行 `...` 表示行数超限，两者可同时出现。
- 分隔：plain 用 `separator` 配置行；markdown 固定 `---`（前后空行）。plain 的 call 与 result 之间只用单换行；markdown 的 call 与 result 之间用 `\n\n---\n\n`（只要结果段有内容）。C 块头与 body 之间不插 `---`。
- 正文与 footer 之间：plain 单换行；markdown 空行（footer 独立段落）。footer 文本/生成时机不变。
- 输出纯文本，不做 ANSI 颜色；参数/正文不转义（模型输出本身就是 markdown）。
- 命令回复：dsh-imi 自己生成的 `/help`、`/status`、`/sessions`、`/models`、`/skills`、`/preset` 等多行文本在 markdown 下按空行分段；`/goal`、`/compact` 等宿主透传的 `result.text` 原样显示，不做段落化。
- 不显示工具时长；bash 现在解析状态行与 stdout/stderr；write/edit 现在用 `meta.diffs` 做结构化 diff。

## 2. 分隔与拼接

| 位置 | plain | markdown |
|---|---|---|
| 同次 flush 的块之间 | `\n<separator>\n`；`separator` 为空串时 `\n\n` | `\n\n---\n\n` |
| A/E 思考 ↔ 正文 ↔ 工具段 | 同上 | 同上 |
| A/B call ↔ result | 单换行，不插 separator | `\n\n---\n\n`（结果段有内容时） |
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
- markdown 多行命令（含行数截断后的 `...`）用 `**bash**` + 空行 + ```` ```bash ```` fence；单行用 inline code。参数里本身有反引号时动态加长分隔符。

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
- markdown 状态行在 fence 外，fence 与状态行之间空行。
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

````markdown
**bash**(`命令`)

---

```text
stdout 前 N 行
...
[stderr]
stderr 前 M 行
...
```

[exit code: 1]
````

- `maxResultLines=0`：plain 调用头 + 状态行；markdown 调用头 + `---` + 状态行（只要结果段有内容）。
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
- markdown：call 与 result 之间 `---`；read 内容用 `text` fence；write/edit 的宿主句在 fence 外，diff 用 `diff` fence。
- 不做专门行号/文件卡片；不显示 diff 的文件名。

## 5. 通用工具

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

````markdown
**foo**(`{"x":1}`)

---

**dsh错误：工具失败**

```text
ToolError: EACCES — denied
```
````

- 错误标记固定为 `[dsh错误：工具失败]` / `**dsh错误：工具失败**`；不再使用 `[工具失败]`。
- 错误文本优先用 `name: code — reason` 拼装（name/code 都有才拼，reason 非空才追加）；字段缺失时用结果文本；都为空时用 `（未知错误）`。
- 错误标记不占 `maxResultLines`；错误正文占行数预算，并受 `toolResultsLineWidth`。
- `maxResultLines=0` 时只显示调用头 + 错误标记（正文不显示）。
- markdown 错误正文统一 `text` fence；write/edit 的 diff 仍用 `diff` fence。
- bash 非零 exit code 不触发错误标记；只有 `isError`/`error` 触发。
- 结果被 `/show-tools-result` 过滤时不显示错误标记，只显示调用头；C 的结果过滤同理。

## 7. 独立工具结果（C）

```text
[工具结果] 工具名
<结果文本>
```

markdown：

```markdown
**[工具结果]** 工具名

<结果文本 / fence>
```

- 不重复参数/调用头；工具名取调用记录，缺失时用 `工具`。
- 头与 body 之间 plain 单换行、markdown 空行；**不插 `---`**。
- body 复用工具结果规则：通用 `(no output)`/文本；bash 走第 3 节；read/write/edit 走第 4 节；错误加标记。
- C 没有 args：read 路径只能来自 `meta.path`/信封；write 新建无法从参数合成 diff，只显示宿主句。
- `/show-tools` 或 `/show-tools-result` 任一不匹配时 C 直接为空。
- 空结果：通用 `(no output)`；C 的 bash/read 同第 3/4 节；write/edit 空结果 `(no output)`。
- `maxResultLines=0`：通用/read 只显示头部；bash 显示头部+状态；write/edit 显示头部+宿主句；错误显示头部+标记。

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

````markdown
_思考 · 3s_
> 思考内容

---

正文内容

---

**bash**(`echo hi`)

---

```text
hi
```
````

- 思考头：plain `[思考] · Ns` / `[思考]`；markdown `_思考 · Ns_` / `_思考_`。秒数按 `floor(ms/1000)`，原始时长 >= 1s 才显示；E 通常没有时长。
- 思考内容：plain 下一行原文；markdown 每行 `> `，空行 `>`。
- A 的思考/正文/工具段之间用分隔（plain `separator`，markdown `---`）。
- A 渲染后 trim 为空则整块丢弃；E **永远不为空**，没有思考/正文时只输出 `[WARNING：回合中断]`。
- E 末尾固定追加 `[WARNING：回合中断]`（plain 单换行，markdown 空行）；不显示 `[尝试]`。
  - 已知语义偏差：`assistant/attempt` 也包括同一步内失败后重试；固定显示“回合中断”在重试成功时会误导。按当前决策先接受。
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

压缩开始：

```text
[压缩] 已开始压缩。
```

压缩摘要：

```text
[压缩摘要]
<摘要全文>
```

- markdown：`**[压缩]** 已开始压缩。` / `**[压缩摘要]**\n\n<摘要全文>`。
- 压缩块的生成/可见性/FIFO/footer/零间隔见 [完整块与输出顺序](output-flow.md)；本文只定义文本。
- 摘要全文由宿主提供，不截断、不做二次摘要、不应用 `textResultsLineWidth`；`/compact` 回执不受 `/show-compact` 影响。
- `K_summary` 从 `compaction/summary` 渲染；随后的 `compact-checkpoint` user/message 不重复显示（见 output-flow）。

## 11. `/show-*` 的渲染效果

命令语法、默认值、成功/错误回复见 [命令与配置](commands-and-config.md) §3；这里只定义渲染影响：

- `/show-tools` 按工具名（JS 正则、区分大小写）决定调用是否可见，并控制 bash 命令行显示行数。
- `/show-tools-result` 只在对应调用可见时生效，按工具名决定结果是否可见和显示行数。
- `/show-thinking` 控制思考块是否渲染及行数。
- `/show-compact` 控制 K_summary 是否渲染；K_start 总是渲染。
- `/show-subagent-result` 控制 `[子 agent]` 结论是否渲染；主 agent→子 agent 的 tool/call 不受影响。off 时不显示结论；非用户唤醒仍由 `[状态变更] 模型自动唤醒` 表示，标记不显示结论，也不受本开关影响。
- 行数 `-1` 不限制，`0` 只显示头部；输出为空时按各节规则。
- 只影响之后渲染的内容，不重写已发出的气泡；不持久化。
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
- C 块没有调用参数，read 路径只能来自结果 meta/信封；write 新建无法合成 diff。
- 偶数/奇数预算的 `ceil` 语义见 §3.4；奇数 B 可能显示 `2 * ceil(B/2)` 行。
- markdown 下审批/问卷提示仍是单换行，与命令输出的段落化不一致。

## 14. 不变量

1. bash 现在解析末尾状态行，并按文本约定拆分 stdout/stderr；非零 exit 不算工具错误。
2. 工具参数/结果的行数/截断可配置；`...` 不占预算。
3. 问卷不重复普通工具卡，且不受 `/show-*` 影响；子 agent 内部 transcript 不搬进主窗口。
4. 过滤只影响之后渲染的内容，不重写已发出的气泡。
5. 工具可见性先 call 后 result；call 不可见时 result 不渲染（语义见 output-flow）。
6. 问卷等待时只接受选项序号、`/reply <自定义回答>` 和 `/esc`；其它输入回指导气泡。
7. footer 生成逻辑和文本不变；只有 footer 前的拼接在 markdown 下变为空行。
