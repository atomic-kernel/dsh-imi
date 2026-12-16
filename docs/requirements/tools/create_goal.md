# create_goal

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的三段划分、并入结果的判断、确认句取舍与失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。

## 1. 原始数据

- 调用参数：`{ objective, max_goal_rounds? }`。参数不进入调用头，也不是内容的来源。
- 成功结果：文本是一段 JSON：`{"goal":{"id":…,"revision":…,"objective":…,"phase":…,"roundsStarted":…,"maxGoalRounds":…,"blockedReason":…},"activation":…}`。create_goal 不会返回 `{"goal":null}`。
- 失败结果：目标已存在时宿主返回失败——宿主结果带 `error` 对象（含 `name`、`code`、`reason`），或结果的 `isError` 为 `true`；错误文本由 `error.name`、`error.code`、`reason` 和宿主正文组成。

## 2. 字段映射

| 部分 | 并入结果且成功 | 并入结果但失败 | 没并入结果（第一条气泡） | 结果气泡（第二条） | 退回通用渲染 |
|---|---|---|---|---|---|
| 调用头 | `[create_goal]`，没有短字段；参数 `objective`、`max_goal_rounds` 不进入调用头 | 同左 | `[create_goal(callId: c1)]`（工具名后带 callId 标注） | — | 不变，仍是 `[create_goal]` |
| 内容 | 只来自结果：结果 JSON 里 `goal` 的 `objective` 一行（有换行时按多行显示） | 不显示 | 不显示（内容只来自结果，此时结果还没到） | `goal` 的 `objective` 一行，同样受 `/show-tools-result` 正则和行数控制 | 不解析 JSON，不显示 |
| 结果文本（确认句、状态句） | 没有确认句：JSON 不原样显示，只取 `objective`；`id`、`revision`、`phase`、`roundsStarted`、`maxGoalRounds`、`blockedReason`、`activation` 都不显示 | — | — | — | 结果按通用渲染原样显示宿主正文（JSON 原文），受 `/show-tools-result` 的正则、行数和宽度限制 |
| 错误文本 | — | `[工具执行失败]` 加错误文本（如目标已存在） | — | `[工具执行失败]` 加错误文本 | — |

- 结果 JSON 解析失败或形状不符时（`goal` 不是对象，或 `objective`、`phase` 不是字符串），只有结果退回通用渲染，调用头不变。
- create_goal 收到 `{"goal":null}` 时按形状不符处理。

## 3. 各情形的渲染

判断时机是调用块定稿发送那一刻，看那时有没有并入结果。示例省略每条气泡末尾的 footer。

### 3.1 并入结果，成功（一条气泡）

调用头 + `objective` 一行。`objective` 里有换行时按多行显示并占额度。

plain：

```text
[create_goal]
完成三份文档的校对并提交
```

markdown：

`````markdown
**create_goal**

````text
完成三份文档的校对并提交
````
`````

### 3.2 并入结果，失败

只显示调用头、`[工具执行失败]` 和错误文本，不显示内容。目标已存在时重复创建：

plain：

```text
[create_goal]
[工具执行失败]
GoalError: GOAL_ALREADY_EXISTS
goal "<目标 id>" already exists with phase "active"
```

markdown：

`````markdown
**create_goal**

**工具执行失败**

````text
GoalError: GOAL_ALREADY_EXISTS
goal "<目标 id>" already exists with phase "active"
````
`````

### 3.3 没并入结果（两条气泡）

调用块定稿发送时还没有结果：先发出调用气泡，结果到达后另起一条结果气泡；第一条气泡发出后不撤回。

第一条气泡：只有调用头，没有内容（内容只来自结果）。

plain：

```text
[create_goal(callId: c1)]
```

markdown：

`````markdown
**create_goal(callId: c1)**
`````

第二条气泡，成功：以 `[工具结果] create_goal(callId: c1)` 开头，内容在这里显示，同样受 `/show-tools-result` 的正则和行数控制。

plain：

```text
[工具结果] create_goal(callId: c1)
完成三份文档的校对并提交
```

markdown：

`````markdown
**[工具结果]** create_goal(callId: c1)

````text
完成三份文档的校对并提交
````
`````

第二条气泡，失败：把 3.2 示例第一行的调用头换成 `[工具结果] create_goal(callId: c1)`，其余相同。

plain：

```text
[工具结果] create_goal(callId: c1)
[工具执行失败]
GoalError: GOAL_ALREADY_EXISTS
goal "<目标 id>" already exists with phase "active"
```

markdown：

`````markdown
**[工具结果]** create_goal(callId: c1)

**工具执行失败**

````text
GoalError: GOAL_ALREADY_EXISTS
goal "<目标 id>" already exists with phase "active"
````
`````

### 3.4 退回通用渲染的情形

结果 JSON 解析失败或形状不符（`goal` 不是对象，或 `objective`、`phase` 不是字符串；收到 `{"goal":null}` 也算）时，只有结果退回通用渲染：

- 调用头不变，仍是 `[create_goal]`。
- 结果原样显示宿主正文（JSON 原文），markdown 下放在 ` ```text ` 代码块，受 `/show-tools-result` 的正则、行数和宽度限制。
- 没并入结果时，结果气泡是 `[工具结果] create_goal(callId: c1)` 加原样正文。

plain 示意（收到 `{"goal":null}`）：

```text
[create_goal]
{"goal":null}
```

### 3.5 聚合与并入助手正文

- 开启聚合（`/output-interval > 0`）时，同一次发送里的块与块之间用分隔行连接（plain 用配置的 `separator`，markdown 用 `---`），整条气泡只有一个 footer。create_goal 的调用块、没并入结果时的调用气泡和结果气泡都是其中的块，每个块仍在定稿发送那一刻各自判断有没有并入结果。
- 调用出现在助手正文块（A）的可吸收期内（调用块从出现到定稿发送之前的整段时间）时，作为一段并入 A；判断时机是 A 定稿发送那一刻，规则相同：并入了结果且成功时是调用头 + `objective`；并入了结果但失败时是调用头 + `[工具执行失败]` + 错误文本；没并入结果时只有带 callId 的调用头，没有内容。
- 助手正文与并入的工具段之间有分隔行（plain 用配置的 `separator`，markdown 用 `---`），不取决于是否开启聚合；多个工具段并入同一正文块时，工具段之间也有分隔行。
- 被 `/show-*` 隐藏的段不产生分隔行，分隔行只出现在相邻的两个可见段之间。
- 之后到达的 `[工具结果] create_goal(callId: …)` 块不并入正文块，只参与聚合。

调用并入正文块、且并入了结果，plain：

```text
[思考（共1行）] · 2s
先建一个目标。
〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎
[create_goal]
完成三份文档的校对并提交
```

### 3.6 非预期工具调用与非预期未结束工具调用

- 非预期工具调用（所属 step 或 turn 结束后才到达的调用）没有结果可以并入，复用同一渲染：第一行是 `[WARNING：非预期工具调用] create_goal(callId: c1)`。create_goal 没有结果就没有内容，所以只有这一行。
- 这类提示不受 `/show-*` 正则影响，`/show-tools` 或 `/show-tools-result` 的正则不匹配时照样显示。
- markdown 下完全按 plain 原样输出，不加粗、不加行内代码。
- 结果随后到达时按现有的非预期工具结果提示处理，不产生 `[工具结果]` 气泡。
- 非预期未结束工具调用（一直没等到结果、所属 step 就结束的调用）：只发一行 `[WARNING：非预期未结束工具调用] create_goal(callId: c1)`，不显示内容；不受 `/show-*` 影响，markdown 下也按 plain 原样显示。调用块还没发出时只发这一行；调用气泡此前已经发出时，这行警告另起一条；调用段已并入助手正文块但正文块还没发出时，用这行警告替换正文块里的工具段，随正文块一起发送。

```text
[WARNING：非预期工具调用] create_goal(callId: c1)
```

## 4. 预算分配（`/show-*`）

| 项 | 对 create_goal 的作用 |
|---|---|
| `/show-tools` 正则 | 按工具名决定调用头是否显示；不匹配时调用不可见，内容和结果都不显示（结果气泡也不显示）。行数参数对本工具不生效 |
| `/show-tools-result` 正则 | 按工具名决定内容（`objective` 行）、错误文本和 `[工具执行失败]` 标记是否显示；不匹配时三者都不显示，只剩调用头。没并入结果时，结果气泡只剩 `[工具结果] create_goal(callId: …)` 一行也仍然发出 |
| `/show-tools-result` 行数 | 内容（`objective` 的各行）和错误文本的总预算：默认 3 行，`-1` 不限制，`0` 只显示调用头（失败时只剩 `[工具执行失败]`）；超出时在末尾加一行 `...`。结果气泡里的内容同样按此裁剪 |
| `toolResultsLineWidth`（默认 500） | `objective` 每行、错误文本每行的最大字符数；超出时保留前 N 个字符并在末尾加 `...` |
| `argsLineWidth`（默认 150） | 不生效：调用头没有短字段 |
| 占行数额度的部分 | `objective` 的每一行（先去掉末尾换行再按换行分行；空行保留并占额度）、错误文本的每一行 |
| 不占行数额度的部分 | 调用头、`[工具执行失败]` 标记、`...` 标记 |

## 5. 已知限制

- 只显示 `objective`；结果的 `id`、`revision`、`phase`、`roundsStarted`、`maxGoalRounds`、`blockedReason`、`activation` 和参数 `max_goal_rounds` 都不显示。
- 内容只来自结果：结果到达前第一条气泡只有调用头，看不到目标内容。
- 结果 JSON 解析失败或形状不符（含收到 `{"goal":null}`）时，用户看到的是原始 JSON 文本，而不是目标内容。
- `objective` 默认只显示前 3 行，多行目标会被截掉并以 `...` 结尾。
