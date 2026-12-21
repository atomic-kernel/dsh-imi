# 工具与渲染

> 本文只写对所有工具生效的渲染规则：术语、总则（三部分、判断规则、结果文本、格式、预算分配）、分隔与拼接、
> 通用工具兜底、错误、结果气泡、`/show-*` 的渲染效果；块的生成/可见性/顺序/FIFO/footer 见
> [完整块与输出顺序](output-flow.md)，命令语法/默认值/回复见 [命令与配置](commands-and-config.md)。
> 默认 plain；`markdown: true` 时启用 markdown 文本。两种模式共享块数据、过滤、行数预算和状态行规则，
> 只有文本形状与段/块拼接不同。
> 各专用工具的调用头、内容、结果文本和特有情形见 `tools/` 下一工具一文件（索引见 §3），本文不重复。

## 术语

- **调用块（B）**：一次工具调用在输出里对应的块，从调用出现到定稿发送为止。**助手正文块（A）**：模型回复的正文对应的块，可以吸收同一时间段内的工具调用。
- **可吸收期**：调用块从出现到定稿发送之前的整段时间——先在工具窗口（`toolSettleDelayMs`，默认 500ms）里等待，进入 FIFO 后到 flush 前（或所属 step/turn 终结前，先到者为准）这段时间里仍可并入结果。
- **并入结果**：结果在调用块的可吸收期内到达，调用头与结果合并成一条气泡；没并入就先发出调用气泡，结果到达后另起一条气泡（结果气泡，§7）。
- **宿主正文**：工具结果里给模型看的文字，即结果 `content` 里的文本；`content` 有多段文本时按换行连接。
- **信封**：write 结果的宿主正文形如 `<path>…</path>`、`<type>file</type>`、`<content>…</content>` 三段，`Created file` / `Updated file` 在 `<content>` 里。三段齐全并按顺序出现才算信封（`<type>` 的值不限），否则整段宿主正文作为确认句；`<content>` 里的全部文字作为确认句。
- **确认句**：结果成功时宿主返回的句子（如 `Created file`、`started subagent <name>`）。**状态句**：结果成功时说明执行情况的句子（如 apply_patch 中途停止的说明、`[错误] goal 不存在。`），不占行数额度。
- **失败**：宿主结果带 `error` 对象（含 `name`、`code`、`reason`），或结果的 `isError` 为 `true`。`{"goal":null}` 和 apply_patch 中途停止都不是失败。
- **内容型输入工具**：write、edit、apply_patch、todo_write、subagent、send_message、create_goal、update_goal 八个；其实质文本（写入的内容、修改、任务、消息、目标等）就是渲染中的「内容」，按结果规则显示。
- **通用渲染**：现有的兜底方式（§4）——调用显示为 `[工具名] (参数 JSON 压成一行)`，结果原样显示，markdown 下放在 ` ```text ` 代码块。**退回通用渲染**指调用和结果都改按这种方式显示；**回退通用参数形式**只指调用头换成这种参数形式。
- **非预期工具调用**与**非预期未结束工具调用**是两件事：前者是所属 step 或 turn 结束后才到达的调用（§7.1）；后者是一直没等到结果、所属 step 就结束了的调用（§7.2）。
- FIFO、flush、step、turn 沿用 [完整块与输出顺序](output-flow.md) 的含义；「定稿发送」指块被渲染并交给发送链。「文件名」指工具返回或参数里的路径原样；「agent 名」指 subagent 的 `name` 和 send_message 的 `agent`；「空行」指不含任何非空白字符的行。

## 1. 总则

### 1.1 三部分与控制开关

工具调用的渲染分三部分，各有各的控制开关。下表按内容型输入工具写出；其它工具的调用和成功结果维持现有渲染（§3 各自文档、§4），同样按这三部分理解，只是「内容」就是成功结果的正文。

| 部分 | 内容 | 控制开关 | 显示时机 |
|---|---|---|---|
| 调用头 | 工具名 + 短字段（文件名、agent 名、数量、动作等） | `/show-tools`：是否显示 | 不等结果，随块定稿发送 |
| 内容 | 实质文本：写入的内容、修改的 diff、任务、消息、目标等 | `/show-tools-result`：是否显示、显示几行（默认 3 行，超出加 `...`）；每行宽度 `toolResultsLineWidth`（默认 500） | 见 1.2 判断规则 |
| 结果文本 | 宿主返回的确认句、状态句或错误 | 不占行数额度（错误文本除外） | 结果到达后 |

### 1.2 判断规则

判断时机是块定稿发送那一刻，看有没有并入结果：

- **并入了结果，且成功**：调用头 + 内容 + 确认句，一条气泡。确认句按 1.3 的规则取舍。
- **并入了结果，但失败**：只显示调用头、`[工具执行失败]` 和错误文本，不显示内容。
- **没并入结果**（例如还在等审批，或结果较慢）：先发出的气泡显示调用头（带 callId 标注，如 `[edit(callId: c1)] src/a.ts`）和内容，内容取自调用参数。结果到达后另起一条气泡（结果气泡，§7），以 `[工具结果] <工具名>(callId: …)` 开头，只放确认句、状态句或错误，不重复内容。create_goal / update_goal 的内容只来自结果，没并入结果时第一条气泡只有调用头。其它工具的调用气泡见各自文档。
- 调用不可见时，内容和结果都不显示。
- 结果始终没来（所属 step 结束时调用仍未结束）：按现有规则处理（§7.2）。调用块如果还没发出，只发一行 `[WARNING：非预期未结束工具调用] <工具名>(callId: …)`，不显示内容；带内容的调用气泡如果此前已经发出（工具窗口到期后先发出的情况），这行警告另起一条；调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。这行警告不受 `/show-*` 影响，markdown 下也按 plain 原样显示。

### 1.3 结果文本的处理

确认句（结果成功时宿主返回的句子）：

- 并入调用且成功时，确认句放在内容后面，按下面的规则取舍：
  - 确认句只由调用头里已有的信息拼成（固定模板）时省略：subagent 的 `started subagent <name>`（调用头里有名字时）、send_message 的 `message delivered to agent <agent>`、apply_patch 正常成功时的 `Success. Updated the following files:`（文件行已经说明了改了哪些文件）。比对时宿主文本去掉首尾空白后与模板逐字相等才省略，否则保留；宿主文本是多行时只比对首行：首行匹配模板时只省略首行，其余行作为状态句保留（apply_patch 的文件行见 [apply_patch](tools/apply_patch.md)）。
  - 确认句带有调用头之外的信息时保留：write 的 `Created file` / `Updated file`，edit 的两种成功句，apply_patch 的其它状态句（中途停止的说明等）。
  - todo_write 的确认句进入调用头（见 [todo_write](tools/todo_write.md)）。
  - 取舍按上面逐项列出的清单；清单没有列到的确认句默认保留。
- 没并入结果时，结果气泡里一律保留确认句和状态句。唯一的例外是 apply_patch 正常成功时的 `Success. Updated the following files:`，结果气泡里改为只放文件行（见 [apply_patch](tools/apply_patch.md)）。

失败时的显示（示例见 §6）：

- 标记固定为 `[工具执行失败]`（markdown 下是 `**工具执行失败**`）。所有工具的失败结果都用这个标记，不限于内容型输入工具。
- 标记后面是错误文本：宿主同时给了 `error.name` 和 `error.code` 时，第一行是 `name: code`（有 `reason` 就追加 ` — reason`；两者缺一就不出这一行）；后面接宿主正文的每一行。两部分都没有时显示 `（未知错误）`，它算一行错误文本，占额度并受正则控制，markdown 下独占一个 ` ```text ` 代码块。`name: code — reason` 这一行属于错误文本，占额度。
- 错误文本占行数额度（默认 3 行，超出加 `...`），每行宽度按 `toolResultsLineWidth` 截断；标记本身不占额度。`/show-tools-result` 的正则控制内容、错误文本和 `[工具执行失败]` 标记：正则不匹配该工具时，三者都不显示，只剩调用头；确认句和状态句不受正则控制，调用可见时就显示。行数为 0 时不显示内容，失败时只剩标记。正则不匹配或行数为 0 时，如果结果气泡只剩 `[工具结果] <工具名>(callId: …)` 一行，这一行仍然发出。
- 失败时不显示内容，并入调用和结果气泡两种情况形式相同。各工具文档的失败示例按并入调用的形式给出；结果气泡的形式是把示例第一行的调用头换成 `[工具结果] <工具名>(callId: …)`。没并入结果时第一条气泡已经发出，之后结果失败也不撤回，失败的只有结果气泡。
- 其它工具失败时的错误文本、行数和宽度仍按现有规则（§6）。

### 1.4 格式

- markdown 下：调用头为粗体工具名加括号内的短字段，短字段中的标识符用行内代码；diff 内容放在 ` ```diff ` 代码块，其它内容放在 ` ```text ` 代码块；错误文本放在 ` ```text ` 代码块。plain 下各部分用换行连接。
- 调用头括号里的短字段只有标识符（文件名、agent 名、action）用行内代码，数量、确认句、`N 个文件`、描述用普通文本，原样输出，不做 markdown 转义。
- callId 标注：第一条气泡的 callId 标注写在工具名后的括号里，随工具名一起加粗；结果气泡里只有 `[工具结果]` 加粗，后面的工具名和 callId 不加粗（什么时候标注见 1.5）。
- 所有工具的短字段去掉首尾空白后为空时都不显示，没有任何短字段时只有工具名（send_message 的 `agent` 为空时也只是这样，不退回通用渲染）。
- 确认句和状态句：单行的在 markdown 下用反引号行内代码；多行的状态说明（如 apply_patch 中途停止时的说明行）整段（含第一行）放进一个 ` ```text ` 代码块。plain 下原样显示。
- 行内代码和 ` ```text ` 块里的文字不做 markdown 解释。
- 每条完整块气泡末尾带 footer（`ctx · 状态 · tps · ttft`）；各工具文档的示例省略 footer，§2 为展示聚合效果保留。

### 1.5 其它通用规则

- 所有工具调用和结果默认都要渲染，但问卷工具例外：按第 12 节专用格式，不显示普通工具卡，也不受 `/show-tools`/`/show-tools-result` 影响。
- 块的渲染文本在 flush 时生成（[完整块与输出顺序](output-flow.md) §1）；`/show-*` 修改对待发送（已入 FIFO、尚未 flush）块的生效时机由实现定义。
- 做专门格式的是 §3 列出的 16 个工具（各自规则见 `tools/`）；问卷走专用格式（第 12 节）；其它工具用通用渲染（§4）。
- 工具调用先显示调用头；结果到达后显示结果。问卷的 call/result 不产生 A 段/B/C。
- 文件名优先级：`result.meta.path` > 完整 `<path>` 信封 > 参数 `file_path`；都没有时回退通用参数形式。通用渲染的参数压空白后截断 `argsLineWidth`（默认 150）；调用头里的短字段也按它逐个截断（见 1.6）。
- 工具结果/错误文本逐行截断 `toolResultsLineWidth`（默认 500）；A 吸收的工具段、B、C 共用。
- A/E 的正文逐行截断 `textResultsLineWidth`（默认 10000）；思考段逐行截断 `/show-thinking` 的宽度（默认 80）；N 不截断，K 摘要只按 `/show-compact-summary` 的行数截断。
- 截断标记统一 ASCII `...`：单行超宽保留前 N 字符并追加 `...`；行数超限追加单独一行 `...`。`...` 不占宽度/行数预算。
- 截断顺序：先按行数选行，再逐行宽度截断；行尾 `...` 表示单行超宽，单独一行 `...` 表示行数超限，两者可同时出现。
- 分隔：plain 用 `separator` 配置行；markdown 固定 `---`（前后空行）。plain 的 call 与 result 之间只用单换行；markdown 的 call 与 result 之间只用空行（不插 `---`，只要结果段有内容）。C 块头与 body 之间同样不插 `---`。
- 正文与 footer 之间：plain 单换行；markdown 空行（footer 独立段落）。footer 文本/生成时机不变。
- 输出纯文本，不做 ANSI 颜色；参数/正文不转义（模型输出本身就是 markdown）。由 dsh-imi 生成的 markdown fence 至少 4 个反引号；内容含更长反引号串时自动加长。
- 命令回复：dsh-imi 自己生成的 `/help`、`/status`、`/sessions`、`/models`、`/skills`、`/preset` 等多行文本在 markdown 下按空行分段；`/goal`、`/compact` 等宿主透传的 `result.text` 原样显示，不做段落化。例外：`/trees` 的树文本在 markdown 下整体放进一个 `text` 代码块，保留换行和缩进。
- 不显示工具时长。
- **callId 标注**：调用旁边没有它的结果时，调用头的工具名写成 `<工具名>(callId: <callId>)`，例如 plain `[bash(callId: c1)] (echo hi)`、markdown `**bash(callId: c1)**(`echo hi`)`；没有和调用在一起的结果（C、非预期工具结果）在结果头的工具名后同样标注，读者据此把分开的调用和结果对上。call 与 result 在同一个块里时不标。适用于：B 随 flush 定稿时仍没有结果、A 的工具段在 flush 定稿时没有结果、`step/end` 时仍未结束的 B（§7.2）、非预期工具调用（§7.1）。结果被 `/show-tools-result` 过滤时不标（结果没有发出，标了也对不上）。

### 1.6 预算分配（`/show-*`）

| 开关 | 对内容型输入工具的作用 |
|---|---|
| `/show-tools <正则> <行数>` | 正则按工具名决定调用头是否显示；调用头不显示时内容和结果都不显示。行数对这些工具不生效（只管 bash 等命令类工具的命令行）。 |
| `/show-tools-result <正则> <行数>` | 正则按工具名决定内容是否显示；行数是内容的总预算（其它工具的结果正文也按它限制）：默认 3 行，`-1` 不限制，`0` 只显示调用头和确认句、状态句（失败时只剩标记）。 |
| `toolResultsLineWidth`（配置，默认 500） | 内容和错误文本每行的最大字符数。 |
| `argsLineWidth`（配置，默认 150） | 调用头里短字段（文件名、agent 名、描述）的最大字符数。 |

- 只有「内容」和错误文本占行数额度：diff 行、`+`/`-` 行、todo 清单行、`prompt`/`message` 的行，以及 apply_patch 的文件行。空行也占额度（write / edit 来自新旧对比的 diff 行例外，见 [write](tools/write.md)、[edit](tools/edit.md)）；`...` 标记不占额度。
- 不占额度的部分：调用头、保留的确认句和状态句、`[工具执行失败]` 标记，以及 apply_patch 结果气泡里的文件行。
- 内容有多段时（apply_patch 的多个文件、edit 的 `-` 行和 `+` 行），所有行按显示顺序依次占用额度，先到先得；超出在末尾加一行 `...`。额度内最后一行同时超过宽度时，行尾的 `...` 和末尾单独一行的 `...` 都输出。截断时 `...` 落在哪里（代码块内部、恰好截在文件行或整个文件之后）以及按不同行数显示的示例见 [apply_patch](tools/apply_patch.md)。
- 没并入结果时先发出的气泡，它的内容同样按这套预算裁剪；之后的结果气泡里确认句不占额度，错误文本占额度。
- 行数的计算：先去掉文本末尾的全部换行，再按换行分行；来自参数的行（write 的 `content`、edit 的 `old_string` / `new_string`、`prompt`、`message`）保留空行，空行占额度。错误文本、goal 的 `objective`、apply_patch 的上下文行里的空行同样保留并占额度，只有 `meta.diffs` 跳过空行。去掉末尾换行对每个文本字段分别进行（如 `old_string` 为 `a\n\n` 时只显示 `-a`）。
- 宽度的计算：按显示后的整行计算，`-`、`+`、待办符号、状态字母等前缀都计入；超过 `toolResultsLineWidth` 时保留前 N 个字符（N 为该宽度）并在末尾加 `...`，`...` 不计入 N。`argsLineWidth` 对调用头里的每个短字段（文件名、agent 名、描述、apply_patch 的每个路径、update_goal 的 action）分别生效；todo_write 调用头里的确认句和 apply_patch 的 `N 个文件` 不截断。`argsLineWidth` 超出时同样保留前 N 个字符再加 `...`。确认句、状态句和 apply_patch 结果气泡里的文件行不做宽度截断。
- 其它工具：`/show-tools` 的行数只对 bash 等命令类工具的命令行生效（见 [bash](tools/bash.md)、[pwsh](tools/pwsh.md)）；`/show-tools-result` 的行数是结果正文的预算，`-1` 不限制，`0` 只显示头部（以及不占预算的状态行/错误标记/宿主文本/glob-grep total 标记）；各工具的细则见各自文档的「预算分配」。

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

## 3. 专用工具索引


以下 17 个工具做专门格式，各自的调用头、内容、结果文本、各情形的渲染、退回通用渲染的情形、预算分配与已知限制见 `tools/` 下一工具一文件；本文只写对所有工具生效的通用规则（§1、§2、§6、§7）。

| 工具 | 一句话说明 |
|---|---|
| [bash](tools/bash.md) | 调用头是命令行（`/show-tools` 的行数只对它这类命令类工具生效）；结果拆成 stdout/stderr，末尾的状态行不占行数额度 |
| [pwsh](tools/pwsh.md) | 与 bash 同形的命令类工具：调用头是命令行，结果拆成 stdout/stderr，末尾的状态行不占行数额度；只差工具名与多行命令的 fence 语言 |
| [read](tools/read.md) | 调用头带文件名；内容是读取到的文件内容 |
| [write](tools/write.md) | 内容型输入工具：内容是修改前后的对比行，新建文件时是写入内容的 `+` 行；确认句 `Created file` / `Updated file` 留在内容后面 |
| [edit](tools/edit.md) | 内容型输入工具：内容是 `-`/`+` 对比行；成功句留在内容后面 |
| [glob](tools/glob.md) | 调用头是「查找模式 in 目录」；内容每行一个路径，被截断时末尾带总数标记 |
| [grep](tools/grep.md) | 调用头是「查找模式 in 目录 (文件过滤)」；内容按文件分组，每行「行号: 内容」 |
| [present](tools/present.md) | 调用头是本次呈递的文件数；内容每个文件一行「路径 — 说明」；可读的文件另作为文件部件发送（见 [媒体](media.md)） |
| [job_output](tools/job_output.md) | 调用头是任务 id（等待时加 `(wait)`）；内容是任务的增量输出，末尾的 `[status: ...]` 是状态行 |
| [job_kill](tools/job_kill.md) | 调用头是任务 id；内容是宿主返回的文本 |
| [job_list](tools/job_list.md) | 调用头只有工具名；内容每行一个后台任务 |
| [todo_write](tools/todo_write.md) | 内容型输入工具：内容是待办清单，每条一行带状态符号；并入成功时宿主确认句进入调用头 |
| [apply_patch](tools/apply_patch.md) | 内容型输入工具：调用头列出补丁涉及的文件（最多 3 个）；内容按补丁顺序每个文件一行文件行加修改行 |
| [subagent](tools/subagent.md) | 内容型输入工具：调用头是「名字 · 描述」；内容是交给子 agent 的提示词 |
| [send_message](tools/send_message.md) | 内容型输入工具：调用头是目标 agent 名；内容是要发送的消息 |
| [create_goal](tools/create_goal.md) | 内容型输入工具：内容是目标描述，只来自结果，结果到达后才显示 |
| [update_goal](tools/update_goal.md) | 内容型输入工具：调用头带动作（如 `pause`）；内容是「阶段 · 目标描述」一行 |

- 8 个内容型输入工具（write、edit、apply_patch、todo_write、subagent、send_message、create_goal、update_goal）的内容是模型给出的输入或目标结果，按 §1 的结果规则显示；其它 9 个工具的调用和成功结果维持现有渲染（§15）。
- 问卷（`ask_user_question`）不走工具卡，见第 12 节；清单之外的其它工具用通用渲染（§4）。

## 4. 通用工具

不在 §3 清单里的工具用通用渲染：

```text
[工具名] (参数 JSON 压成一行)
<工具输出>
```

- 调用头是 `[工具名] (参数 JSON 压成一行)`，markdown 下为 `**工具名**(`参数 JSON`)`。参数压空白、截断 `argsLineWidth`；无参数/显式空串统一 `()`：`[foo] ()` / `**foo**()`；空对象 `{}` 不是无参数：`[foo] ({})` / `**foo**(`{}`)`。
- 结果原样显示：取工具结果文本，受 `/show-tools-result` 的正则、行数和宽度（`toolResultsLineWidth`）限制，markdown 下放在 ` ```text ` 代码块。空输出只显示头部（A/B），结果气泡（C）的空输出按第 7 节显示 `(no output)`。
- 失败按第 6 节：调用头不变，结果段前加错误标记。
- 不显示时长；超时/取消按错误文本显示。
- **退回通用渲染**（各工具文档列出的情形）：调用和结果都改按本节显示。退回通用渲染的调用如果结果没并入，第一条气泡是 `[<工具名>(callId: …)] (参数 JSON)`，结果气泡是 `[工具结果] <工具名>(callId: …)` 加原样正文；通用渲染沿用现有规则，失败结果仍按第 6 节显示 `[工具执行失败]` 和错误文本。
- **回退通用参数形式**（各工具文档列出的情形）：只把调用头换成 `[工具名] (参数 JSON 压成一行)` 这种参数形式。


## 5. 聚合与并入助手正文

- 开启聚合（`/output-interval` 的间隔 > 0）时，同一次发送里的块用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。每个块仍按 1.2 的规则各自判断有没有并入结果。plain：

```text
我来修改配置。
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[edit(callId: c1)] config.yml
-timeout: 30
+timeout: 60
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[任务]
background job-1 (bash: npm test) finished [status: exited].
ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s
```

markdown：

`````markdown
我来修改配置。

---

**edit(callId: c1)**(`config.yml`)

````diff
-timeout: 30
+timeout: 60
````

---

**[任务]**

````text
background job-1 (bash: npm test) finished [status: exited].
````

ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s
`````

之后结果到达，`[工具结果] edit(callId: c1)` 和确认句作为一个普通块参与当时的发送（按现有聚合规则），上例里是下一次发送。
- 调用出现在助手正文块（A）的可吸收期内时，作为一段并入正文块；判断时机是正文块定稿发送那一刻，规则相同。助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。plain：

```text
[思考（共1行）] · 2s
先改配置。
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[edit] config.yml
-timeout: 30
+timeout: 60
The file config.yml has been updated successfully.
```

- 之后到达的 `[工具结果] …` 块不并入正文块，只参与聚合。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。

## 6. 错误

工具调用本身失败（宿主结果带 `error` 对象，或结果的 `isError` 为 `true`）时，调用头不变，结果换成错误标记和错误文本。错误标记固定为 `[工具执行失败]`（markdown `**工具执行失败**`），对所有工具生效，不限于内容型输入工具。

内容型输入工具（write、edit、apply_patch、todo_write、subagent、send_message、create_goal、update_goal）并入结果时失败，不显示内容：

plain：

```text
[write] config.yml
[工具执行失败]
FsError: EACCES
Error: EACCES: permission denied, open 'config.yml'
```

markdown：

`````markdown
**write**(`config.yml`)

**工具执行失败**

````text
FsError: EACCES
Error: EACCES: permission denied, open 'config.yml'
````
`````

其它工具（bash、read、glob、grep、present、job_output、job_kill、job_list 与通用工具）沿用现有形式：

plain：

```text
[foo] ({"x":1})
[工具执行失败]
ToolError: EACCES — denied
```

markdown：

`````markdown
**foo**(`{"x":1}`)

**工具执行失败**

````text
ToolError: EACCES — denied
````
`````

- 错误文本的组成：
  - 内容型输入工具：宿主同时给了 `error.name` 和 `error.code` 时，第一行是 `name: code`（有 `reason` 就追加 ` — reason`；两者缺一就不出这一行），后面接宿主正文的每一行；两部分都没有时显示 `（未知错误）`（§1.3）。
  - 其它工具：优先用 `name: code — reason` 拼装（name/code 都有才拼，reason 非空才追加）；字段缺失时用结果文本；都为空时用 `（未知错误）`。
- 错误标记不占行数额度；错误文本占行数额度，并受 `toolResultsLineWidth`；`（未知错误）` 算一行错误文本。
- `/show-tools-result` 行数为 0 时只显示调用头 + 错误标记（错误文本不显示）。
- markdown 错误文本统一放在 ` ```text ` 代码块。
- bash 非零 exit code 不触发错误标记；只有 `isError`/`error` 触发。
- 结果被 `/show-tools-result` 正则过滤时不显示错误标记，只显示调用头；结果气泡（C）的结果过滤同理。内容型输入工具的确认句和状态句不受正则控制（§1.3）。
- 失败时不显示内容（内容型输入工具的内容、write/edit 的 diff 都不显示）；bash 的失败结果不拆分 stdout/stderr、不剥离状态行，按本节显示完整错误文本。
- 并入调用和结果气泡两种情况形式相同：结果气泡把调用头换成 `[工具结果] <工具名>(callId: …)`；没并入结果时第一条气泡已经发出，之后结果失败也不撤回，失败的只有结果气泡。

## 7. 结果气泡（没并入结果时的第二条气泡，即 C）

调用先发出、结果之后才到达时，结果另起一条气泡：

```text
[工具结果] 工具名(callId: <callId>)
<结果文本>
```

markdown：

```markdown
**[工具结果]** 工具名(callId: <callId>)

<结果文本 / fence>
```

- 不重复调用头、参数和内容；工具名取调用记录并标注 callId（见 §1.5），缺失时用 `工具`。
- 头与 body 之间 plain 单换行、markdown 空行；**不插 `---`**。markdown 下只有 `[工具结果]` 加粗，后面的工具名和 callId 不加粗。
- 内容型输入工具的结果气泡只放确认句、状态句或错误，不重复内容；确认句和状态句一律保留，唯一的例外是 apply_patch 正常成功时的 `Success. Updated the following files:`，结果气泡里改为只放文件行（见 [apply_patch](tools/apply_patch.md)）。apply_patch 的结果气泡放文件行与状态句；create_goal / update_goal 的内容只来自结果，出现在这里（同样受 `/show-tools-result` 的正则和行数控制，见 [create_goal](tools/create_goal.md)、[update_goal](tools/update_goal.md)）。
- 其它工具的结果气泡沿用现有规则，body 复用各自的结果规则：通用为 `(no output)`/文本，bash、read、glob、grep、present、job_output、job_kill、job_list 见 `tools/` 下各自文档；错误加标记（§6）。
- 结果气泡没有调用参数：read 的文件名只能来自 `meta.path`/信封；present 只显示结果里的路径，不显示调用参数中的 description；job_output 仍保留末尾 `[status: ...]` 状态行，job_kill/job_list 的结果气泡只有正文。内容取自调用参数的内容型输入工具（write、edit、apply_patch、todo_write、subagent、send_message）的内容只在先发出的调用气泡里显示，结果气泡不根据结果合成内容。
- 可见性：调用不可见时结果不显示；其它工具在 `/show-tools` 或 `/show-tools-result` 任一不匹配时结果气泡为空（例外：present 可读的 `Presented` 文件仍作为文件部件发送，不受两个开关控制，见 [媒体](media.md) §2.2）；内容型输入工具在 `/show-tools-result` 正则不匹配或行数为 0 时，内容、错误文本和标记不显示，如果结果气泡只剩 `[工具结果] <工具名>(callId: …)` 一行，这一行仍然发出。
- 空结果：通用 `(no output)`；bash/read 同各自文档；write/edit 空结果 `(no output)`。
- `/show-tools-result` 行数为 0：通用/read/glob/grep/present/job_kill/job_list 只显示头部；job_output 显示头部+状态行；bash 显示头部+状态；write/edit 显示头部+确认句；错误显示头部+标记。

### 7.1 非预期工具事件

所属 step 或 turn 已结束后才到达的调用（非预期工具调用）、没有对应调用的结果（非预期工具结果，见 [完整块与输出顺序](output-flow.md) §2.3），每条实时输出一个提示：不进入 FIFO、不带 footer。

非预期工具调用没有结果可以并入，复用同一渲染：第一行是 `[WARNING：非预期工具调用] <工具名>(callId: …) <短字段>`，下一行起是内容，内容型输入工具形式相同：

```text
[WARNING：非预期工具调用] edit(callId: c1) src/a.ts
-const x = 1;
+const x = 2;
```

其它工具仍是提示标签后接普通调用头去掉开头 `[工具名]` 之后的剩余部分；非预期工具结果的形式不变：

```text
[WARNING：非预期工具调用] bash(callId: c1) (echo hi)
[WARNING：非预期工具结果] bash(callId: c1)
<结果文本>
```

- 这些提示不受 `/show-*` 正则的影响：`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示。
- 非预期工具调用的行数仍取 `/show-tools-result` 的行数，行数为 0 时不显示内容；两个宽度配置（`toolResultsLineWidth`、`argsLineWidth`）同样生效。
- markdown 下完全按 plain 原样输出（标签不加粗、不加行内代码，内容不放进代码块），和现有的非预期提示一致。
- create_goal / update_goal 没有结果就没有内容，只有 WARNING 一行。
- 触发退回通用渲染的调用，仍是同一行：`[WARNING：非预期工具调用] <工具名>(callId: …) (参数 JSON)`，参数部分按通用渲染处理。其它工具的参数行数、宽度限制同普通调用头。
- 非预期工具结果：工具名取调用记录并标注 callId，查不到调用记录时只显示 `callId <id>`；正文复用结果气泡（C）的结果规则与第 6 节的错误规则，没有正文时只有头。任何非预期调用的结果随后到达时都按这种提示处理，不产生 `[工具结果]` 气泡。

### 7.2 未结束工具调用

结果始终没来（所属 step 结束时调用仍未结束，即非预期未结束工具调用；见 [完整块与输出顺序](output-flow.md) §2.2）时，按现有规则处理：警告内容随其后的 flush 发送（带 footer），不受 `/show-*` 影响，markdown 下也按 plain 原样显示。

- 调用块如果还没发出：只发一行 `[WARNING：非预期未结束工具调用] <工具名>(callId: …)`，不显示内容。
- 带内容的调用气泡如果此前已经发出（工具窗口到期后先发出的情况）：这行警告另起一条。
- 调用段已并入助手正文块但正文块还没发出时：用这行警告替换正文块里的工具段，随正文块一起发送。

```text
[WARNING：非预期未结束工具调用] bash(callId: c1)
```

## 8. 尝试（E）与助手（A）

A（`assistant/message`）和 E（`assistant/attempt`）共用 assistant 渲染：

- 只取 reasoning/text；顺序：思考在前，正文在后。
- 思考/正文完全不转义；模型输出本身就是 markdown。
- 思考显示由 `/show-thinking` 控制；思考行数 `-1` 不限制、`0` 只显示头部；正文无行数限制。思考因行数限制被省略时，不在末尾追加 `...`，省略情况写在思考头里（见下）。
- 思考每行按 `/show-thinking` 的宽度截断（默认 80 字符，超出追加 `...`，`...` 不计入宽度）；正文按 `textResultsLineWidth` 截断。markdown 下思考先截断再加 `> ` 前缀，前缀不计入宽度。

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

- 思考头带思考的总行数。总行数与显示行数同一口径：思考文本按换行拆分，去掉首尾空白行，中间的空行计入。没有省略时是 `思考（共<总行数>行）`；因 `/show-thinking` 行数限制省略了内容时是 `思考（共<总行数>行，仅显示前<显示行数>行）`（行数为 `0` 时显示行数是 0）。plain 写作 `[思考（…）]` / `[思考（…）] · Ns`，markdown 写作 `_思考（…）_` / `_思考（…） · Ns_`。秒数按 `floor(ms/1000)`，原始时长 >= 1s 才显示；E 通常没有时长。
- 思考文本去掉首尾空白后为空时，不显示思考段（现状不变）。
- 思考内容：plain 下一行原文；markdown 每行 `> `，空行 `>`。行数超限时只显示前 N 行，末尾不追加 `...`（每行超出宽度的 `...` 保留）。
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

- plain：`[标签]\n<消息文本>`；markdown：`**[标签]**` + 空行 + ` ```text ` 包裹的消息文本。N 是宿主与工具产生的通知原文（不是模型写的 markdown），`[子 agent]` 的结论在 markdown 下也按原文显示。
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

| 设置 | 渲染效果 |
|---|---|
| `/show-tools <正则> <行数>` | 正则按工具名（JS 正则、区分大小写）决定调用是否可见；调用不可见时内容和结果都不显示。行数只对 bash 等命令类工具的命令行生效。 |
| `/show-tools-result <正则> <行数>` | 只在对应调用可见时生效。正则按工具名决定结果是否可见；行数是内容与结果正文的总预算，默认 3 行。也控制内容型输入工具（write、edit、apply_patch、todo_write、subagent、send_message、create_goal、update_goal）输入内容的过滤与行数预算；不占额度的部分见 §1.6。 |
| `toolResultsLineWidth`（配置，默认 500） | 工具结果/错误文本及按结果规则渲染的输入内容，单行最大字符数；超出保留前 N 个字符并追加 `...`。 |
| `argsLineWidth`（配置，默认 150） | 调用参数与调用头里短字段（bash 命令行、文件名、agent 名、描述、动作等）的单行最大字符数；短字段逐个生效。 |
| `/show-thinking` | 控制思考块是否渲染、行数及每行宽度（默认 80 字符）。 |
| `/show-compact-summary` | 控制 K_end 保留的摘要行数（默认 3）。 |
| `/show-subagent-result` | 控制 `[子 agent]` 结论是否渲染；主 agent→子 agent 的 tool/call 不受影响。off 时不显示结论；非用户唤醒仍由 `[状态变更] 模型自动唤醒` 表示，标记不显示结论，也不受本开关影响。 |

- 行数 `-1` 不限制，`0` 只显示头部（以及各节规定不占额度的部分）；输出为空时按各节规则。
- 非预期工具调用/结果提示与非预期未结束工具调用警告不受 `/show-tools`/`/show-tools-result` 正则影响（§7.1、§7.2）；问卷同样不受影响（第 12 节）。
- 不重写已发出的气泡；对已入 FIFO、尚未发送的块的生效时机由实现定义（块文本在 flush 时生成，见 §1）；设置持久化到 `~/.dsh-imi/window.json`，启动时恢复。

## 12. 问卷

问卷使用专用格式，不走普通工具卡：

- `ask_user_question` 的 `tool/call` 和 `tool/result` 不渲染为工具卡，不出现在 A 的工具段、B 或 C 中；不受 `/show-tools`/`/show-tools-result` 影响。块级隐藏规则见 [完整块与输出顺序](output-flow.md) §2。
- 问卷提示由核心按 [审批与问卷](interactions.md) §3.1 实时发送，不带 footer，不进入 FIFO、不参与聚合；格式固定为 `[问卷] (<n>/<N>) <问题>` + 选项 + `/reply <自定义回答>`。
- 问卷答案/工具结果不回显为工具结果；用户只看到提示、指导气泡和后续对话。
- 问卷不使用 `/show-tools-result` 的行数/过滤；题干和选项由宿主提供，dsh-imi 只加页号和序号。
- markdown 下问卷/审批提示保持原样（单换行），不套用命令输出的 `\n\n`；这是已知限制。

## 13. 已知限制

- 各工具特有的已知限制见 `tools/` 下各自文档的「已知限制」；下面只列跨工具的条目和仍留在本文的条目。
- stdout/stderr 只按文本约定拆分；内容本身出现单独 `[stderr]` 行时可能拆错（取最后一个）。
- 输出内容恰好以状态行文本结尾时会被当状态行剥离；`[exit code: 0]` 一律隐藏。
- `[output truncated; ...]` 在 stdout 中间时不会被末尾剥离，会作为正文显示并计入预算。
- 模型正文包含未闭合代码 fence 时，后续 `---`/footer 可能被吞进代码块；不做 markdown 解析。
- write 新建文件时宿主不给新旧对比（`meta.diffs` 为空），内容显示参数 `content` 的 `+` 行（保留空行）；跳过空行的 `-`/`+` 对比行只对更新已有文件出现。
- 来自新旧对比（`meta.diffs`）的 diff 行只显示非空行；对比数据无法区分“零行”和“单个空行”，单个空行会丢失。
- 结果气泡（C）没有调用参数：read 的文件名只能来自结果里的路径或信封；present 只显示路径，不显示调用参数里的 description。write / edit / apply_patch / todo_write / subagent / send_message 的内容只在先发出的调用气泡里显示，结果气泡不根据结果合成内容。
- glob/grep 的结构化 meta 缺失时回退宿主文本，可能显示完整的 `(Showing ...)`/spill 行。
- present 的渲染不读文件系统，因此不显示 dsh-tui 文件卡里的大小/修改时间；依赖结果文本的 `Presented <path>` 行。可读的 `Presented` 路径另作为文件发送，不受 `/show-tools-result` 控制。
- glob/grep 的 `... (<total> total)` 标记不占行数额度，与普通正文行预算不同。
- job_output 的状态行依赖宿主结果末尾恰好是 `[status: ...]`；格式变化时回退普通正文，状态行可能被行数预算截断。
- job_kill/job_list 正文保持宿主文本：job_list 的尾部 job 可能被行数预算截断，job_kill 的 already-finished 状态是句内文本，不做单独状态行处理。
- job_output 只在 `[output truncated]` 紧邻状态行时把它一起移到预算外；其它位置的截断提示仍留在正文。
- bash 偶数/奇数预算的 `ceil` 语义见 [bash](tools/bash.md) §4；奇数预算可能显示 `2 * ceil(B/2)` 行。
- markdown 下审批/问卷提示仍是单换行，与命令输出的段落化不一致。
- 宽度截断按 UTF-16 长度计算，可能把 emoji 等代理对字符从中间切开。

## 14. 不变量

1. bash / pwsh 解析末尾状态行，并按文本约定拆分 stdout/stderr；非零 exit 不算工具错误。
2. glob/grep 优先使用结构化搜索 meta（paths/matches），present 优先使用 args.files + `Presented` 行；三者的渲染都不读文件系统（present 的文件部件发送是核心在渲染之外的行为）。
3. job_output 的 `[status: ...]`（以及紧邻的 `[output truncated]`）是预算外状态行；job_kill/job_list 正文保持宿主文本。
4. 工具参数/结果的行数/截断可配置；`...` 不占预算；glob/grep 的 total 标记也不占行数额度。
5. 问卷不重复普通工具卡，且不受 `/show-*` 影响；子 agent 内部 transcript 不搬进主窗口。
6. 过滤只影响之后渲染的内容，不重写已发出的气泡。
7. 工具可见性先 call 后 result；call 不可见时 result 不渲染（语义见 output-flow）。
8. 问卷等待时只接受选项序号、`/reply <自定义回答>` 和 `/esc`；其它输入回指导气泡。
9. footer 生成逻辑和文本不变；只有 footer 前的拼接在 markdown 下变为空行。
10. 失败标记固定为 `[工具执行失败]`（markdown `**工具执行失败**`），对所有工具生效；标记不占行数额度。
11. 内容型输入工具的调用头、内容、结果文本各有开关：调用头受 `/show-tools`，内容受 `/show-tools-result` 的正则、行数和 `toolResultsLineWidth`；确认句、状态句不占额度、不受正则控制，调用可见时就显示。
12. 有没有并入结果在块定稿发送那一刻判断；没并入结果的调用气泡标注 callId，结果另起结果气泡，不重复内容。
13. 非预期工具调用/结果提示与非预期未结束工具调用警告不受 `/show-*` 正则影响，markdown 下按 plain 原样显示。

## 15. 不在范围内的行为

- 其它工具的调用和成功结果维持现有渲染；`bash`、`pwsh` 等命令类工具的输入仍按 `/show-tools` 显示。失败标记的文案变更对所有工具生效（§6）；其它工具失败时的错误文本、行数和宽度仍按现有规则，本文不改变。
- 不为这些工具新增配置键或命令。
