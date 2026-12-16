# todo_write

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

调用参数：

```json
{
  "todos": [
    { "content": "写测试", "status": "completed" },
    { "content": "实现功能", "status": "in_progress" },
    { "content": "更新文档", "status": "pending" },
    …
  ]
}
```

- `status` 为 `pending` / `in_progress` / `completed`；整表替换。

成功结果的文本：

```json
{ "content": "Updated todo list: 3 pending, 1 in progress, 1 completed." }
```

没有 `meta`。

失败结果：带 `error` 对象（含 `name`、`code`、`reason`），或 `isError` 为 `true`（两者可只出现其一）；`content` 里的文本是宿主正文：

```json
{
  "isError": true,
  "error": { "name": "ToolArgsError", "code": "TOOL_ARGS" },
  "content": "todos[3].content must be a non-empty string"
}
```

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | 宿主确认句去掉首尾空白后放入调用头，代替「N 项」：`[todo_write] Updated todo list: N pending, N in progress, N completed.`；确认句有多行时只取首行 | `[todo_write] N 项`，N 是 `todos` 数组的原始长度，被跳过的条目也计入 | `[todo_write(callId: …)] N 项`，N 的算法同左 | `[工具结果] todo_write(callId: …)` | `[todo_write] (参数 JSON 压成一行)`；结果没并入时第一条气泡是 `[todo_write(callId: …)] (参数 JSON)` |
| 内容 | 每条 todo 一行，符号照 dsh-tui 待办面板：`○ ` 待办、`● ` 进行中、`✓ ` 已完成；顺序保持模型给出的顺序；`content` 里的空白折叠为单个空格并去掉首尾空白；条目不是对象、`content` 不是字符串或去掉首尾空白后为空、`status` 不在三值内的，都跳过；`todos` 为空或全部被跳过时只有调用头 | 不显示 | 同左（内容只来自调用参数） | 不重复内容 | 原样显示结果文本 |
| 结果文本（确认句、状态句） | 确认句进入调用头（见「调用头」一行），不单独显示 | — | — | 确认句 `Updated todo list: …`，一律保留 | 原样显示结果文本 |
| 错误文本 | — | `[工具执行失败]`，后面是错误文本：有 `error.name` 和 `error.code` 时第一行是 `name: code`（有 `reason` 就追加 ` — reason`），再接宿主正文的每一行；两部分都没有时显示 `（未知错误）` | — | 形式同「并入结果但失败」，在 `[工具结果] todo_write(callId: …)` 之后 | `[工具执行失败]` 和错误文本（沿用通用规则） |

- `todos` 不是数组时退回通用渲染，见 §3.4。
- 调用头在「并入结果且成功」下是宿主确认句，其它情况都是 `N 项`。

## 3. 各情形的渲染

### 3.1 并入结果，成功（一条气泡）

调用头 + 清单。调用头里放的是宿主确认句（去掉首尾空白后），代替「N 项」；内容每条 todo 一行，受 `/show-tools-result` 行数控制（示例的清单共 5 项，默认额度只显示前 3 行）。

并入了结果，plain：

```text
[todo_write] Updated todo list: 3 pending, 1 in progress, 1 completed.
✓ 写测试
● 实现功能
○ 更新文档
...
```

markdown：

`````markdown
**todo_write**(Updated todo list: 3 pending, 1 in progress, 1 completed.)

````text
✓ 写测试
● 实现功能
○ 更新文档
...
````
`````

`/show-tools-result` 的正则不匹配 `todo_write` 时内容不显示，调用头照常，所以并入成功时调用头里的确认句仍然显示。

### 3.2 并入结果，失败

只显示调用头（`N 项`）、`[工具执行失败]` 和错误文本，不显示清单。并入了结果和结果气泡两种情况形式相同。

并入了结果但失败（错误文本为示意），plain：

```text
[todo_write] 5 项
[工具执行失败]
ToolArgsError: TOOL_ARGS
todos[3].content must be a non-empty string
```

markdown：

`````markdown
**todo_write**(5 项)

**工具执行失败**

````text
ToolArgsError: TOOL_ARGS
todos[3].content must be a non-empty string
````
`````

### 3.3 没并入结果（两条气泡）

先发出的气泡显示调用头（带 callId 标注，`N 项`）和清单。结果到达后另起一条气泡，以 `[工具结果] todo_write(callId: …)` 开头，只放确认句，不重复内容。

第一条气泡，plain：

```text
[todo_write(callId: c1)] 5 项
✓ 写测试
● 实现功能
○ 更新文档
...
```

markdown：

`````markdown
**todo_write(callId: c1)**(5 项)

````text
✓ 写测试
● 实现功能
○ 更新文档
...
````
`````

第二条气泡，成功，plain：

```text
[工具结果] todo_write(callId: c1)
Updated todo list: 3 pending, 1 in progress, 1 completed.
```

markdown：

`````markdown
**[工具结果]** todo_write(callId: c1)

`Updated todo list: 3 pending, 1 in progress, 1 completed.`
`````

第二条气泡，失败：形式同 §3.2，把示例第一行的调用头换成 `[工具结果] todo_write(callId: c1)`。没并入结果时第一条气泡已经发出，之后结果失败也不撤回，失败的只有结果气泡。

### 3.4 退回通用渲染的情形

`todos` 不是数组时退回通用渲染，调用和结果都按通用渲染显示：

- 调用：`[todo_write] (参数 JSON 压成一行)`；结果没并入时第一条气泡是 `[todo_write(callId: …)] (参数 JSON)`。
- 结果：原样显示宿主正文，markdown 下放在 ` ```text ` 代码块，受 `/show-tools-result` 的正则、行数和宽度限制；失败结果仍显示 `[工具执行失败]` 和错误文本。
- 结果没并入时的结果气泡：`[工具结果] todo_write(callId: …)` 加原样正文。

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。每个块仍按通用规则各自判断有没有并入结果：定稿发送时已并入结果且成功的 todo_write 块是带确认句的调用头 + 清单；没并入的是带 callId 标注的调用头（`N 项`）+ 清单。
- 调用出现在助手正文块（A）的可吸收期内时，作为一段并入正文块；判断时机是正文块定稿发送那一刻，规则相同。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] …` 块不并入正文块，只参与聚合。
- 示例见 [edit](edit.md) §3.5。

### 3.6 非预期工具调用与非预期未结束工具调用

非预期工具调用（所属 step 或 turn 已结束后才到达的调用，没有结果可以并入）：

- 复用同一渲染：第一行是 `[WARNING：非预期工具调用] todo_write(callId: …) N 项`，下一行起是清单。
- 不受 `/show-*` 正则的影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示；行数仍取 `/show-tools-result` 的行数，行数为 0 时不显示内容；两个宽度配置同样生效。
- markdown 下完全按 plain 原样输出（标签不加粗、不加行内代码，内容不放进代码块），和现有的非预期提示一致。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。
- 触发退回通用渲染的调用（`todos` 不是数组），仍是同一行：`[WARNING：非预期工具调用] todo_write(callId: …) (参数 JSON)`，参数部分按通用渲染处理。

非预期未结束工具调用（一直没等到结果、所属 step 就结束了的调用）：只发一行 `[WARNING：非预期未结束工具调用] todo_write(callId: …)`，不显示内容。

- 带内容的调用气泡如果此前已经发出（工具窗口到期后先发出的情况），这行警告另起一条。
- 调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。
- 这行警告不受 `/show-*` 影响，markdown 下也按 plain 原样显示。

## 4. 预算分配（`/show-*`）

| 开关 | 对 todo_write 生效的部分 | 规则 |
|---|---|---|
| `/show-tools` 正则 | 调用头（含并入成功时放在调用头里的确认句） | 按工具名决定调用头是否显示；调用头不显示时内容和结果都不显示。`/show-tools` 的行数参数对 todo_write 不生效 |
| `/show-tools-result` 正则 | 清单、错误文本、`[工具执行失败]` 标记 | 正则不匹配 `todo_write` 时三者都不显示，调用头照常，所以并入成功时调用头里的确认句仍然显示 |
| `/show-tools-result` 行数 | 清单行、错误文本的总预算 | 默认 3 行；`-1` 不限制；`0` 只显示调用头（和确认句；失败时只剩标记）；超出在末尾加一行 `...` |
| `toolResultsLineWidth`（默认 500） | 清单的每行、错误文本的每行 | 按显示后的整行计算，待办符号计入；超过时保留前 N 个字符并在末尾加 `...`，`...` 不计入 N |
| `argsLineWidth`（默认 150） | 调用头里没有受它限制的短字段 | 调用头里的确认句不截断；`N 项` 是数量 |

- 占行数额度的行：清单行（每条 todo 一行）和错误文本的每一行（含 `name: code — reason` 这一行和 `（未知错误）`）。
- 不占额度的部分：调用头（含确认句）、结果气泡里的确认句、`[工具执行失败]` 标记和 `...` 标记；确认句也不做宽度截断。
- 没并入结果时先发出的气泡，清单同样按这套预算裁剪；之后的结果气泡里确认句不占额度，错误文本占额度。
- 正则不匹配或行数为 0 时，如果结果气泡（失败）只剩 `[工具结果] todo_write(callId: …)` 一行，这一行仍然发出。

## 5. 已知限制

- 与 dsh-tui 的差异：dsh-tui 的专用展示是常驻待办面板；IM 没有面板，映射为调用时一次性列出清单。
- `content` 里的空白折叠为单个空格：多行或含连续空白的 `content` 显示为一行。
- 被跳过的条目不显示，但调用头是 `N 项` 时仍计入 N；并入成功后调用头换成宿主确认句，不再显示 `N 项`。
- 确认句有多行时，调用头只取首行；没并入结果时结果气泡里整段显示。
