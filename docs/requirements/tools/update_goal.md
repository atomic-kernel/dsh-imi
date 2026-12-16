# update_goal

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

- 调用参数：`{ goal_id, revision, action, objective?, max_goal_rounds?, blocked_reason? }`。只有 `action` 进入调用头；参数 `objective` 不是内容的来源。
- 成功结果：文本是一段 JSON：`{"goal":{"id":…,"revision":…,"objective":…,"phase":…,"roundsStarted":…,"maxGoalRounds":…,"blockedReason":…},"activation":…}`；goal 不存在时是 `{"goal":null}`。
- 失败结果：宿主结果带 `error` 对象（含 `name`、`code`、`reason`），或结果的 `isError` 为 `true`；错误文本由 `error.name`、`error.code`、`reason` 和宿主正文组成。`{"goal":null}` 不是失败。

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | 参数 `action`：`[update_goal] <action>`，如 `[update_goal] pause`；`action` 不是字符串或去掉首尾空白后为空时只有 `[update_goal]`。其它参数不进入调用头 | 同左 | 同左，工具名后带 callId 标注：`[update_goal(callId: c1)] pause` | — | 不变 |
| 内容 | 只来自结果：`<phase> · <objective>` 一行；`objective` 里有换行时按多行显示，`<phase> · ` 只加在第一行前面 | 不显示 | 不显示（内容只来自结果，此时结果还没到） | `<phase> · <objective>` 一行，同样受 `/show-tools-result` 正则和行数控制 | 不解析 JSON，不显示 |
| 结果文本（确认句、状态句） | 正常结果没有确认句：JSON 不原样显示，`blockedReason` 等其它字段都不显示。结果为 `{"goal":null}` 时显示状态句 `[错误] goal 不存在。`，不显示内容 | — | — | 正常结果没有结果文本；`{"goal":null}` 时在 `[工具结果] update_goal(callId: …)` 后放 `[错误] goal 不存在。` | 结果按通用渲染原样显示宿主正文（JSON 原文），受 `/show-tools-result` 的正则、行数和宽度限制 |
| 错误文本 | — | `[工具执行失败]` 加错误文本 | — | `[工具执行失败]` 加错误文本 | — |

- 结果 JSON 解析失败或形状不符时（`goal` 不是对象，或 `objective`、`phase` 不是字符串），只有结果退回通用渲染，调用头不变。`goal` 为 `null` 不算形状不符，按状态句 `[错误] goal 不存在。` 处理。

## 3. 各情形的渲染

判断时机是调用块定稿发送那一刻，看那时有没有并入结果。示例省略每条气泡末尾的 footer。

### 3.1 并入结果，成功（一条气泡）

调用头 + `<phase> · <objective>` 一行。markdown 下调用头里的 `action` 用行内代码。

plain：

```text
[update_goal] pause
paused · 完成三份文档的校对并提交
```

markdown：

`````markdown
**update_goal**(`pause`)

````text
paused · 完成三份文档的校对并提交
````
`````

结果为 `{"goal":null}`（goal 不存在）时：只显示调用头和状态句 `[错误] goal 不存在。`，不显示内容。这一行不受 `/show-tools-result` 正则控制，markdown 下按单行状态句用行内代码。

plain：

```text
[update_goal] resume
[错误] goal 不存在。
```

markdown：

`````markdown
**update_goal**(`resume`)

`[错误] goal 不存在。`
`````

### 3.2 并入结果，失败

只显示调用头、`[工具执行失败]` 和错误文本，不显示内容。错误文本为示意：宿主同时给了 `error.name` 和 `error.code` 时第一行是 `name: code`（有 `reason` 就追加 ` — reason`），后面接宿主正文的每一行。

plain：

```text
[update_goal] pause
[工具执行失败]
<name>: <code> — <reason>
<宿主正文的每一行>
```

markdown：

`````markdown
**update_goal**(`pause`)

**工具执行失败**

````text
<name>: <code> — <reason>
<宿主正文的每一行>
````
`````

### 3.3 没并入结果（两条气泡）

调用块定稿发送时还没有结果：先发出调用气泡，结果到达后另起一条结果气泡；第一条气泡发出后不撤回。

第一条气泡：只有调用头，没有内容（内容只来自结果）。

plain：

```text
[update_goal(callId: c1)] pause
```

markdown：

`````markdown
**update_goal(callId: c1)**(`pause`)
`````

第二条气泡，成功：以 `[工具结果] update_goal(callId: c1)` 开头，内容在这里显示，同样受 `/show-tools-result` 的正则和行数控制。

plain：

```text
[工具结果] update_goal(callId: c1)
paused · 完成三份文档的校对并提交
```

markdown：

`````markdown
**[工具结果]** update_goal(callId: c1)

````text
paused · 完成三份文档的校对并提交
````
`````

第二条气泡，goal 不存在（结果为 `{"goal":null}`）：`[错误] goal 不存在。` 放在结果气泡的调用头后面。

plain：

```text
[工具结果] update_goal(callId: c1)
[错误] goal 不存在。
```

markdown：

`````markdown
**[工具结果]** update_goal(callId: c1)

`[错误] goal 不存在。`
`````

第二条气泡，失败：把 3.2 示例第一行的调用头换成 `[工具结果] update_goal(callId: c1)`，其余相同。

plain：

```text
[工具结果] update_goal(callId: c1)
[工具执行失败]
<name>: <code> — <reason>
<宿主正文的每一行>
```

markdown：

`````markdown
**[工具结果]** update_goal(callId: c1)

**工具执行失败**

````text
<name>: <code> — <reason>
<宿主正文的每一行>
````
`````

### 3.4 退回通用渲染的情形

结果 JSON 解析失败或形状不符（`goal` 不是对象，或 `objective`、`phase` 不是字符串）时，只有结果退回通用渲染：

- 调用头不变，仍是 `[update_goal] <action>`（或 `[update_goal]`）。
- 结果原样显示宿主正文（JSON 原文），markdown 下放在 ` ```text ` 代码块，受 `/show-tools-result` 的正则、行数和宽度限制。
- 没并入结果时，结果气泡是 `[工具结果] update_goal(callId: c1)` 加原样正文。

`{"goal":null}` 不属于这种情况，按 3.1 的状态句显示。

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块与块之间用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。update_goal 的调用块、没并入结果时的调用气泡和结果气泡都是其中的块，每个块仍在定稿发送那一刻各自判断有没有并入结果。
- 调用出现在助手正文块（A）的可吸收期内（调用块从出现到定稿发送之前的整段时间）时，作为一段并入 A；判断时机是 A 定稿发送那一刻，规则相同：并入了结果且成功时是调用头 + `<phase> · <objective>`（结果为 `{"goal":null}` 时只有调用头 + `[错误] goal 不存在。`）；并入了结果但失败时是调用头 + `[工具执行失败]` + 错误文本；没并入结果时只有带 callId 的调用头，没有内容。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] update_goal(callId: …)` 块不并入正文块，只参与聚合。

调用并入正文块、且并入了结果，plain：

```text
[思考（共1行）] · 2s
先把目标暂停。
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[update_goal] pause
paused · 完成三份文档的校对并提交
```

### 3.6 非预期工具调用与非预期未结束工具调用

- 非预期工具调用（所属 step 或 turn 结束后才到达的调用）没有结果可以并入，复用同一渲染：第一行是 `[WARNING：非预期工具调用] update_goal(callId: c1) <action>`（`action` 规则同调用头）。update_goal 没有结果就没有内容，所以只有这一行。
- 这类提示不受 `/show-*` 正则影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示。
- `argsLineWidth` 对这一行里的 `action` 同样生效；没有内容，行数和 `toolResultsLineWidth` 不起作用。
- markdown 下完全按 plain 原样输出，不加粗、不加行内代码。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。
- 非预期未结束工具调用（一直没等到结果、所属 step 就结束的调用）：只发一行 `[WARNING：非预期未结束工具调用] update_goal(callId: c1)`，不显示内容；不受 `/show-*` 影响，markdown 下也按 plain 原样显示。调用块还没发出时只发这一行；调用气泡此前已经发出时，这行警告另起一条；调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。

```text
[WARNING：非预期工具调用] update_goal(callId: c1) pause
```

## 4. 预算分配（`/show-*`）

| 项 | 对 update_goal 的作用 |
|---|---|
| `/show-tools` 正则 | 按工具名决定调用头是否显示；不匹配时调用不可见，内容和结果都不显示（结果气泡、`[错误] goal 不存在。` 也不显示）。行数参数对本工具不生效 |
| `/show-tools-result` 正则 | 按工具名决定内容（`<phase> · <objective>` 行）、错误文本和 `[工具执行失败]` 标记是否显示；不匹配时三者都不显示，只剩调用头。`[错误] goal 不存在。` 不受正则控制，调用可见时就显示。没并入结果时，结果气泡只剩 `[工具结果] update_goal(callId: …)` 一行也仍然发出 |
| `/show-tools-result` 行数 | 内容（`<phase> · <objective>` 的各行）和错误文本的总预算：默认 3 行，`-1` 不限制，`0` 只显示调用头（失败时只剩 `[工具执行失败]`）；超出时在末尾加一行 `...`。结果气泡里的内容同样按此裁剪；`[错误] goal 不存在。` 不占额度 |
| `toolResultsLineWidth`（默认 500） | 内容每行（第一行连同 `<phase> · ` 前缀一起计算）、错误文本每行的最大字符数；超出时保留前 N 个字符并在末尾加 `...`。`[错误] goal 不存在。` 不做宽度截断 |
| `argsLineWidth`（默认 150） | 调用头里的 `action`：超过时保留前 N 个字符再加 `...` |
| 占行数额度的部分 | 内容 `<phase> · <objective>` 的每一行（`objective` 先去掉末尾换行再按换行分行，空行保留并占额度；第一行连同 `<phase> · ` 前缀算一行）、错误文本的每一行 |
| 不占行数额度的部分 | 调用头、状态句 `[错误] goal 不存在。`、`[工具执行失败]` 标记、`...` 标记 |

## 5. 已知限制

- 只显示 `phase` 和 `objective`；`blockedReason` 不显示，目标被标记为 blocked 时在气泡里看不到原因。参数 `goal_id`、`revision`、`objective`、`max_goal_rounds`、`blocked_reason` 也都不显示。
- 内容只来自结果：结果到达前第一条气泡只有调用头，看不到目标内容。
- 结果为 `{"goal":null}` 时只显示 `[错误] goal 不存在。`，不显示内容。
- 结果 JSON 解析失败或形状不符时，用户看到的是原始 JSON 文本，而不是目标内容。
