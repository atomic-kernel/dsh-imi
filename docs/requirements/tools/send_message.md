# send_message

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

- 调用参数：`{ agent, message }`。
- 成功结果：文本是 `message delivered to agent <agent>`。
- 失败结果：宿主结果带 `error` 对象（含 `name`、`code`、`reason`），或结果的 `isError` 为 `true`；错误文本由 `error.name`、`error.code`、`reason` 和宿主正文组成。

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | 参数 `agent`：`[send_message] <agent>`；`agent` 去掉首尾空白后为空时只有 `[send_message]` | 同左 | 同左，工具名后带 callId 标注：`[send_message(callId: c1)] researcher` | — | `agent` 不是字符串时：`[send_message] (参数 JSON 压成一行)` |
| 内容 | 参数 `message` 按行显示，放在调用头后面 | 不显示 | 参数 `message` 按行显示，与并入时相同 | 不重复 | —（`message` 不再按行显示，只出现在参数 JSON 里） |
| 结果文本（确认句、状态句） | `message delivered to agent <agent>` 只由调用头里已有的名字拼成，并入时省略 | — | —（结果还没到） | `message delivered to agent <agent>`，一律保留 | 宿主正文原样显示，受 `/show-tools-result` 的正则、行数和宽度限制 |
| 错误文本 | — | `[工具执行失败]` 加错误文本 | — | `[工具执行失败]` 加错误文本 | 失败仍显示 `[工具执行失败]` 和错误文本 |

- `message` 不是字符串或为空时没有内容，只有调用头；「为空」指去掉末尾换行后没有任何字符。
- `agent` 为空字符串时只是调用头没有短字段（`[send_message]`），不退回通用渲染；只有 `agent` 不是字符串时才退回通用渲染。

## 3. 各情形的渲染

判断时机是调用块定稿发送那一刻，看那时有没有并入结果。示例省略每条气泡末尾的 footer。

### 3.1 并入结果，成功（一条气泡）

调用头 + `message` 行；确认句 `message delivered to agent <agent>` 并入时省略。示例的 `message` 共 2 行，在默认额度内。

plain：

```text
[send_message] researcher
请继续，重点看折叠逻辑
明天中午前给我结论
```

markdown：

`````markdown
**send_message**(`researcher`)

````text
请继续，重点看折叠逻辑
明天中午前给我结论
````
`````

### 3.2 并入结果，失败

只显示调用头、`[工具执行失败]` 和错误文本，不显示 `message`。错误文本为示意：宿主同时给了 `error.name` 和 `error.code` 时第一行是 `name: code`（有 `reason` 就追加 ` — reason`），后面接宿主正文的每一行。

plain：

```text
[send_message] researcher
[工具执行失败]
<name>: <code> — <reason>
<宿主正文的每一行>
```

markdown：

`````markdown
**send_message**(`researcher`)

**工具执行失败**

````text
<name>: <code> — <reason>
<宿主正文的每一行>
````
`````

### 3.3 没并入结果（两条气泡）

结果较慢，调用块定稿发送时还没有结果：先发出调用气泡，结果到达后另起一条结果气泡；第一条气泡发出后不撤回。

第一条气泡：调用头带 callId 标注，内容与并入时相同。

plain：

```text
[send_message(callId: c1)] researcher
请继续，重点看折叠逻辑
明天中午前给我结论
```

markdown：

`````markdown
**send_message(callId: c1)**(`researcher`)

````text
请继续，重点看折叠逻辑
明天中午前给我结论
````
`````

第二条气泡，成功：以 `[工具结果] send_message(callId: c1)` 开头，只放确认句，不重复内容。

plain：

```text
[工具结果] send_message(callId: c1)
message delivered to agent researcher
```

markdown：

`````markdown
**[工具结果]** send_message(callId: c1)

`message delivered to agent researcher`
`````

第二条气泡，失败：把 3.2 示例第一行的调用头换成 `[工具结果] send_message(callId: c1)`，其余相同。

plain：

```text
[工具结果] send_message(callId: c1)
[工具执行失败]
<name>: <code> — <reason>
<宿主正文的每一行>
```

markdown：

`````markdown
**[工具结果]** send_message(callId: c1)

**工具执行失败**

````text
<name>: <code> — <reason>
<宿主正文的每一行>
````
`````

### 3.4 退回通用渲染的情形

`agent` 不是字符串时退回通用渲染，调用和结果都按通用方式显示：

- 调用头：`[send_message] (参数 JSON 压成一行)`，`message` 不再按行显示，只能在参数 JSON 里看到。
- 成功结果：宿主正文原样显示（markdown 下放在 ` ```text ` 代码块），受 `/show-tools-result` 的正则、行数和宽度限制。
- 失败结果：仍显示 `[工具执行失败]` 和错误文本。
- 没并入结果时：第一条气泡是 `[send_message(callId: c1)] (参数 JSON)`，结果气泡是 `[工具结果] send_message(callId: c1)` 加原样正文。

plain 示意（`agent` 不是字符串）：

```text
[send_message] ({"agent":null,"message":"请继续，重点看折叠逻辑"})
```

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块与块之间用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。send_message 的调用块、没并入结果时的调用气泡和结果气泡都是其中的块，每个块仍在定稿发送那一刻各自判断有没有并入结果。
- 调用出现在助手正文块（A）的可吸收期内（调用块从出现到定稿发送之前的整段时间）时，作为一段并入 A；判断时机是 A 定稿发送那一刻，规则相同：并入了结果且成功时是调用头 + `message` 行；并入了结果但失败时是调用头 + `[工具执行失败]` + 错误文本；没并入结果时是带 callId 的调用头 + `message` 行。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] send_message(callId: …)` 块不并入正文块，只参与聚合。

调用并入正文块、且并入了结果，plain：

```text
[思考（共1行）] · 2s
让 researcher 继续看折叠逻辑。
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[send_message] researcher
请继续，重点看折叠逻辑
明天中午前给我结论
```

### 3.6 非预期工具调用与非预期未结束工具调用

- 非预期工具调用（所属 step 或 turn 结束后才到达的调用）没有结果可以并入，复用同一渲染：第一行是 `[WARNING：非预期工具调用] send_message(callId: c1) <agent>`，下一行起是 `message` 行。
- 这类提示不受 `/show-*` 正则影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示；行数仍取 `/show-tools-result` 的行数，行数为 0 时不显示内容；`argsLineWidth`、`toolResultsLineWidth` 同样生效。
- markdown 下完全按 plain 原样输出：标签不加粗，名字不加行内代码，内容不放进代码块。
- 触发退回通用渲染的调用（`agent` 不是字符串）仍是同一行：`[WARNING：非预期工具调用] send_message(callId: c1) (参数 JSON)`，参数部分按通用渲染处理。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。
- 非预期未结束工具调用（一直没等到结果、所属 step 就结束的调用）：只发一行 `[WARNING：非预期未结束工具调用] send_message(callId: c1)`，不显示内容；不受 `/show-*` 影响，markdown 下也按 plain 原样显示。调用块还没发出时只发这一行；带内容的调用气泡此前已经发出时，这行警告另起一条；调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。

```text
[WARNING：非预期工具调用] send_message(callId: c1) researcher
请继续，重点看折叠逻辑
明天中午前给我结论
```

## 4. 预算分配（`/show-*`）

| 项 | 对 send_message 的作用 |
|---|---|
| `/show-tools` 正则 | 按工具名决定调用头是否显示；不匹配时调用不可见，`message` 和结果都不显示（结果气泡也不显示）。行数参数对本工具不生效 |
| `/show-tools-result` 正则 | 按工具名决定内容（`message` 行）、错误文本和 `[工具执行失败]` 标记是否显示；不匹配时三者都不显示，只剩调用头。保留的确认句 `message delivered to agent <agent>` 不受正则控制，调用可见时就显示。没并入结果时，结果气泡只剩 `[工具结果] send_message(callId: …)` 一行也仍然发出 |
| `/show-tools-result` 行数 | 内容（`message` 行）和错误文本的总预算：默认 3 行，`-1` 不限制，`0` 只显示调用头和保留的确认句（失败时只剩 `[工具执行失败]`）；超出时在末尾加一行 `...`。没并入结果时先发出的气泡同样按此裁剪 |
| `toolResultsLineWidth`（默认 500） | `message` 每行、错误文本每行的最大字符数；超出时保留前 N 个字符并在末尾加 `...` |
| `argsLineWidth`（默认 150） | 调用头里的 `agent`：超过时保留前 N 个字符再加 `...` |
| 占行数额度的部分 | `message` 的每一行（先去掉末尾换行再按换行分行；空行保留并占额度）、错误文本的每一行 |
| 不占行数额度的部分 | 调用头、保留的确认句 `message delivered to agent <agent>`、`[工具执行失败]` 标记、`...` 标记；确认句也不做宽度截断 |

## 5. 已知限制

- `agent` 不是字符串时整条调用退回通用渲染：`message` 不再按行显示，只能在参数 JSON 里看到。
- `agent` 为空字符串时调用头只有 `[send_message]`，从调用头看不出消息发给了谁。
- 确认句并入时省略，并入结果的成功气泡里没有「已送达」之类的字样。
