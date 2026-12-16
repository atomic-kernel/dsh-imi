# write

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

调用参数：

```json
{ "file_path": "notes.md", "content": "# 标题\n正文第一行\n…" }
```

成功结果：宿主正文（结果 `content` 里的文本，多段文本时按换行连接）是信封，即 `<path>…</path>`、`<type>file</type>`、`<content>…</content>` 三段按顺序出现（`<type>` 的值不限）；`<content>` 里是 `Created file`（新建文件）或 `Updated file`（覆盖已有文件）。三段齐全并按顺序出现才算信封，否则整段宿主正文作为确认句。

新建文件：

```json
{
  "content": "<path>notes.md</path>…<type>file</type>…<content>Created file</content>",
  "meta": { "path": "notes.md", "diffs": [] }
}
```

覆盖已有文件：

```json
{
  "content": "<path>config.yml</path>…<type>file</type>…<content>Updated file</content>",
  "meta": {
    "path": "config.yml",
    "diffs": [
      { "path": "config.yml", "oldText": "timeout: 30", "newText": "timeout: 60" }
    ]
  }
}
```

- `meta.path`：结果里的文件路径。
- `meta.diffs`：新旧对比，一个数组，每项是 `{ path, oldText, newText }`；`oldText` / `newText` 是整段原文（没有前缀，不含 `@@` 行和上下文行）。新建文件时 `meta.diffs` 是空数组。

失败结果：带 `error` 对象（含 `name`、`code`、`reason`），或 `isError` 为 `true`（两者可只出现其一）；`content` 里的文本是宿主正文：

```json
{
  "isError": true,
  "error": { "name": "FsError", "code": "EACCES" },
  "content": "Error: EACCES: permission denied, open 'config.yml'"
}
```

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | `[write] <文件名>`。文件名依次取 `meta.path`、信封里的路径、参数 `file_path`；某个来源不是字符串或去掉首尾空白后为空时取下一个来源 | 同左 | `[write(callId: …)] <文件名>`。没并入结果时只有参数可用，文件名取参数 `file_path` | `[工具结果] write(callId: …)` | — |
| 内容 | `meta.diffs` 非空时显示 `-`/`+` 行：按数组顺序逐项输出，每项先 `oldText` 的非空行加 `-` 前缀，再 `newText` 的非空行加 `+` 前缀（跳过空行）；`meta.diffs` 为空（新建文件）或缺失时，把参数 `content` 的每一行显示为 `+` 行（保留空行） | 不显示 | 参数 `content` 的每一行显示为 `+` 行（保留空行）；`content` 不是字符串时只有调用头 | 不重复内容 | — |
| 结果文本（确认句、状态句） | 确认句 `Created file` / `Updated file`：取信封 `<content>` 里的文字并去掉首尾空白；宿主正文不是信封时整段宿主正文作为确认句。它带有调用头之外的信息，保留，放在内容后面 | — | — | 确认句，一律保留 | — |
| 错误文本 | — | `[工具执行失败]`，后面是错误文本：有 `error.name` 和 `error.code` 时第一行是 `name: code`（有 `reason` 就追加 ` — reason`），再接宿主正文的每一行；两部分都没有时显示 `（未知错误）` | — | 形式同「并入结果但失败」，在 `[工具结果] write(callId: …)` 之后 | — |

- 文件名的各来源都不可用时只有工具名 `[write]`（markdown 下 `**write**`），不退回通用渲染。
- write 没有退回通用渲染的情形，最后一列都是「—」。

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

调用头 + 内容 + 确认句。确认句 `Created file` / `Updated file` 带有调用头之外的信息，保留，放在内容后面。

新建文件，并入了结果，plain（`content` 共 5 行，默认额度只显示前 3 行）：

```text
[write] notes.md
+# 标题
+正文第一行
+正文第二行
...
Created file
```

markdown：

`````markdown
**write**(`notes.md`)

````diff
+# 标题
+正文第一行
+正文第二行
...
````

`Created file`
`````

覆盖已有文件时内容来自 `meta.diffs`（示例里的文件只有一行，多行文件按整段先列全部 `-` 行、再列全部 `+` 行），plain：

```text
[write] config.yml
-timeout: 30
+timeout: 60
Updated file
```

markdown：

`````markdown
**write**(`config.yml`)

````diff
-timeout: 30
+timeout: 60
````

`Updated file`
`````

### 3.2 并入结果，失败

只显示调用头、`[工具执行失败]` 和错误文本，不显示内容。并入了结果和结果气泡两种情况形式相同。

失败（并入了结果或结果气泡，形式相同），plain：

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

### 3.3 没并入结果（两条气泡）

先发出的气泡显示调用头（带 callId 标注）和内容，内容取自调用参数。结果到达后另起一条气泡，以 `[工具结果] write(callId: …)` 开头，只放确认句，不重复内容。

第一条气泡，plain：

```text
[write(callId: c1)] notes.md
+# 标题
+正文第一行
+正文第二行
...
```

markdown：

`````markdown
**write(callId: c1)**(`notes.md`)

````diff
+# 标题
+正文第一行
+正文第二行
...
````
`````

第二条气泡，成功，plain：

```text
[工具结果] write(callId: c1)
Created file
```

markdown：

`````markdown
**[工具结果]** write(callId: c1)

`Created file`
`````

第二条气泡，失败：形式同 §3.2，把示例第一行的调用头换成 `[工具结果] write(callId: c1)`。没并入结果时第一条气泡已经发出，之后结果失败也不撤回，失败的只有结果气泡。

### 3.4 退回通用渲染的情形

write 没有退回通用渲染的情形。数据不全时只是少显示对应的部分，调用和结果仍按本文的规则显示：

- 文件名的各来源都不可用（不是字符串，或去掉首尾空白后为空）时，只有工具名 `[write]`。
- 没并入结果且 `content` 不是字符串时，第一条气泡只有调用头。
- 并入了结果且成功，但 `meta.diffs` 为空或缺失、`content` 不是字符串时，只有调用头和确认句。

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。每个块仍按通用规则各自判断有没有并入结果：定稿发送时已并入结果的 write 块是调用头 + 内容 + 确认句；没并入的是带 callId 标注的调用头 + 内容。
- 调用出现在助手正文块（A）的可吸收期内时，作为一段并入正文块；判断时机是正文块定稿发送那一刻，规则相同。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] …` 块不并入正文块，只参与聚合。
- 示例见 [edit](edit.md) §3.5。

### 3.6 非预期工具调用与非预期未结束工具调用

非预期工具调用（所属 step 或 turn 已结束后才到达的调用，没有结果可以并入）：

- 复用同一渲染：第一行是 `[WARNING：非预期工具调用] write(callId: …) <文件名>`，下一行起是内容（参数 `content` 的 `+` 行）。
- 不受 `/show-*` 正则的影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示；行数仍取 `/show-tools-result` 的行数，行数为 0 时不显示内容；两个宽度配置同样生效。
- markdown 下完全按 plain 原样输出（标签不加粗、不加行内代码，内容不放进代码块）。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。

非预期未结束工具调用（一直没等到结果、所属 step 就结束了的调用）：只发一行 `[WARNING：非预期未结束工具调用] write(callId: …)`，不显示内容。

- 带内容的调用气泡如果此前已经发出（工具窗口到期后先发出的情况），这行警告另起一条。
- 调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。
- 这行警告不受 `/show-*` 影响，markdown 下也按 plain 原样显示。

## 4. 预算分配（`/show-*`）

| 开关 | 对 write 生效的部分 | 规则 |
|---|---|---|
| `/show-tools` 正则 | 调用头 | 按工具名决定调用头是否显示；调用头不显示时内容和结果都不显示。`/show-tools` 的行数参数对 write 不生效 |
| `/show-tools-result` 正则 | 内容、错误文本、`[工具执行失败]` 标记 | 正则不匹配 `write` 时三者都不显示，只剩调用头；确认句不受正则控制，调用可见时就显示 |
| `/show-tools-result` 行数 | 内容、错误文本的总预算 | 默认 3 行；`-1` 不限制；`0` 只显示调用头和确认句（失败时只剩标记）；超出在末尾加一行 `...` |
| `toolResultsLineWidth`（默认 500） | 内容的每行、错误文本的每行 | 按显示后的整行计算，`-`、`+` 前缀计入；超过时保留前 N 个字符并在末尾加 `...`，`...` 不计入 N |
| `argsLineWidth`（默认 150） | 调用头里的文件名 | 超过时保留前 N 个字符再加 `...` |

- 占行数额度的行：`-`/`+` 行（不论来自 `meta.diffs` 还是参数 `content`）和错误文本的每一行（含 `name: code — reason` 这一行和 `（未知错误）`）。
  - 来自参数 `content` 的行保留空行，空行占额度；行数按「先去掉 `content` 末尾的全部换行，再按换行分行」计算。
  - 来自 `meta.diffs` 的行跳过空行，被跳过的行不显示也不占额度。
- 不占额度的部分：调用头、确认句 `Created file` / `Updated file`、`[工具执行失败]` 标记和 `...` 标记；确认句也不做宽度截断。
- 没并入结果时先发出的气泡，内容同样按这套预算裁剪；之后的结果气泡里确认句不占额度，错误文本占额度。
- 正则不匹配或行数为 0 时，如果结果气泡（失败）只剩 `[工具结果] write(callId: …)` 一行，这一行仍然发出。

## 5. 已知限制

- 来自 `meta.diffs` 的 diff 跳过空行：`oldText` / `newText` 里不含非空白字符的行不显示，无法区分「没有这一行」和「有一个空行」。
- 新建文件时 `meta.diffs` 为空，并入成功后的内容来自参数 `content`（只有 `+` 行，保留空行）；覆盖已有文件时内容来自 `meta.diffs`（跳过空行）。同一文件两种来源的行数可能不同。
- 多行文件的 diff 按整段先列全部 `-` 行、再列全部 `+` 行，不按修改处交错显示。
- 宿主正文不是信封（三段不齐全或顺序不对）时，整段宿主正文作为确认句显示，不做解析。
