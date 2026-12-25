# `/trees` 改名、markdown 代码块与编号从 0 起（实现设计）

> 已被部分取代：切口算法（§1/§5.2 相关表述）与「a 行预览 `（无正文）`」以
> [fork-api-and-tree-cuts](fork-api-and-tree-cuts.md) 为准（分支创建改走宿主分叉接口、
> u/a 行切口重写、a 行无正文时预览工具摘要）；本文的编号/窗口/代码块设计仍有效。
> 状态：已评审、已开发（评审结论见 §8，修订记录见 §10），含 §10 的修订（范围与有效范围没有交集时报错）。
> 已通过 `npm run build`、`npm test`（2119 / 2118 pass / 1 skip）与 `npm run test:l4`
> （真实 DSH 0.3.0-rc.2，124 / 124）。
> 行为依据：[commands-and-config](../requirements/commands-and-config.md) §1（编号从 0 起、数字参数分两类、
> 范围参数规则、命令回复的 markdown 例外、已删除命令）与 §3 的 `/resume`、`/sessions`、`/rewind`、
> `/trees`、`/tree`；[window-and-sessions](../requirements/window-and-sessions.md) §4、§5、§5.5；
> 对照表 [definitions](../requirements/definitions.md)。
> 取代：[sessions-name-window](sessions-name-window.md) 中“序号 1 起”和 `/sessions` 参数规则的部分；
> 该文的名称回退链、`sortedSessions`、先裁剪后消化仍然有效。
> 本设计遵守仓库 [AGENTS.md](../../AGENTS.md) 三条设计原则。

## 1. 范围与不动项

**范围**

- A. `/tree-list` 改名 `/trees`，不保留旧名。
- B. markdown 模式下，`/trees` 的整棵树（含首行标题）放进一个 `text` 代码块发送。
- C. 编号从 0 起（`/sessions` 序号、`/trees` 行号、`/rewind` 列表序号），并按需求调整
  `/trees`、`/sessions` 的参数规则。
- C 的补充（源码审核意见）：自然数的写法可以带 `+` 号，`/show-*` 的行数与宽度参数同样接受
  可省略的 `+`（只改三个解析函数的正则）。

**不动项**

| 不动 | 说明 |
|---|---|
| 树的构建与渲染规则 | 行集合、缝合、DFS 顺序、缩进、分支头、`· 当前`、`◀`、预览口径都不变，只是行号减 1 |
| `/rewind`、`/tree` 的回退语义 | 切口算法、分支创建、回执与输入框编辑气泡不变 |
| `/sessions` 的排序、名称回退链、行格式 | 只改编号起点和窗口规则 |
| 其它命令回复的 markdown 处理 | `/help`、`/sessions`、`/rewind` 列表等仍按空行分段；代码块只作用于 `/trees` 的树文本 |
| `/resume` 的序号/id 分流 | 只按形状分流：`/^\+?\d+$/` 是序号（`+1` 与 `1` 相同），其余按 id 处理 |
| 别名、兼容层、配置开关 | 不加。`/tree-list` 不再有 handler，走普通文本（running 时插话，空闲时 followup） |
| 内部标识 | `treeList`、`TreeWindowSpec`、`resolveTreeWindow`、`renderTreeText` 不改名，避免无谓改动；只有拼出旧命令名的文案常量改名（§5.6） |
| backends | 零改动。命令目录是静态数据合同，`/` 联想自动跟随 |
| `src/input/slash.ts` 顶部 | 文件头注释、`SLASH`、`parseSlash` 是另一位设计者已完成的改动，本设计不改这些行，只在导入区新增一行 `import type { TreeWindowSpec }`；其余改动从 `DEFAULT_SESSIONS_COUNT` 起到文件末尾，中间的 `parseShowRule`、`parseShowThinking`、`parseLineLimit`、`parseOutputInterval` 不动 |

## 2. 规格引用

| 项 | 规格（需求已定稿） |
|---|---|
| 编号 | `/sessions` 序号、`/trees` 行号、`/rewind` 列表序号都从 0 起；`/resume <序号>`、`/tree <行号>`、`/rewind <序号>` 用对应输出里的编号 |
| 自然数 | `0`、`1`、`2`…；`-1` 是特殊值，表示无穷大。编号类参数（`/resume`、`/tree`、`/rewind`）只接受自然数，不接受 `-1` |
| 相对数字 | 任意整数，正负号可省略；`-1` 是普通数字。只有 `/trees <起> <止>` |
| 范围参数 | `<起> <止>`、`<开始> <结束>` 都按原值要求后者不小于前者（`-1` 视为无穷大），不满足回用法错误，不自动互换。满足后，范围与当前有效范围有交集时两端各自收拢到有效范围内；完全没有交集时（起点在末尾之后，或终点在开头之前）回 `参数错误，无可显示内容，当前有效<对象>编号为0-<N-1>。`，不显示任何行（`/sessions` 的 `<对象>` 是 `sessions`，`/trees` 是 `树行`）。`-1` 一律按无穷大处理，只适合用作 `<结束>`、`<止>` |
| `/trees` | 无参 = 当前行上下各 10 行（= `-10 10`）。`abs <起> <止>` 是输出里的行号（可带 `+`，`-1` = 到结尾）。`<起> <止>` 是相对当前行的偏移。参数不是 0 个或 2 个（`abs` 后恰好 2 个）、不是整数、`abs` 参数不是自然数或 `-1`、`止 < 起`，都回 `用法：/trees \| /trees abs <起> <止> \| /trees <起> <止>`。树没有任何行时不报参数错误，只输出首行和根会话行 |
| `/sessions` | 无参 = 最近 10 个。`<数量>` 是自然数或 `-1`，`0` 列出 0 个。`<开始> <结束>` 是编号或 `-1`，规则同 `/trees abs`。有交集时收拢到实际数量；没有任何会话或 `<数量>` 为 `0` 时回 `没有可恢复的会话。`，不报参数错误 |
| markdown | `/trees` 的树文本在 markdown 下整体放进一个 `text` 代码块，保留换行和缩进，不用空行分段；plain 模式原样发送 |
| 用法文案 | `/tree`：`用法：/tree <行号>；用 /trees 查看树。`；`/rewind` 列表满 10 条：`更早的消息用 /trees。` |

## 3. 决策表

| # | 问题 | 决策 | 理由 |
|---|---|---|---|
| 1 | `/trees` 的用法错误何时判定 | 全部在参数解析阶段（`parseTreeWindowSpec` 回 `null`）；`resolveTreeWindow` 只在范围与树没有交集时回 `null`（第 11 条） | “`止 ≥ 起`”按原值比较，不需要当前行和总行数。现状 `/tree-list abs 3 2` 要先把整个家族的日志读完才回用法错误；前移后 handler 少一个分支，也不白读 |
| 2 | `-1`（无穷大）的内部表示 | 解析时映射成 `Infinity` | 下游只剩普通数值比较和 `Math.min`，不必在多处特判 `-1` |
| 3 | 窗口的形状 | `/sessions` 的 `SessionsWindow` 和 `/trees` 的行窗口统一为 0 起的闭区间 `{ start, end }`，端点可以是 `Infinity` | 和需求措辞（闭区间、`-1` = 到结尾）一一对应。原半开 `{ from, to }` 不便表达以无穷大为端点的闭区间 |
| 4 | 两端收拢 | 提取纯函数 `clampRange(start, end, length)`，`resolveTreeWindow` 与 `listSessions` 共用；长度为 0 或 `end < start` 时返回空区间 `{ start: 0, end: -1 }`；与有效范围没有交集时返回 `null`（第 11 条） | “低于开头取开头，高于结尾取结尾”在两条命令里是同一条规则。`/sessions 0` 解析出的就是空区间 `[0, -1]`，必须原样保持为空，否则会被收拢成第 0 个会话 |
| 5 | 数字 token 解析 | `slash.ts` 提供三个小函数：`parseIntegerToken`（任意整数）、`parseNaturalToken`（自然数，`-1` → `Infinity`）、`parseIndexToken`（编号类，不接受 `-1`）；前两个模块内私有，只有 `parseIndexToken` 导出 | 需求把数字参数分成两类；“自然数或 `-1`”被 `/sessions` 和 `/trees abs` 共用，“编号”被 `/rewind` 和 `/tree` 共用。模块外没有用到前两个函数，所以不导出（源码审核意见） |
| 6 | `parseTreeWindowSpec` 放哪 | 从 `family.ts` 挪到 `slash.ts`；`TreeWindowSpec` 类型留在 `family.ts`，`slash.ts` 顶部用 `import type` 引用 | 解析要用到第 5 条的 token 助手，而 `family.ts` 不能 import input 层。挪到 input 层后和 `parseSessionsWindow` 同文件，与 sessions 设计“参数语法全部收敛在 input 层”一致 |
| 7 | `+` 号 | 所有自然数和相对数字的位置都接受可省略的 `+`：`/sessions +3 +7`、`/tree +3`、`/rewind +3`、`/resume +1`，以及 `/show-*` 的行数与宽度（`/show-tools foo +5`、`/show-thinking on +5 +80`、`/show-compact-summary +3`）都合法（lead 评审与源码审核时拍板，需求已同步） | 一套 token 规则，不必为个别命令写拒绝逻辑 |
| 8 | `-0` | `/trees -0 5` 合法，等于 `/trees 0 5` | 相对数字是任意整数，`-0` 就是 0。旧版拒绝 `-0` 是因为符号表示方向，现在没有这层含义 |
| 9 | 代码块加在哪 | `reply` 增加 `fence` 选项，handler 只写 `reply(text, { fence: true })` | markdown 成形（段落化）本来就集中在 `reply`。命令层不必知道 markdown 模式，也不用再写一份 `isMarkdown()` |
| 10 | `treeList(spec)` 的 `spec` | 去掉，改为 `treeList()` | 现状 `spec` 传入后没有使用。解析挪到 input 层后，controller 不再需要认识 `TreeWindowSpec` |
| 11 | 范围与有效范围没有交集 | `clampRange` 返回 `null`；`/trees` 由 handler 回 `参数错误，无可显示内容，当前有效树行编号为0-<N-1>。`，`/sessions` 由 `listSessions` 回结果码 `out-of-range`（带会话总数）、命令层映射成同款文案（对象是 `sessions`）。没有任何会话、`/sessions 0`、树没有任何行这三种情况仍是空窗口，走原有回复 | 用户否决了“完全越界显示最后一项”。用 `null` 是因为只有两个调用方，不需要带名字的标签；`/sessions` 需要明确的结果码，因为 `items` 为空已经表示“没有可恢复的会话”。`-1` 作起点时是无穷大，`/sessions -1 -1`、`/trees abs -1 -1` 也属于没有交集 |

## 4. 数据流

```text
/trees <args>
  → parseTreeWindowSpec(raw)                     input 层；null → 回用法错误，不读日志
  → session.treeList()                           只加载家族树模型，不认识行址
        family-too-large / no-session / error → 各自文案（普通回复，不进代码块）
  → resolveTreeWindow(spec, tree.currentLine, tree.totalRows)     family.ts 纯函数
        abs：行号直接判断交集、收拢；rel / none：当前行 + 偏移后再判断（clampRange）
        null（与树没有交集）→ 回“参数错误，无可显示内容，当前有效树行编号为0-<N-1>。”
  → renderTreeText(tree, window, TREE_LABELS)
  → reply(text, { fence: true })                 markdown → text 代码块；plain → 原样

/sessions <args>
  → parseSessionsWindow(raw.trim())              { start, end }，0 起闭区间，Infinity = 到结尾
        null → 回用法错误，不调 controller
  → session.listSessions(window)
        sortedSessions() → clampRange(start, end, n)
              null（与会话编号没有交集）→ { code: 'out-of-range', count: n } → 回“参数错误，…sessions编号为0-<n-1>。”
              窗口 → slice(start, end + 1) → 逐行消化名称；行的 index = start + i
  → reply(sessionsText(res))                     markdown 下仍按空行分段

/rewind <n>、/tree <n>
  → parseIndexToken(arg)                         0 起的编号；null（含 -1）→ 回用法错误
  → session.rewind(n) / session.treeRewind(n)    直接按下标取第 n 项
```

## 5. 逐文件改动

### 5.1 `src/input/slash.ts`

改动范围：在导入区新增一行 `import type { TreeWindowSpec } from '../session/family.js'`；
`parseShowRule`、`parseShowThinking`、`parseLineLimit` 各改一处正则（见第 (5) 条）；
以及从 `DEFAULT_SESSIONS_COUNT` 起到文件末尾。文件头注释、`SLASH`、`parseSlash`、
`parseOutputInterval` 不动。

**(1) `parseIntegerToken`**：保持模块私有，正则接受可省略的 `+`，加 `-0` 归一。

```ts
/**
 * 整数 token（相对数字：任意整数，正负号可省略）：/^[+-]?\d+$/ 且是安全整数。
 * 超大数归用法错误，避免失真；`-0` 归一为 0。其余回 null。
 */
function parseIntegerToken(token: string): number | null {
  if (!/^[+-]?\d+$/u.test(token)) return null
  const value = Number(token)
  return Number.isSafeInteger(value) ? (value === 0 ? 0 : value) : null
}
```

**(2) 新增模块私有的 `parseNaturalToken` 和导出的 `parseIndexToken`**（`parseIndexToken` 供
`commands.ts` 的 `/rewind`、`/tree` 使用）：

```ts
/**
 * 自然数 token（编号、数量、绝对位置）：`0`、`1`、`2`…（可带 `+` 号）；`-1` 是特殊值（无穷大），
 * 解析为 Infinity。
 * 其余（-1 以外的负数、非整数、超大数）回 null。
 */
function parseNaturalToken(token: string): number | null {
  if (token === '-1') return Infinity
  if (!/^\+?\d+$/u.test(token)) return null
  const value = Number(token)
  return Number.isSafeInteger(value) ? value : null
}

/** 编号类参数（/rewind、/tree 的序号/行号）：只接受自然数，不接受表示无穷大的 -1；其余回 null。 */
export function parseIndexToken(token: string): number | null {
  const value = parseNaturalToken(token)
  return value === Infinity ? null : value
}
```

**(3) `parseSessionsWindow`**：改为返回 0 起闭区间。

```ts
/**
 * /sessions 参数（args 已 trim），返回 0 起的闭区间编号窗口（Infinity = 到结尾）：
 * 空 → [0, 9]；单参 <数量>（自然数，-1 = 全部）→ [0, 数量 - 1]，0 是空窗口；
 * 双参 <开始> <结束>（编号或 -1，按原值要求 结束 ≥ 开始，-1 视为无穷大）→ [开始, 结束]。
 * 其余（超过两个 token、非整数、-1 以外的负数、结束 < 开始）回 null（用法错误）。
 */
export function parseSessionsWindow(args: string): SessionsWindow | null {
  const tokens = args.split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { start: 0, end: DEFAULT_SESSIONS_COUNT - 1 }
  if (tokens.length === 1) {
    const count = parseNaturalToken(tokens[0]!)
    return count === null ? null : { start: 0, end: count - 1 }
  }
  if (tokens.length === 2) {
    const start = parseNaturalToken(tokens[0]!)
    const end = parseNaturalToken(tokens[1]!)
    if (start === null || end === null || end < start) return null
    return { start, end }
  }
  return null
}
```

`Infinity - 1` 仍是 `Infinity`，所以 `-1` 不需要单独分支。`00` 是整数 0，`/sessions 00 3` 等于 `/sessions 0 3`。

**(4) 新增 `parseTreeWindowSpec`**（从 `family.ts` 挪来并重写）：

```ts
/**
 * /trees 参数：空 → none（当前行上下各 10 行）；`abs <起> <止>` → 输出里的行号（自然数，-1 = 无穷大）；
 * `<起> <止>` → 相对当前行的偏移（任意整数）。正负号可省略，`+5` 与 `5` 相同。
 * 带参数的两种写法都按原值要求 止 ≥ 起（abs 的 -1 视为无穷大），否则回 null（用法错误，不自动互换）。
 * token 不是 0 个或 2 个（abs 后必须恰好 2 个）、不是整数，同样回 null。
 */
export function parseTreeWindowSpec(args: string): TreeWindowSpec | null {
  const tokens = args.split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { mode: 'none' }
  const abs = tokens[0] === 'abs'
  const operands = abs ? tokens.slice(1) : tokens
  if (operands.length !== 2) return null
  const parse = abs ? parseNaturalToken : parseIntegerToken
  const from = parse(operands[0]!)
  const to = parse(operands[1]!)
  if (from === null || to === null || to < from) return null
  return { mode: abs ? 'abs' : 'rel', from, to }
}
```

`const parse = abs ? parseNaturalToken : parseIntegerToken` 两个函数签名相同，按模式选一个；
`from`、`to` 判过 `null` 之后，最后一个条件就是“`止 ≥ 起`”的原值比较。

**(5) `/show-*` 的三个解析函数接受 `+` 号**（源码审核意见）：

- `parseShowRule`：行数捕获组 `(-?\d+)` 改为 `([+-]?\d+)`。
- `parseShowThinking`：行数、宽度两个捕获组都改为 `([+-]?\d+)`。
- `parseLineLimit`：`^(-?\d+)$` 改为 `^([+-]?\d+)$`。

`Number('+5')` 得到 5，其余守卫（安全整数、`>= -1`、宽度 `>= MIN_WIDTH`）不变，负数照样被拒绝。
这三个函数不并入 `parseNaturalToken`：这里的 `-1` 表示“不限制”，不是无穷大，映射不同。

### 5.2 `src/session/family.ts`

**(1) 类型与注释**：

- `TreeWindowSpec` 改为两端都是数字，两种带参模式合成一个变体：

  ```ts
  /**
   * /trees 行址（input 层 parseTreeWindowSpec 产出）：none = 当前行上下各 10 行；
   * abs = 输出里的行号，rel = 相对当前行的偏移。from / to 是闭区间两端（abs 的 -1 已解析为
   * Infinity），解析时已保证 to >= from。
   */
  export type TreeWindowSpec =
    | { mode: 'none' }
    | { mode: 'abs' | 'rel'; from: number; to: number }
  ```

- 删除 `parseTreeWindowSpec`。
- 行号相关注释改成 0 起：`TreeRowView`（“全局行号 = 渲染顺序，0 起”）、`TreeModel.rows`
  （`rows[i].line === i`）、`buildTree` 里“全局行号 0 起”、`RewindCandidate`（“序号即列表序，0 起”）。
  文件头和分节注释里的 `/tree-list` 改成 `/trees`。

**(2) `buildTree`**：`const line = rows.length + 1` 改为 `const line = rows.length`。

**(3) 新增 `clampRange`**，放在原来的“窗口”分节里：

```ts
/**
 * 把闭区间 [start, end] 的两端各自收拢到 [0, length - 1]：低于开头取开头，高于结尾取结尾。
 * 返回 null = 与有效范围没有交集（起点在末尾之后，或终点在开头之前），调用方回“参数错误，无可显示内容”。
 * `-1`（Infinity）一律按无穷大处理：作起点时必然没有交集，只适合用作终点。
 * 两种情况返回空区间 { start: 0, end: -1 }，不算没有交集：length <= 0（没有任何会话 / 树没有行），
 * 以及 end < start（解析阶段保证 start <= end，唯一的例外是单参数数量为 0 的空窗口，/sessions 0 → [0, -1]）。
 * /trees 的行窗口（resolveTreeWindow）和 /sessions 的编号窗口（listSessions）共用。
 */
export function clampRange(start: number, end: number, length: number): { start: number; end: number } | null {
  if (length <= 0 || end < start) return { start: 0, end: -1 }
  const last = length - 1
  if (start > last || end < 0) return null
  return { start: Math.min(Math.max(start, 0), last), end: Math.min(Math.max(end, 0), last) }
}
```

`start > last || end < 0` 就是“起点在末尾之后，或终点在开头之前”的字面翻译。`start` 为 `Infinity` 时
`Infinity > last` 成立，不需要特判。相对写法的两个端点都可能是负数，所以 `end < 0` 这一半是必要的。
`slice(0, -1 + 1)` 即 `slice(0, 0)`，所以空区间在 `listSessions` 里自然得到空数组。

**(4) `resolveTreeWindow`**：返回值从“1 起闭区间或 `null`”改为“0 起闭区间或 `null`”；`null` 只表示范围与树没有交集：

```ts
/**
 * 把 /trees 行址解析成 0 起的闭区间行窗口：abs 直接取行号；rel / none 加上当前行的偏移
 * （none 即上下各 10 行）；然后两端收拢进树内（clampRange）。用法错误已由
 * parseTreeWindowSpec 排除；返回 null 表示范围与树没有交集。
 */
export function resolveTreeWindow(
  spec: TreeWindowSpec,
  currentLine: number | null,
  totalRows: number,
): { start: number; end: number } | null {
  const current = currentLine ?? 0
  if (spec.mode === 'abs') return clampRange(spec.from, spec.to, totalRows)
  if (spec.mode === 'rel') return clampRange(current + spec.from, current + spec.to, totalRows)
  return clampRange(current - 10, current + 10, totalRows)
}
```

**(5) `renderTreeText`**：参数 `window: { from: number; to: number }` 改为 `window: { start: number; end: number }`，
过滤条件改为 `row.line < window.start || row.line > window.end`。渲染的其余部分不动。

### 5.3 `src/session/controller.ts`

**(1) `SessionsWindow`**：

```ts
/**
 * /sessions 的编号窗口（input 层 parseSessionsWindow 产出、controller 消费）：0 起的闭区间，
 * 端点是自然数或 Infinity（-1 = 无穷大），已保证 end >= start（唯一例外是数量为 0 的空窗口
 * { start: 0, end: -1 }）；有交集时由 listSessions 收拢，没有交集时回 out-of-range。
 * 类型在 session 层定义，input 层 import type 消费。
 */
export interface SessionsWindow {
  start: number
  end: number
}
```

**(2) `listSessions`**：导入 `clampRange`（与现有的 `family.js` 导入合并）和 `outOfRange`，窗口裁剪改为：

```ts
    const range = clampRange(window.start, window.end, full.length)
    if (range === null) return outOfRange(full.length)
    const rows = full.slice(range.start, range.end + 1)
```

行对象里的 `index: window.from + i + 1` 改为 `index: range.start + i`。注释改成“0 起”。消化名称的循环不动。

**(3) `resume`** 的序号路径：

```ts
      const index = Number(target)
      if (!Number.isSafeInteger(index) || index >= full.length) {
        return notFound(rawTarget)
      }
      id = full[index]!.id
```

分流正则同时由 `/^\d+$/` 改为 `/^\+?\d+$/`，`/resume +1` 与 `/resume 1` 相同；`Number('+1')` 得到 1。
正则保证 `index` 不会是负数，所以不写 `index < 0`。

**(4) `rewind`**：守卫改为 `if (!Number.isSafeInteger(index) || index < 0) return notFound(String(index))`，
取候选项改为 `items[index]`。守卫仍在 `isRunning()` 之前，顺序不变。

**(5) `treeRewind`**：守卫改为 `lineNo < 0`，取行改为 `model.rows[lineNo]`；后面的 `row.line !== lineNo` 核对保留。

**(6) `treeList`**：签名改为 `treeList(): Promise<SessionResult>`，接口声明同步；`family.js` 的导入里去掉
`type TreeWindowSpec`。函数体不变。

**(7) `src/session/results.ts`**：新增结果码 `OUT_OF_RANGE: 'out-of-range'`、联合成员
`{ code: 'out-of-range'; count: number }` 和构造函数 `outOfRange(count)`，与 `familyTooLarge` 同款。
`count` 是会话总数，命令层用它拼出“当前有效sessions编号为0-<count - 1>”。

### 5.4 `src/input/commands.ts`

**(1) 导入**：从 `./slash.js` 增加 `parseIndexToken`、`parseTreeWindowSpec`；从 `../session/family.js` 去掉
`parseTreeWindowSpec` 和 `type TreeWindowSpec`（后者在本文件里本来就没有使用）。

**(2) 删除 `parsePositiveIndex`**（第 76–83 行）。它做的“正整数 + 安全整数”由 `parseIndexToken` 接替。

**(3) `CommandsDeps.reply`** 的类型改为 `(text: string, options?: { raw?: boolean; fence?: boolean }) => void`，
上方 JSDoc 同步。

**(4) `rewindListText`**：`${index + 1}. ${preview}` 改为 `${index}. ${preview}`。

**(5) `rewind` handler**：`parsePositiveIndex(arg)` 改为 `parseIndexToken(arg)`。

**(6) `trees` handler**（原 `'tree-list'`）：

```ts
    async trees(raw) {
      if (replyNoSession()) return
      const spec = parseTreeWindowSpec(raw)
      if (spec === null) {
        reply(T.TREES_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.treeList()
      } catch (error) {
        logger.warn('[dsh-imi:input] treeList failed: %o', error)
        res = { code: 'error' }
      }
      if (isClosed()) return
      const view = res as { code?: string; count?: number; tree?: TreeModel }
      if (view?.code !== 'ok' || view.tree === undefined) {
        if (view?.code === 'family-too-large') {
          reply(T.familyTooLarge(view.count ?? 0))
          return
        }
        if (view?.code === 'no-session') {
          reply(T.NO_SESSION)
          return
        }
        logUnexpected('treeList', res)
        reply(T.ERROR_COMMAND)
        return
      }
      const window = resolveTreeWindow(spec, view.tree.currentLine, view.tree.totalRows)
      if (window === null) {
        reply(T.nothingToDisplay('树行', view.tree.totalRows))
        return
      }
      reply(renderTreeText(view.tree, window, TREE_LABELS), { fence: true })
    },
```

和改造前的差别：`session.treeList()` 不再传 `spec`；`resolveTreeWindow` 之后的 `window === null` 分支
从“回用法错误”改为“回参数错误并提示有效行号”；发送选项由 `{ raw: true }` 改为 `{ fence: true }`。
参数错误这条回复走 `reply` 的默认路径，markdown 下是一行文本，不进代码块。

**(6a) `sessionsText`**：在“非 `ok` 一律报命令错误”之前加一个分支，把 `out-of-range` 映射成文案：

```ts
    // 范围与会话编号没有交集（完全越界）：回参数错误并提示有效编号，不显示任何行。
    if (view?.code === 'out-of-range') return T.nothingToDisplay('sessions', view.count ?? 0)
```

**(7) `tree` handler**：`parsePositiveIndex(raw.trim())` 改为 `parseIndexToken(raw.trim())`。

**(8) 注释**：第 3–4 行改为“`/trees` 树文本走 fence（markdown 下放进 text 代码块）；输入框编辑气泡
（原消息原文）走 raw；都不被段落化改写”。第 27 行的“/tree-list 渲染标签”改成“/trees”。

### 5.5 `src/input/index.ts`

只改 `reply`（第 86–94 行）：

```ts
  function reply(text: string, options: { raw?: boolean; fence?: boolean } = {}) {
    if (closed) return
    // markdown 下：fence = 整体放进 text 代码块（/trees），raw = 原样，其余段落化；plain 下一律原样。
    const value = !isMarkdown() || options.raw === true
      ? text
      : options.fence === true ? fenced(text, 'text') : paragraphLines(text)
    ...
  }
```

顶部从 `../output/format.js` 的导入里增加 `fenced`。

### 5.6 `src/input/texts.ts`、`src/input/command-catalog.ts`

| 位置 | 改前 | 改后 |
|---|---|---|
| `texts.ts` `REWIND_MORE` | `更早的消息用 /tree。` | `更早的消息用 /trees。` |
| `texts.ts` `TREE_LIST_USAGE` | `用法：/tree-list \| /tree-list abs <起> <止> \| /tree-list <起> <止>` | 改名为 `TREES_USAGE`，内容 `用法：/trees \| /trees abs <起> <止> \| /trees <起> <止>` |
| `texts.ts` `TREE_USAGE` | `用法：/tree <行号>；用 /tree-list 查看树。` | `用法：/tree <行号>；用 /trees 查看树。` |
| `texts.ts` `nothingToDisplay`（新增） | — | `(subject, count) => \`参数错误，无可显示内容，当前有效${subject}编号为0-${count - 1}。\``；`/sessions` 传 `'sessions'`，`/trees` 传 `'树行'` |
| `command-catalog.ts` | `{ name: 'tree-list', usage: '[from] [to]', … }` | `{ name: 'trees', usage: '[abs <起> <止>\|<起> <止>]', description: '查看会话家族树' }` |

`/help` 的这一行随之变成 `/trees [abs <起> <止>|<起> <止>] — 查看会话家族树`，与需求一致。

### 5.7 其它注释

- `src/session/results.ts`：`familyTooLarge` 的注释“/tree-list：家族超过 24 个会话”改成“/trees：…”。
- `docs/impl/findings.md` 是带日期的记录，保留原文。

### 5.8 文档

| 文件 | 改动 |
|---|---|
| `CHANGELOG.md` Unreleased | **变更**：① `/tree-list` 改名为 `/trees`，不保留旧名（输入 `/tree-list` 按普通文本处理）；用法改为 `/trees [abs <起> <止>\|<起> <止>]`，无参数为当前行上下各 10 行，`abs` 用输出里的行号（`-1` 表示到结尾），不带 `abs` 为相对当前行的偏移（正负号可省略）；起止颠倒回用法错误，范围与树有交集时收拢到首末行，完全没有交集时回参数错误并提示有效行号。② 编号从 0 起：`/sessions` 的序号、`/trees` 的行号、`/rewind` 列表的序号都从 0 开始，`/resume`、`/tree`、`/rewind` 的参数使用对应输出里的编号。③ `/sessions <数量>` 接受 `0`（列出 0 个）；`/sessions <开始> <结束>` 的两端是 `/sessions` 输出里的编号或 `-1`（无穷大），要求 `<结束>` 不小于 `<开始>`，否则用法错误；有交集时收拢到首末会话，完全没有交集时回参数错误并提示有效编号。④ 数字参数里的 `+` 号可省略也可写出，`/trees +3 +5`、`/sessions +3`、`/tree +3`、`/rewind +3`、`/resume +1` 都合法；`/show-*` 的行数与宽度同样可以带 `+` 号。⑤ markdown 模式下 `/trees` 的整棵树（含首行标题）改为放进一个 `text` 代码块发送，保留换行和缩进；plain 模式不变。**修复**：命令名后的分隔符放宽为任意空白字符，修复部分客户端联想补全后命令被当成普通消息的问题；`/goal` 带非 ASCII 空白时不再回“命令执行失败”。**内部**：加两条实现设计的链接（[trees-and-zero-based-numbering](trees-and-zero-based-numbering.md) 与 [command-whitespace-separator](command-whitespace-separator.md)） |
| `README.md` | 命令列表里 `/tree-list [from] [to]` 改为 `/trees [abs <起> <止>\|<起> <止>]`。“从 dsh-tui 迁移”一节只提到 `/rewind` / `/fork` / `/tree`，不用改 |
| `README.en.md` | 同上，改为 `/trees [abs <start> <end>\|<start> <end>]` |
| `docs/impl/sessions-name-window.md` | 文首加一句：“已被取代：编号改为从 0 起，`/sessions` 的参数规则与 `SessionsWindow` 合同以 [trees-and-zero-based-numbering](trees-and-zero-based-numbering.md) 为准；本文其余部分仍有效。”正文不重写 |

## 6. 边界与异常

| 输入 | 结果 |
|---|---|
| `/trees 5`、`/trees abs 0`、`/trees abs 0 -1 5`、`/trees a b`、`/trees abs -2 5` | 用法错误，不读日志 |
| `/trees -5 -6`、`/trees abs 3 2`、`/trees abs -1 0` | 用法错误（`止 < 起`），不读日志 |
| `/trees abs 100 200`、`/trees abs -1 -1`（共 7 行） | `参数错误，无可显示内容，当前有效树行编号为0-6。`，不显示任何行 |
| `/trees 3 5`（当前行是末行）、`/trees -30 -20`（当前行是第 4 行，共 10 行） | 换算后整体在末行之后，或终点在开头之前：同上 |
| `/trees abs 3 100`（共 7 行）、`/trees 5 50`（当前行是第 4 行，共 10 行） | 与树有交集：收拢为第 3–6 行、第 9 行 |
| `/trees -10 10`、`/trees -10 +10`、`/trees +0 +0` | 相对写法，正负号可省略 |
| 树没有行（任何写法，包括 `/trees abs 100 200`） | 只输出首行和根会话行，不报参数错误 |
| markdown 下的用法错误、参数错误、`会话家族过大`、无会话、`[错误] 命令执行失败。` | 普通回复，不进代码块 |
| `/sessions 0`、没有任何会话（包括此时输入 `/sessions 20 30`） | `没有可恢复的会话。` |
| `/sessions 20 30`、`/sessions 12 -1`、`/sessions -1 -1`（共 12 个会话） | `参数错误，无可显示内容，当前有效sessions编号为0-11。`，不显示任何行 |
| `/sessions 10 20`（共 12 个会话） | 与会话有交集：列出编号 10、11 |
| `/resume 12`（共 12 个会话） | `没有找到会话：12。` |
| `/rewind -1`、`/tree -1` | 用法错误（编号类参数不接受 `-1`） |
| `/sessions +3 +7`、`/trees +5 +10`、`/tree +3`、`/rewind +3`、`/resume +1` | `+` 号可省略，与不带 `+` 相同 |
| `/rewind 1`（只有 1 条候选）、`/tree 99` | `没有找到该消息：1。`、`没有找到该行：99。` |
| `/tree-list` | 不是核心命令，按普通文本处理 |

异常处理沿用现状：`treeList` 读取失败回 `[错误] 命令执行失败。`，`listSessions` 读取失败同款；
不加重试、缓存或恢复逻辑。

## 7. 测试计划

开发阶段依次执行 `npm run build`、`npm test`、`npm run test:l4`。L4 断言是破坏性更新，需要单独跑，
并由 lead 在真实 DSH 上确认。

### 7.1 单元测试

| 文件 | 改动 |
|---|---|
| `tests/input-slash.test.mjs` | **`parseSessionsWindow`**。接受：`''`、`'   '` → `{start: 0, end: 9}`；`'5'` → `{0, 4}`；`' 12 '` → `{0, 11}`；`'0'` → `{0, -1}`；`'-1'` → `{0, Infinity}`；`'+3'` → `{0, 2}`；`'3 7'` → `{3, 7}`；`'0 9'` → `{0, 9}`；`'4 4'` → `{4, 4}`；`'0 -1'` → `{0, Infinity}`；`'-1 -1'` → `{Infinity, Infinity}`；`' 4  9 '` → `{4, 9}`；`'00 3'` → `{0, 3}`；`'3 +7'` → `{3, 7}`。拒绝：`'7 3'`、`'-1 5'`、`'-1 -2'`、`'-2'`、`'++3'`、`'1.5'`、`'abc'`、`'3 x'`、`'1 2 3'`、`'1 2 extra'`、`'5,'`、两个超大数。原拒绝列表里的 `'1 1'`、`'1 -1'`、`'0'`、`'00 3'`、`'0 3'`、`'-1 -1'`、`'+3'`、`'3 +7'` 移到接受列表 |
| 同上 | **`parseTreeWindowSpec`**（从 `session-family.test.mjs` 挪来）。接受：`''`、`'   '` → `{mode: 'none'}`；`'abs 0 -1'` → `{mode: 'abs', from: 0, to: Infinity}`；`'abs 3 5'`、`'abs +3 +5'` → `{abs, 3, 5}`；`'abs 5 -1'` → `{abs, 5, Infinity}`；`'abs -1 -1'` → `{abs, Infinity, Infinity}`；`'abs 0 0'` → `{abs, 0, 0}`；`'-30 +40'`、`'-30 40'` → `{rel, -30, 40}`；`'3 5'` → `{rel, 3, 5}`；`'-0 5'`、`'0 5'` → `{rel, 0, 5}`。拒绝：`'-10'`、`'abs'`、`'abs 0'`、`'abs 0 -1 5'`、`'abs -1 5'`、`'abs 5 -2'`、`'abs -1 0'`、`'abs 3 2'`、`'abs a b'`、`'-5 -6'`、`'+5 -0'`、`'-+1 +2'`、`'1e5 6'`、超大数。原拒绝列表里的 `'0 5'`、`'-0 +5'`、`'-0 +0'`、`'abs 0 0'` 移到接受列表 |
| 同上 | **新增 `parseIndexToken`**：`'0'` → 0，`'7'`、`'+7'` → 7；`'-1'`、`'-0'`、`'++7'`、`'1e23'`、`'99999999999999999999'`、`'abc'`、`''` → `null` |
| `tests/session-family.test.mjs` | 删除 `parseTreeWindowSpec` 的导入和用例。需求示例的黄金断言改成行号 0–6、`从 #1 后分叉`，`model.currentLine === 6`。窗口用例：`{start: 0, end: 6}`、`{4, 6}`、`{0, 1}`；输出里的行号相应减 1。`main continuation` 用例：`rows` 的行号 0–4，`anchorLine === 1`，`从 #1 后分叉`。`orphan` 用例 `currentLine === 3`；`current session without own rows` 用例 `currentLine === 1`；`（无正文）` 用例窗口 `{0, 1}`、包含 `'1  a （无正文）'`、`currentLine === 1` |
| 同上 | **`resolveTreeWindow`** 按 0 起闭区间重写（7 行、当前行 6）：`abs 0 -1` → `{0, 6}`；`abs 3 5` → `{3, 5}`；`abs 5 -1` → `{5, 6}`；`abs 3 100` → `{3, 6}`。没有交集回 `null`：`abs 100 200`、`abs -1 -1`（7 行）；`rel 3 5`（当前行 5，共 6 行）；`rel -30 -20`、`rel -30 -26`（当前行 4，共 10 行）；`rel -5 -3`（当前行 0，共 10 行）。有交集：`rel 5 50`（当前行 4，共 10 行）→ `{9, 9}`；`none`、当前行 2 → `{0, 9}`；`rel -10 0`、当前行 2 → `{0, 2}`。空树：`none`、`rel -5 5`、`abs 100 200` 都回 `{0, -1}`（不报参数错误）。原来的两个“用法错误回 `null`”用例删除（已由解析覆盖） |
| 同上 | **新增 `clampRange`**：有交集时收拢：`(0, Infinity, 5)` → `{0, 4}`；`(-5, 2, 5)` → `{0, 2}`；`(4, 54, 10)` → `{4, 9}`。空窗口保持为空：`(0, 9, 0)`、`(100, 200, 0)`、`(0, -1, 12)` → `{0, -1}`。没有交集回 `null`：`(3, 3, 2)`、`(12, 20, 12)`、`(20, Infinity, 12)`、`(Infinity, Infinity, 5)`、`(-26, -16, 10)` |
| `tests/session-rewind.test.mjs` | `controller.treeList(parseTreeWindowSpec(…))` 的 4 处调用改为 `controller.treeList()`，删除对 `parseTreeWindowSpec` 的导入。会话里只有一条可回退消息，`rewind(1)` 的 3 处改为 `rewind(0)`。`treeRewind` 的行号减 1：`3` → `2`（u 行）、`4` → `3`（a 行）、`1` → `0`（首轮）。`treeList` 用例里的黄金文本改成 0 起 |
| `tests/session-controller.test.mjs` | `listSessions` 的窗口参数 `{from: 0, to: 10}` 改为 `{start: 0, end: 9}`，`{from: 0, to: Infinity}` 改为 `{start: 0, end: Infinity}`，所有 `index` 断言减 1。区间用例 `{from: 2, to: 5}` 改为 `{start: 2, end: 4}`，断言 `[[2, 's9'], [3, 's8'], [4, 's7']]`。没有交集的用例：`{start: 12, end: 20}`、`{start: 20, end: Infinity}`、`{start: Infinity, end: Infinity}` → `{code: 'out-of-range', count: 12}`，零次 `open`；另加“数量为 0 的窗口 `{start: 0, end: -1}` → `items: []`、零次 `open`”和“没有任何会话 → `items: []`”。`resume` 用例：`resume('12')` → `{code: 'not-found', arg: '12'}` 且零次 `open`；`resume('11')` → `ok`，目标 `s0`。新增一条：`resume('+0')` 按序号解析（`+0` 不可能是 id） |
| `tests/input-texts.test.mjs` | `HELP` 里的一行改为 `/trees [abs <起> <止>\|<起> <止>] — 查看会话家族树`。`/rewind` 列表为 `0.`、`1.`、`更早的消息用 /trees。`。`/tree-list` 改为 `/trees`。带序号的输入（`/rewind 1`、`/tree 4`、`/tree 1`）在 0 起之后仍是合法编号，不用改。`/sessions` 行文本为 `* 0. 工作 · s-1 · /work`，默认窗口 `{start: 0, end: 9}`，两行时为 `'  0. -- · b · --\n* 1. alpha · a · /a'`，`/sessions 3 7` → `{start: 3, end: 7}`。用法错误改为 `/sessions 3 2`、`/sessions 1 2 3`、`/sessions -2`；`/sessions 0` 改为断言调用了 controller 并回 `没有可恢复的会话。`。范围没有交集的文案映射：`listSessions` 回 `{code: 'out-of-range', count: 12}` → `参数错误，无可显示内容，当前有效sessions编号为0-11。`，`count: 1` → `…编号为0-0。`。另加两条用例：7 行的树上 `/trees abs 5 100` 收拢到末行，`/trees abs 100 200`、`/trees 3 5` 回 `参数错误，无可显示内容，当前有效树行编号为0-6。`；没有任何行的树上 `/trees abs 100 200` 仍只输出首行和根会话行 |
| `tests/input-gate.test.mjs` | 命令表里 `'tree-list'` 改为 `'trees'`，总数仍是 23。所有 `/tree-list` 输入改为 `/trees`。参数校验用例改为：`/rewind abc`、`/rewind -1`、`/rewind 999999999999999999999`、`/tree x`、`/tree -1`、`/tree 1e23`、`/tree 99999999999999999999`、`/trees -10`、`/trees abs 0`，期望文案里的 `/tree-list` 全部换成 `/trees`。`/rewind 0`、`/tree 0` 不再是用法错误，改为断言它们把 `0` 原样传给 controller；`/rewind +1`、`/tree +1` 同样走到 controller |
| `tests/input-args.test.mjs` | 三个 `/show-*` 解析函数各补一条接受 `+` 号的断言：`/show-tools foo +5`、`/show-thinking on +5 +80`、`/show-compact-summary +3` |
| `tests/input-markdown.test.mjs` | `/rewind` 列表为 `0.`、`1.`、`更早的消息用 /trees。`。树用例改名并改期望：`/trees` 发送的是 `fenced(树文本, 'text')` 的结果，首行是四个反引号加 `text`，末行是四个反引号，中间的树文本是 `会话树（1 个会话）：\n    s-1 · /work · 当前\n      0  u 第一行 ◀`；树模型里 `line: 0`、`currentLine: 0`。再加一条“plain 模式下 `/trees` 原样发送，没有代码块”。其它用例里带序号的输入是假结果，不用改。另加一条：markdown 下 `/trees 5`（用法错误）与 `/trees abs 100 200`（参数错误）的回复都是普通文本，不进代码块 |
| `tests/input-helpers.mjs` | 默认 `listSessions` 结果的 `index` 改为 0。`treeList` 假实现改为 `async () => { record({ type: 'treeList' }); … }` |
| `tests/helpers/golden-texts.mjs` | `helpText()` 的一行、`REWIND_MORE_TEXT`、`TREE_USAGE_TEXT` 同步；`TREE_LIST_USAGE_TEXT` 改名为 `TREES_USAGE_TEXT` 并换成 `/trees` 文案 |

### 7.2 验收测试（`tests/acceptance/`）

| 文件 | 改动 |
|---|---|
| `session-family.test.mjs` | 常量 `TREE_LIST_USAGE`、`TREE_USAGE` 换成 `/trees` 文案，所有 `/tree-list` 输入改为 `/trees`。`/rewind` 列表为 `'可回退的消息：\n0. second message'`，执行改为 `/rewind 0`；用法错误的例子由 `/rewind 0` 改为 `/rewind -1`，越界的例子仍是 `/rewind 5`。树用例：行号 0–5、`从 #1 后分叉`；`/trees -10 0` 与 `/trees -10 +0` 输出相同；`/trees abs 0 1` 不含分支头；`/trees abs 4 4` 不含 `◀`；新增 `/trees -3 0`（上方 3 行到当前行）；没有交集时回 `参数错误，无可显示内容，当前有效树行编号为0-5。`：`/trees 3 5`、`/trees abs 8 10`、`/trees abs -1 -1`、`/trees abs 100 200`、`/trees -30 -20`。用法错误改为 `/trees -10`、`/trees abs 4 3`、`/trees 5`、`/trees abs -1 0`、`/trees -5 -6`。`/tree 1`（a 行）、`/tree 2`（u 行）、`/tree 0`（首轮）、`/tree 99`、`/tree` |
| `session-family.test.mjs`（新增） | ① `/tree-list` 按普通文本投递：断言 `followupCalls` 收到原文。② markdown 模式（`createWindowHost({ config: { markdown: true } })`）下 `/trees` 的回复等于用四个反引号加 `text` 的代码块包住的整棵树；期望的树文本用本宿主自己的会话 id（前 8 位）和工作目录拼出，不同宿主的 id 与目录不同，不能跨宿主比较。同一宿主下 `/rewind` 列表仍按空行分段 |
| `sessions-window.test.mjs` | 行号改为 0 起：`* 0. hello`、`1. 终版标题` …；默认窗口是 `0.`–`9.`。`/sessions 2` 为 `0. w1`、`1. w2`；`/sessions +2` 输出相同。`/sessions 3 5` 为第 3–5 个（`w4`、`w5`、`w6`）。`/sessions 10 20` 为 `10.`、`11.`。没有交集时回 `参数错误，无可显示内容，当前有效sessions编号为0-11。`：`/sessions 20 30`、`/sessions -1 -1`、`/sessions 12 -1`。新增 `/sessions 0` → `没有可恢复的会话。`、`/sessions 0 -1` 共 12 行；没有任何会话的宿主输入 `/sessions 20 30` → `没有可恢复的会话。`。用法错误改为 `/sessions 3 2`、`/sessions -2`、`/sessions -1 5`、`/sessions 1.5`、`/sessions abc`、`/sessions 1 2 3`。`/resume 11` → `已恢复会话 w12。`；`/resume 12`、`/resume 13` → `没有找到会话：<参数>。` |
| `session-switch.test.mjs` | 行文本为 `* 0. hello · …\n  1. session-b · …`；按序号恢复改为 `/resume 1`；新增 `/resume +0` 命中当前会话（`+0` 等于 `0`） |

### 7.3 L4（真实 DSH，`tests/l4/`）

| 文件 | 改动 |
|---|---|
| `tree-fork-rewind.test.mjs` | 文件头注释。`/rewind` 列表为 `'可回退的消息：\n0. second msg\n1. first msg'`，执行改为 `/rewind 0`；`/sessions` 以 `* 0. ` 开头。树用例：输入改为 `/trees abs 0 -1`，行号 0–5，`从 #1 后分叉`；执行改为 `/tree 1`。多步轮用例：行号 0–2，输入 `/trees abs 0 -1`，执行 `/tree 1` |
| `window-session.test.mjs` | `/sessions` 以 `* 0. ` 开头，两行的正则改为 `^\\* 0\\. …`、`^  1\\. …`；按序号恢复改为 `/resume 1` |
| `TEST-PLAN.md` | F9 标题改为 `/trees`；P0-1 的 `/rewind 1` 改为 `/rewind 0`；P0-3 改为 `/trees abs 0 -1`；P1-6 注明序号从 0 起 |

## 8. 评审结论（lead，2026-12-16）

| # | 评审点 | 结论 |
|---|---|---|
| 1 | `clampRange` 的空窗口 | **必须修改的缺陷**：`/sessions 0` 解析成 `[0, -1]`，原实现会把它收拢成 `[0, 0]`，列出 1 个会话。`clampRange` 在 `length <= 0` 或 `end < start` 时都返回空区间 `{ start: 0, end: -1 }`；解析阶段保证 `start <= end`，唯一的例外是单参数数量为 0（§5.2、§9） |
| 2 | `+` 号 | 所有自然数和相对数字的位置都接受（需求已同步）：`parseNaturalToken` 用 `/^\+?\d+$/`，`parseIntegerToken` 用 `/^[+-]?\d+$/`，`parseTreeWindowSpec` 不做去 `+` 的预处理，`/resume` 的序号与 id 分流改为 `/^\+?\d+$/` |
| 3 | 有限数字越界 | 当时的结论是两端各自收拢、`/sessions 20 30` 列出最后一个会话；该行为已被用户否决，见第 10 条 |
| 4 | `slash.ts` 的改动范围 | 接受。另一位设计者已开发完成，`slash.ts` 顶部可以正常加 `import type`，不用内联写法 |
| 5 | `parseTreeWindowSpec` 挪到 input 层、`treeList` 去掉 `spec` 形参 | 按设计做 |
| 6 | CHANGELOG 的“修复”条目 | 补上 `/goal`：`/goal` 带非 ASCII 空白时不再回“命令执行失败” |
| 7 | `/show-*` 的 `+` 号（源码审核） | 自然数的写法可以带 `+` 号，`/show-*` 的行数与宽度同样接受；只改三个解析函数的正则，守卫不变 |
| 8 | token 助手的可见性（源码审核） | `parseIntegerToken`、`parseNaturalToken` 在模块外没有使用者（`tests/` 里也没有导入），保持模块私有；`parseIndexToken`、`parseSessionsWindow`、`parseTreeWindowSpec` 有外部使用者，保持导出 |
| 9 | `slash.ts` 里两处很小的重复（按空白拆分 token、两个数字的范围比较） | 只有两处，不提取，保持现状 |
| 10 | 范围与有效范围没有交集（用户否决“显示最后一项”） | `clampRange` 没有交集时回 `null`，`/trees` 由 handler、`/sessions` 经结果码 `out-of-range` 分别回参数错误并提示有效编号；`-1` 一律按无穷大处理，`-1 -1` 也属于没有交集；没有任何会话、`/sessions 0`、树没有任何行保持原有回复。`docs/impl/findings.md` 最后一条里的相关表述由实现者一并修改，测试基线数字由 lead 统一更新 |

## 9. 不变量

1. **编号只有一个来源。** `/sessions` 的行号、`/resume` 的序号都取自 `sortedSessions()` 的位置；
   `/trees` 的行号等于 `rows` 的下标；`/rewind` 的序号等于候选列表的下标。
2. **用法错误不产生读取。** `/trees`、`/sessions` 的参数错误都在解析阶段回绝，不调 controller。
3. **范围收拢只有一份实现。** `clampRange` 同时服务行窗口和编号窗口。解析阶段保证 `start <= end`，
   唯一的例外是单参数数量为 0 的空窗口（`{ start: 0, end: -1 }`）；`clampRange` 对它和长度为 0 的
   范围都原样返回空区间，不会把空窗口收拢成一个元素。范围与有效范围没有交集时返回 `null`，
   两个调用方各自映射成“参数错误，无可显示内容”；`-1` 作起点时是无穷大，必然没有交集。
4. **代码块只包树文本。** 只有 `/trees` 成功渲染的树文本用 `fence` 发送；错误、用法和其它命令的回复不受影响。
5. **依赖方向不变。** `input` → `session`；`family.ts` 不 import input 层；核心代码零 DSH import。
## 10. 修订记录：范围与有效范围没有交集时报错

最初的设计让完全越界的范围收拢到最后一项（`/sessions 20 30` 列出最后一个会话、`/trees abs 100 200` 显示
末行）。用户否决了这个行为；修订后的规则和实现已经并入正文（§2、§3 第 4 和第 11 条、§4、§5、§6、§9）：

- 与有效范围有交集时两端各自收拢；没有交集时回 `参数错误，无可显示内容，当前有效<对象>编号为0-<N-1>。`，
  不显示任何行。
- 没有任何会话、`/sessions <数量>` 为 `0`、树没有任何行这三种情况保持原有回复。
- `-1` 一律按无穷大处理，只适合用作终点；`/sessions -1 -1`、`/trees abs -1 -1` 属于没有交集。

这次修订翻转了 10 处现有断言：`resolveTreeWindow` 与 `clampRange` 里收拢到末项的用例、`listSessions` 的
`{ start: 12, end: 20 }` 与 `{ start: Infinity, end: Infinity }`，以及验收里的 `/sessions 20 30`、`/sessions -1 -1`、
`/trees 3 5`、`/trees abs 8 10`、`/trees abs -1 -1`。新增用例见 §7.1、§7.2；L4 没有同类断言。
测试与文档审核提出的几处补充（`/sessions 0` 断言的注释、`'5 -1'` 解析用例、经过 handler 的 `+` 号用例、
markdown 下用法错误不进代码块）已随本次修订一并完成。
