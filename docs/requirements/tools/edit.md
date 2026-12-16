# edit

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

调用参数：

```json
{ "file_path": "src/a.ts", "old_string": "const x = 1;", "new_string": "const x = 2;", "replace_all": false }
```

成功结果的文本是 `The file <路径> has been updated successfully.`，或（全部替换时）`The file <路径> has been updated. All occurrences were successfully replaced.`；edit 的结果不是信封。`meta.diffs` 是新旧对比，结构同 write：

```json
{
  "content": "The file src/a.ts has been updated successfully.",
  "meta": {
    "path": "src/a.ts",
    "diffs": [
      { "path": "src/a.ts", "oldText": "const x = 1;", "newText": "const x = 2;" }
    ]
  }
}
```

- `meta.path`：结果里的文件路径。
- `meta.diffs`：一个数组，每项是 `{ path, oldText, newText }`；`oldText` / `newText` 是整段原文（没有前缀，不含 `@@` 行和上下文行），显示时按数组顺序逐项输出，每项先 `oldText` 的非空行加 `-` 前缀，再 `newText` 的非空行加 `+` 前缀。

失败结果：带 `error` 对象（含 `name`、`code`、`reason`），或 `isError` 为 `true`（两者可只出现其一）；`content` 里的文本是宿主正文：

```json
{
  "isError": true,
  "error": { "name": "FsError", "code": "EACCES", "reason": "permission denied" },
  "content": "Error: EACCES: permission denied, open 'src/a.ts'"
}
```

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | `[edit] <文件名>`。文件名依次取 `meta.path`、参数 `file_path`（edit 的结果不是信封）；某个来源不是字符串或去掉首尾空白后为空时取下一个来源 | 同左 | `[edit(callId: …)] <文件名>`。没并入结果时只有参数可用，文件名取参数 `file_path` | `[工具结果] edit(callId: …)` | — |
| 内容 | `meta.diffs` 的 `-`/`+` 行，跳过空行；`meta.diffs` 为空或缺失时只有调用头和确认句 | 不显示 | 参数 `old_string` 的每一行显示为 `-` 行，`new_string` 的每一行显示为 `+` 行；两者不是字符串时按空处理；参数来源的空行显示为只有前缀的 `-` 或 `+` | 不重复内容 | — |
| 结果文本（确认句、状态句） | 两种成功句带有调用头之外的信息（是否全部替换），保留，放在内容后面 | — | — | 成功句，一律保留 | — |
| 错误文本 | — | `[工具执行失败]`，后面是错误文本：有 `error.name` 和 `error.code` 时第一行是 `name: code`（有 `reason` 就追加 ` — reason`），再接宿主正文的每一行；两部分都没有时显示 `（未知错误）` | — | 形式同「并入结果但失败」，在 `[工具结果] edit(callId: …)` 之后 | — |

- 文件名的各来源都不可用时只有工具名 `[edit]`（markdown 下 `**edit**`），不退回通用渲染。
- edit 没有退回通用渲染的情形，最后一列都是「—」。

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

调用头 + 内容 + 确认句。内容是 `meta.diffs` 的 `-`/`+` 行（跳过空行）；确认句（两种成功句之一）带有调用头之外的信息（是否全部替换），保留，放在内容后面。

并入了结果，plain：

```text
[edit] src/a.ts
-const x = 1;
+const x = 2;
The file src/a.ts has been updated successfully.
```

markdown：

`````markdown
**edit**(`src/a.ts`)

````diff
-const x = 1;
+const x = 2;
````

`The file src/a.ts has been updated successfully.`
`````

### 3.2 并入结果，失败

只显示调用头、`[工具执行失败]` 和错误文本，不显示内容。并入了结果和结果气泡两种情况形式相同。

并入了结果但失败，plain：

```text
[edit] src/a.ts
[工具执行失败]
FsError: EACCES — permission denied
Error: EACCES: permission denied, open 'src/a.ts'
```

markdown：

`````markdown
**edit**(`src/a.ts`)

**工具执行失败**

````text
FsError: EACCES — permission denied
Error: EACCES: permission denied, open 'src/a.ts'
````
`````

### 3.3 没并入结果（两条气泡）

先发出的气泡显示调用头（带 callId 标注）和内容，内容取自调用参数（`old_string` 的 `-` 行、`new_string` 的 `+` 行）。结果到达后另起一条气泡，以 `[工具结果] edit(callId: …)` 开头，只放确认句、状态句或错误，不重复内容。

第一条气泡，plain：

```text
[edit(callId: c1)] src/a.ts
-const x = 1;
+const x = 2;
```

markdown：

`````markdown
**edit(callId: c1)**(`src/a.ts`)

````diff
-const x = 1;
+const x = 2;
````
`````

第二条气泡，成功，plain：

```text
[工具结果] edit(callId: c1)
The file src/a.ts has been updated successfully.
```

markdown：

`````markdown
**[工具结果]** edit(callId: c1)

`The file src/a.ts has been updated successfully.`
`````

第二条气泡，失败，plain：

```text
[工具结果] edit(callId: c1)
[工具执行失败]
ToolError: EPERM — rejected
```

markdown：

`````markdown
**[工具结果]** edit(callId: c1)

**工具执行失败**

````text
ToolError: EPERM — rejected
````
`````

没并入结果时第一条气泡已经发出，之后结果失败也不撤回，失败的只有结果气泡。

### 3.4 退回通用渲染的情形

edit 没有退回通用渲染的情形。数据不全时只是少显示对应的部分，调用和结果仍按本文的规则显示：

- 文件名的各来源都不可用（不是字符串，或去掉首尾空白后为空）时，只有工具名 `[edit]`。
- `old_string` / `new_string` 不是字符串时按空处理，内容为空，气泡只有调用头（并入成功时还有确认句）。
- `meta.diffs` 为空或缺失时，只有调用头和确认句。

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。每个块仍按通用规则各自判断有没有并入结果。
- 调用出现在助手正文块（A）的可吸收期内时，作为一段并入正文块；判断时机是正文块定稿发送那一刻，规则相同。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] …` 块不并入正文块，只参与聚合。

开启聚合，同一次发送里有一个没并入结果的 edit 调用和一个任务通知，plain：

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

之后结果到达，`[工具结果] edit(callId: c1)` 和确认句作为一个普通块参与当时的发送（按现有聚合规则），示例里是下一次发送。

调用出现在助手正文块的可吸收期内、并入正文块（没开启聚合时也一样有分隔行），plain：

```text
[思考（共1行）] · 2s
先改配置。
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[edit] config.yml
-timeout: 30
+timeout: 60
The file config.yml has been updated successfully.
```

### 3.6 非预期工具调用与非预期未结束工具调用

非预期工具调用（所属 step 或 turn 已结束后才到达的调用，没有结果可以并入）：

- 复用同一渲染：第一行是 `[WARNING：非预期工具调用] edit(callId: …) <文件名>`，下一行起是内容（参数 `old_string` 的 `-` 行、`new_string` 的 `+` 行）。
- 不受 `/show-*` 正则的影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示；行数仍取 `/show-tools-result` 的行数，行数为 0 时不显示内容；两个宽度配置同样生效。
- markdown 下完全按 plain 原样输出（标签不加粗、不加行内代码，内容不放进代码块），和现有的非预期提示一致。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。

形状（markdown 下相同）：

```text
[WARNING：非预期工具调用] edit(callId: c1) src/a.ts
-const x = 1;
+const x = 2;
```

非预期未结束工具调用（一直没等到结果、所属 step 就结束了的调用）：只发一行 `[WARNING：非预期未结束工具调用] edit(callId: …)`，不显示内容。

- 带内容的调用气泡如果此前已经发出（工具窗口到期后先发出的情况），这行警告另起一条。
- 调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。
- 这行警告不受 `/show-*` 影响，markdown 下也按 plain 原样显示。

## 4. 预算分配（`/show-*`）

| 开关 | 对 edit 生效的部分 | 规则 |
|---|---|---|
| `/show-tools` 正则 | 调用头 | 按工具名决定调用头是否显示；调用头不显示时内容和结果都不显示。`/show-tools` 的行数参数对 edit 不生效 |
| `/show-tools-result` 正则 | 内容、错误文本、`[工具执行失败]` 标记 | 正则不匹配 `edit` 时三者都不显示，只剩调用头；确认句不受正则控制，调用可见时就显示 |
| `/show-tools-result` 行数 | 内容、错误文本的总预算 | 默认 3 行；`-1` 不限制；`0` 只显示调用头和确认句（失败时只剩标记）；超出在末尾加一行 `...` |
| `toolResultsLineWidth`（默认 500） | 内容的每行、错误文本的每行 | 按显示后的整行计算，`-`、`+` 前缀计入；超过时保留前 N 个字符并在末尾加 `...`，`...` 不计入 N |
| `argsLineWidth`（默认 150） | 调用头里的文件名 | 超过时保留前 N 个字符再加 `...` |

- 占行数额度的行：`-`/`+` 行（不论来自 `meta.diffs` 还是参数 `old_string` / `new_string`）和错误文本的每一行（含 `name: code — reason` 这一行和 `（未知错误）`）。
  - 来自参数的行保留空行（显示为只有前缀的 `-` 或 `+`），空行占额度；行数按「先去掉每个文本字段末尾的全部换行，再按换行分行」计算，去掉末尾换行对 `old_string`、`new_string` 分别进行（如 `old_string` 为 `a\n\n` 时只显示 `-a`）。
  - 来自 `meta.diffs` 的行跳过空行，被跳过的行不显示也不占额度。
- 不占额度的部分：调用头、确认句、`[工具执行失败]` 标记和 `...` 标记；确认句也不做宽度截断。
- 没并入结果时先发出的气泡，内容同样按这套预算裁剪；之后的结果气泡里确认句不占额度，错误文本占额度。
- 正则不匹配或行数为 0 时，如果结果气泡（失败）只剩 `[工具结果] edit(callId: …)` 一行，这一行仍然发出。

## 5. 已知限制

- 来自 `meta.diffs` 的 diff 跳过空行：`oldText` / `newText` 里不含非空白字符的行不显示，无法区分「没有这一行」和「有一个空行」。
- 没并入结果时第一条气泡的内容来自调用参数（一组 `-`/`+` 行，保留空行），并入结果后内容来自 `meta.diffs`（跳过空行）；两者的行数可能不同。
- 宿主没有给出 `meta.diffs`（为空或缺失）时，并入成功的气泡只有调用头和确认句，不显示 diff。
