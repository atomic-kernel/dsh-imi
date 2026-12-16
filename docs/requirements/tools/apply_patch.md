# apply_patch

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

调用参数：

```json
{
  "input": "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-const x = 1;\n+const x = 2;\n*** Add File: src/b.ts\n+export const y = 2;\n*** End Patch"
}
```

- `input` 是 patch 文本（`*** Begin Patch` … `*** End Patch`），内含 `*** Add File:` / `*** Update File:` / `*** Delete File:` 文件头与 `+`/`-`/上下文行；文件头后可以紧随 `*** Move to:` 行。

成功结果的文本是 `Success. Updated the following files:` 加每个文件一行 `A|M|D <路径>`：

```json
{ "content": "Success. Updated the following files:\nM src/a.ts\nA src/b.ts" }
```

中途停止（宿主把它当正常结果返回，只完成了一部分；不是失败）：

```json
{
  "content": "Patch stopped after 1 of 2 operations.\nCompleted:\n- operation 1 (update src/a.ts, patch line 3): ok\nFailed:\n- operation 2 (add src/b.ts, patch line 7): <宿主给的失败原因>"
}
```

说明行的具体文字以宿主实际返回为准。

失败结果：带 `error` 对象（含 `name`、`code`、`reason`），或 `isError` 为 `true`（两者可只出现其一）；`content` 里的文本是宿主正文。下面用真实数据举例，最后一行过长，手工省略了后半部分：

```json
{
  "isError": true,
  "error": { "name": "FsError", "code": "FS_PATCH_MISMATCH" },
  "content": "Error: Patch rejected before any change (1 problems):\n- operation 1 (update src/window/display-prefs.ts, patch line 2): cannot patch \"src/window/display-prefs.ts\": hunk at patch line 8 (oldLines) does not match — ..."
}
```

`meta`：本文的规则不使用结果的 `meta`。

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | `[apply_patch] <文件列表>`：按 patch 里的文件头列出文件，最多 3 个，如 `[apply_patch] src/a.ts, src/b.ts`；超过 3 个显示 `[apply_patch] N 个文件` | 同左 | `[apply_patch(callId: …)] <文件列表>`，规则同左 | `[工具结果] apply_patch(callId: …)` | `[apply_patch] (参数 JSON 压成一行)`；结果没并入时第一条气泡是 `[apply_patch(callId: …)] (参数 JSON)` |
| 内容 | 按 patch 里的文件顺序逐个展示：每个文件先一行文件行 `<状态字母> <路径>`，紧跟该文件在 patch 里的 `+`/`-`/上下文行；宿主结果里列出但 patch 里找不到的文件，其文件行放在内容末尾 | 不显示 | 与并入时相同（内容只来自 patch），只是调用头带 callId 标注 | 不重复 diff；只放文件行（按 patch 顺序，patch 里没有的文件排在后面）和状态句 | 原样显示结果文本 |
| 结果文本（确认句、状态句） | 首行（去掉首尾空白后）是 `Success. Updated the following files:` 时按正常成功处理：这一行省略；其后以 `A `、`M ` 或 `D ` 开头的行是文件行——与 patch 文件头路径相同的直接丢弃（状态字母以 patch 为准），patch 里找不到的在内容末尾只显示文件行；其它行作为状态句保留。首行不是它时（如中途停止），整段作为状态句保留，不解析其中的文件行。状态句保留，放在内容后面 | — | — | 文件行（不是状态句，不受 `/show-tools-result` 正则控制；中途停止时先按 patch 顺序列出文件行，后面接状态句）和状态句 | 成功结果原样显示 |
| 错误文本 | — | `[工具执行失败]`，后面是错误文本：有 `error.name` 和 `error.code` 时第一行是 `name: code`（有 `reason` 就追加 ` — reason`），再接宿主正文的每一行；两部分都没有时显示 `（未知错误）` | — | 形式同「并入结果但失败」，在 `[工具结果] apply_patch(callId: …)` 之后 | `[工具执行失败]` 和错误文本（沿用通用规则） |

- patch 里一个文件头都没有（包括空补丁）时退回通用渲染，见 §3.4。
- `*** Move to:` 行不显示；该文件的文件行显示原路径（`M <原路径>`）。宿主结果里的新路径行按「patch 里找不到的文件」处理，在内容末尾显示。
- markdown 下每个文件是「文件行（行内代码）+ 一个 ` ```diff ` 代码块」；没有任何 diff 行进入显示的文件只输出文件行，不生成代码块。截断时 `...` 的位置见 §4。

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

调用头 + 内容 + 状态句（如有）。`Success. Updated the following files:` 这一行只由调用头里已有的信息拼成，省略；其它状态句（中途停止的说明等）保留，放在内容后面。

内容（无论结果有没有并入，都按 patch 里的文件顺序逐个展示）：

- 每个文件先显示一行文件行，紧跟该文件在 patch 里的 `+`/`-`/上下文行；删除的文件通常只有文件行；如果 patch 在 `*** Delete File:` 下带了 `-` 行，照常显示。
- 文件行是 `<状态字母> <路径>`，状态字母从文件头推出：`Add File` 是 `A`，`Update File` 是 `M`，`Delete File` 是 `D`。
- patch 里的 `***` 开头的行和 `@@` 开头的行不显示，也不占额度；上下文行保留行首的空格。文件头（含紧随其后的 `*** Move to:` 行）之后到下一个文件头或 `*** End Patch` 之间的所有非 `@@` 行都是该文件的 diff 行，其中的空行原样显示并占额度。
- `*** Move to:` 行不显示；该文件的文件行显示原路径（`M <原路径>`）。宿主结果里的新路径行按「patch 里找不到的文件」处理，在内容末尾显示。
- 宿主结果里列出但 patch 里找不到的文件（包括移动后的新路径），在内容末尾只显示文件行；与 patch 文件头路径相同的宿主文件行直接丢弃，状态字母以 patch 为准。并入时这些多出的文件行属于内容，受 `/show-tools-result` 正则控制并占额度。
- markdown 下每个文件是「文件行 + 一个 ` ```diff ` 代码块」，文件行用行内代码；没有任何 diff 行进入显示的文件（删除的文件、只有 `Move to:` 的文件、宿主多出的文件、diff 行被额度截掉的文件）只输出文件行，不生成代码块，如 `` `M src/a.ts` ``。调用头里的多个路径放在同一个行内代码里（如 `` `src/a.ts, src/b.ts` ``），每个路径分别按 `argsLineWidth` 截断后再用 `, ` 连接。

结果文本：

- 宿主结果首行（去掉首尾空白后）是 `Success. Updated the following files:` 时按正常成功处理：这一行省略，其后以 `A `、`M ` 或 `D ` 开头的行是文件行（按上面的规则处理），其它行作为状态句保留。
- 首行不是它时（如中途停止的 `Patch stopped after N of M operations.`），整段作为状态句保留（不解析其中的文件行），放在内容后面；markdown 下按状态句的通用规则显示：只有一行时用行内代码，多行时整段放进一个 ` ```text ` 代码块。

以下 apply_patch 示例除特别说明外，行数都按 `-1`（不限制）处理。

模型给的 patch：

```text
*** Begin Patch
*** Update File: src/a.ts
@@
-const x = 1;
+const x = 2;
*** Add File: src/b.ts
+export const y = 2;
*** End Patch
```

并入了结果，plain：

```text
[apply_patch] src/a.ts, src/b.ts
M src/a.ts
-const x = 1;
+const x = 2;
A src/b.ts
+export const y = 2;
```

markdown：

`````markdown
**apply_patch**(`src/a.ts, src/b.ts`)

`M src/a.ts`

````diff
-const x = 1;
+const x = 2;
````

`A src/b.ts`

````diff
+export const y = 2;
````
`````

中途停止（宿主把它当正常结果返回，只完成了一部分），plain 示意：

```text
[apply_patch] src/a.ts, src/b.ts
M src/a.ts
-const x = 1;
+const x = 2;
A src/b.ts
+export const y = 2;
Patch stopped after 1 of 2 operations.
Completed:
- operation 1 (update src/a.ts, patch line 3): ok
Failed:
- operation 2 (add src/b.ts, patch line 7): <宿主给的失败原因>
```

说明行的具体文字以宿主实际返回为准。markdown 下这段说明放进一个 ` ```text ` 代码块：

`````markdown
**apply_patch**(`src/a.ts, src/b.ts`)

`M src/a.ts`

````diff
-const x = 1;
+const x = 2;
````

`A src/b.ts`

````diff
+export const y = 2;
````

````text
Patch stopped after 1 of 2 operations.
Completed:
- operation 1 (update src/a.ts, patch line 3): ok
Failed:
- operation 2 (add src/b.ts, patch line 7): <宿主给的失败原因>
````
`````

### 3.2 并入结果，失败

只有调用头和错误文本，不显示文件行和 diff，形式同 [edit](edit.md) §3.2。并入了结果和结果气泡两种情况形式相同。

用真实数据举例，plain：

```text
[apply_patch] src/window/display-prefs.ts
[工具执行失败]
FsError: FS_PATCH_MISMATCH
Error: Patch rejected before any change (1 problems):
- operation 1 (update src/window/display-prefs.ts, patch line 2): cannot patch "src/window/display-prefs.ts": hunk at patch line 8 (oldLines) does not match — ...
```

示例里最后一行过长，手工省略了后半部分；实际显示时按宽度截断并在末尾加 `...`。

markdown：

`````markdown
**apply_patch**(`src/window/display-prefs.ts`)

**工具执行失败**

````text
FsError: FS_PATCH_MISMATCH
Error: Patch rejected before any change (1 problems):
- operation 1 (update src/window/display-prefs.ts, patch line 2): cannot patch "src/window/display-prefs.ts": hunk at patch line 8 (oldLines) does not match — ...
````
`````

### 3.3 没并入结果（两条气泡）

先发出的气泡显示调用头（带 callId 标注）和内容。结果到达后另起一条气泡，以 `[工具结果] apply_patch(callId: …)` 开头，只放文件行和状态句，不重复 diff。

第一条气泡，plain（内容和并入时相同，只是调用头带 callId）：

```text
[apply_patch(callId: c1)] src/a.ts, src/b.ts
M src/a.ts
-const x = 1;
+const x = 2;
A src/b.ts
+export const y = 2;
```

markdown：

`````markdown
**apply_patch(callId: c1)**(`src/a.ts, src/b.ts`)

`M src/a.ts`

````diff
-const x = 1;
+const x = 2;
````

`A src/b.ts`

````diff
+export const y = 2;
````
`````

第二条气泡，成功：只放文件行（按 patch 顺序，patch 里没有的文件排在后面）和状态句。这些文件行不是状态句，不受 `/show-tools-result` 正则控制；markdown 下每个文件行各自用行内代码，其后的多行说明单独放进一个 ` ```text ` 代码块。中途停止时先按 patch 顺序列出文件行，后面接状态句。

plain：

```text
[工具结果] apply_patch(callId: c1)
M src/a.ts
A src/b.ts
```

markdown：

`````markdown
**[工具结果]** apply_patch(callId: c1)

`M src/a.ts`

`A src/b.ts`
`````

第二条气泡，失败：形式同 §3.2，把示例第一行的调用头换成 `[工具结果] apply_patch(callId: c1)`。没并入结果时第一条气泡已经发出，之后结果失败也不撤回，失败的只有结果气泡。

### 3.4 退回通用渲染的情形

patch 里一个文件头都没有时（包括空补丁）退回通用渲染，调用和结果都按通用渲染显示：

- 调用：`[apply_patch] (参数 JSON 压成一行)`；结果没并入时第一条气泡是 `[apply_patch(callId: …)] (参数 JSON)`。
- 结果：原样显示宿主正文，markdown 下放在 ` ```text ` 代码块，受 `/show-tools-result` 的正则、行数和宽度限制；失败结果仍显示 `[工具执行失败]` 和错误文本。
- 结果没并入时的结果气泡：`[工具结果] apply_patch(callId: …)` 加原样正文。

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。每个块仍按通用规则各自判断有没有并入结果：定稿发送时已并入结果的 apply_patch 块是调用头 + 内容 + 状态句；没并入的是带 callId 标注的调用头 + 内容。
- 调用出现在助手正文块（A）的可吸收期内时，作为一段并入正文块；判断时机是正文块定稿发送那一刻，规则相同。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] …` 块不并入正文块，只参与聚合。
- 示例见 [edit](edit.md) §3.5。

### 3.6 非预期工具调用与非预期未结束工具调用

非预期工具调用（所属 step 或 turn 已结束后才到达的调用，没有结果可以并入）：

- 复用同一渲染：第一行是 `[WARNING：非预期工具调用] apply_patch(callId: …) <文件列表>`，下一行起是内容（文件行和 diff 行，按 patch 顺序）。
- 不受 `/show-*` 正则的影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示；行数仍取 `/show-tools-result` 的行数，行数为 0 时不显示内容；两个宽度配置同样生效。
- markdown 下完全按 plain 原样输出（标签不加粗、不加行内代码，内容不放进代码块），和现有的非预期提示一致。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。
- 触发退回通用渲染的调用（一个文件头都没有），仍是同一行：`[WARNING：非预期工具调用] apply_patch(callId: …) (参数 JSON)`，参数部分按通用渲染处理。

非预期未结束工具调用（一直没等到结果、所属 step 就结束了的调用）：只发一行 `[WARNING：非预期未结束工具调用] apply_patch(callId: …)`，不显示内容。

- 带内容的调用气泡如果此前已经发出（工具窗口到期后先发出的情况），这行警告另起一条。
- 调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。
- 这行警告不受 `/show-*` 影响，markdown 下也按 plain 原样显示。

## 4. 预算分配（`/show-*`）

| 开关 | 对 apply_patch 生效的部分 | 规则 |
|---|---|---|
| `/show-tools` 正则 | 调用头 | 按工具名决定调用头是否显示；调用头不显示时内容和结果都不显示。`/show-tools` 的行数参数对 apply_patch 不生效 |
| `/show-tools-result` 正则 | 内容（文件行和 diff 行，含宿主多出的文件行）、错误文本、`[工具执行失败]` 标记 | 正则不匹配 `apply_patch` 时三者都不显示，只剩调用头和状态句；结果气泡里的文件行不受正则控制，照常显示 |
| `/show-tools-result` 行数 | 文件行和 diff 行（一起占额度）、错误文本的总预算 | 默认 3 行；`-1` 不限制；`0` 时只有调用头和状态句（失败时只剩标记）；超出在末尾加一行 `...` |
| `toolResultsLineWidth`（默认 500） | 内容的每行（文件行、diff 行）、错误文本的每行 | 按显示后的整行计算，状态字母、`+`/`-` 前缀、上下文行行首的空格都计入；超过时保留前 N 个字符并在末尾加 `...`，`...` 不计入 N |
| `argsLineWidth`（默认 150） | 调用头里的每个路径 | 每个路径分别截断（超过时保留前 N 个字符再加 `...`）后再用 `, ` 连接；`N 个文件` 不截断 |

- 占行数额度的行：文件行（含宿主多出的文件行）、`+`/`-`/上下文行（空行原样显示并占额度）、错误文本的每一行（含 `name: code — reason` 这一行和 `（未知错误）`）。
- 不占额度的部分：调用头、状态句、`[工具执行失败]` 标记、`...` 标记，以及结果气泡里的文件行（它们也不受正则控制、不做宽度截断）。不显示的行（`***` 开头、`@@` 开头、`*** Move to:`）不占额度。
- 多段内容的额度分配：文件行和 diff 行一起占 `/show-tools-result` 的行数额度，所有文件的行按显示顺序依次占用额度，先到先得；超出在末尾加一行 `...`。额度内最后一行同时超过宽度时，行尾的 `...` 和末尾单独一行的 `...` 都输出。
- 截断时 `...` 的位置（markdown 下）：
  - 截断发生在代码块内部时，作为该代码块的最后一行。
  - 恰好截在文件行之后或整个文件之后时，单独一行放在它后面；单独成行的 `...` 是普通文本行。
  - 紧跟的文件本身没有 diff 行（删除的文件、只有 `Move to` 的文件）时，文件行按先到先得进了额度就显示，否则不显示，`...` 同样单独一行，不生成只含 `...` 的代码块，也不为该文件生成空的代码块。
  - 截断恰好落在文件行之后、该文件的 diff 行一行都没进额度时，同样不为它生成空的代码块：markdown 下依次是文件行（行内代码）、空行、`...`。
- 没并入结果时先发出的气泡，内容同样按这套预算裁剪；之后的结果气泡里文件行和状态句不占额度，错误文本占额度。
- 正则不匹配或行数为 0 时，如果结果气泡（失败）只剩 `[工具结果] apply_patch(callId: …)` 一行，这一行仍然发出。

示例：apply_patch 改了两个文件，内容共 5 行（2 行文件行加 3 行 diff）。行数为 5 或 `-1` 时全部显示，plain：

```text
[apply_patch] src/a.ts, src/b.ts
M src/a.ts
-const x = 1;
+const x = 2;
A src/b.ts
+export const y = 2;
```

行数为 3（默认）时显示前 3 行，第一个文件完整，第二个文件被截掉，末尾加 `...`：

```text
[apply_patch] src/a.ts, src/b.ts
M src/a.ts
-const x = 1;
+const x = 2;
...
```

行数为 1 时只显示第一个文件行：

```text
[apply_patch] src/a.ts, src/b.ts
M src/a.ts
...
```

行数为 0 时只有调用头：

```text
[apply_patch] src/a.ts, src/b.ts
```

正则不匹配 `apply_patch` 时只剩调用头：

```text
[apply_patch] src/a.ts, src/b.ts
```

## 5. 已知限制

- 内容只来自 patch 文本：中途停止时，未完成的文件在内容里仍按 patch 显示文件行和 diff 行，实际完成情况只体现在后面的状态句里。
- 中途停止时宿主返回的整段文字作为状态句显示，不解析其中的文件行；说明行的具体文字以宿主实际返回为准。
- 宿主结果里列出但 patch 里找不到的文件（包括移动后的新路径）只在内容末尾显示文件行，没有 diff 行；`*** Move to:` 的新路径本身不显示。
- 结果气泡里只放文件行和状态句，不重复 diff；结果气泡里的文件行按 patch 顺序列出，patch 里没有的文件排在后面。
- patch 里一个文件头都没有（包括空补丁）时退回通用渲染，不显示文件行。
