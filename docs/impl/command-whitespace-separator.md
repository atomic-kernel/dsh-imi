# 命令名分隔符：任意空白字符（实现设计）

> 依据：[命令与配置](../requirements/commands-and-config.md) §1「命令/skill 名语法」、
> [定义记录](../requirements/definitions.md)、[输入、插话与 `/esc`](../requirements/input-turn-control.md) §2。
> 状态：已评审、已开发，已通过 `npm run build`、`npm test` 与 `npm run test:l4`。
> 范围：核心 `src/` 两处改动 + 测试。不改 `backends/`，不改 requirements/design 基线
> （需求已更新到位）。与 `/trees`、`/sessions` 参数规则（另一位设计者）无交集：
> 本文不碰 `parseSessionsWindow`、`parseTreeWindowSpec` 和任何编号相关代码。

## 1. 目标

- 命令名/skill 名后面的分隔符从「4 个 ASCII 空白」放宽为「任意空白字符」
  （客户端联想补全后会插入 `U+2005` FOUR-PER-EM SPACE 等）。
- 跟紧跟在命令名后的空白不计入参数；多参数命令的参数之间也按任意空白分隔。
- 问卷等待时的 `/reply`、模态里的 `/esc` 同样适用。

**空白的定义**：取 JavaScript 的 `\s`，与全仓已有的 `trim()`、`split(/\s+/)` 同一口径。
不另造字符表。非空白但形似空白的字符（如零宽空格 `U+200B`）不算分隔符，行为不变。

## 2. 现状与根因

`src/input/slash.ts` 的 `SLASH = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/`：分隔符只认
空格、制表、回车、换行。`/trees\u2005` 整条不匹配 → `parseSlash` 返回 `null` →
不查核心命令、不查 skill，直接当普通消息投递给模型。

参数处理这一侧没有问题：所有 handler 都是 `trim()` / `\s` 口径，唯独识别命令名的这一条
正则是例外。所以修复主体是把这一处对齐。

## 3. 逐路径核查

| 路径 | 现状处理 | `U+2005` 分隔时 | 结论 |
|---|---|---|---|
| 核心命令的参数 | 全部 handler 对 `rawInput` 做 `raw.trim()`；多参数拆分用 `split(/\s+/)`（`/preset`）、`split(/\s+/u)`（`/sessions`、`/trees`）、`\s+` 正则（`/show-tools`、`/show-tools-result`、`/show-thinking`） | 成立：命令名被识别后，紧跟的空白被 trim 掉，参数之间按任意空白拆分 | 无需改（逐个 handler 的核对见 §3.1） |
| `/goal` | 把 `/goal${raw}` 原样拼回，交给宿主 `ctx.commands.execute` | **不成立**：宿主自己的 `parseCommand` 只认 ASCII 空白，解析失败返回 `undefined`，用户看到 `[错误] 命令执行失败。` | 需改（§4.2） |
| skill 调用 | `probeSkill` 命中后把**原文**投递给宿主，由宿主识别 | 成立：宿主识别 skill 不走 `parseCommand`，走 `dsh-tool-skill` 的 pre-step 手势正则，边界就是 `\s` | 无需改，继续原文投递（§3.2） |
| 问卷 `/reply`、模态 `/esc` | `interactions/parse.ts`：`/^\/reply(?=\s)/`、`/^\/esc(?:\s|$)/`，正文先 `stripQuoteLines`（含 `trim()`），自定义回答 `slice` 后 `trim()` | 成立 | 无需改，只补测试 |
| `/set-window-here` | backend 剔除 `@bot` 后整条 `trim()` 全等比较，不涉及命令名后的分隔符 | 不受影响 | 无需改 |

### 3.1 核心命令参数逐个核对

| handler | `rawInput` 用法 | 单/多参数 |
|---|---|---|
| `help`、`skills`、`status`、`esc`、`compact`、`fork` | 不读 | — |
| `new`、`resume`、`model`、`effort`、`permission`、`rewind`、`tree`、`show-compact-summary`、`show-subagent-result` | `raw.trim()` 作单个参数 | 单参数，内部空白原样保留 |
| `models` | `raw.trim() !== ''` 判有无参数 | — |
| `output-interval` | `raw.trim()` 后整串匹配数字正则 | 单参数 |
| `sessions` | `raw.trim()` → `parseSessionsWindow`（`split(/\s+/u)`） | 多参数 |
| `trees` | `parseTreeWindowSpec`（在 `src/input/slash.ts`）：`raw` 不 trim，`split(/\s+/u)` 后过滤空串 | 多参数 |
| `preset` | `raw.trim()` 后 `split(/\s+/)[0]` | 取第一个参数 |
| `show-tools`、`show-tools-result` | `raw.trim()` → `parseShowRule`（`\s+` 分隔正则与行数） | 多参数 |
| `show-thinking` | `raw.trim()` → `parseShowThinking`（`\s+`） | 多参数 |
| `goal` | 拼回 `/goal${raw}` 交给宿主 | 见 §4.2 |

除 `goal` 外全部成立。单参数命令（如 `/new <路径>`）只去掉首尾空白、不拆分内部空白，
路径里含空白字符的行为与现在含空格的行为一致。

### 3.2 skill 路径的结论

**结论：skill 路径不需要任何处理，继续按原文投递。**

lead 提出的顾虑是「宿主自己的命令解析不认 U+2005」。核对已安装的 DSH 0.3.0-rc.2
（仓库当前适配的版本）后，这个顾虑对 skill 不成立：

- 宿主确实有一处只认 ASCII 空白的解析：`dsh-commands/src/index.ts:126` 的
  `parseCommand`（`/^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u`）。它服务于客户端提交的命令行
  和 `ctx.commands.execute`，**不用于**识别用户消息里的 skill。
- skill 由 `dsh-tool-skill/src/index.ts:216-243` 的 `agent/pre-step` 监听识别，手势正则在
  `:458`：`/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g`，边界就是 JS `\s`。实测
  `/demo\u2005one two` 与 `/demo\u2005` 都能匹配到 `demo`。

因此在 core 放宽 `SLASH` 之后，`/skill名\u2005参数` 会：被 `parseSlash` 识别 → `probeSkill`
命中 → 原文投递 → 宿主 pre-step 正常注入 skill。若在 core 把分隔符改写成空格再投递，
会改动进入会话日志的用户原文，没有必要，不做。

## 4. 改动

### 4.1 `src/input/slash.ts` — 分隔符放宽

```ts
// 改前
export const SLASH = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/
// 改后
export const SLASH = /^\/([a-z][a-z0-9_-]*)(?=$|\s)/
```

`parseSlash` 不改：`rawInput` 仍是命令名之后的剩余文本（含分隔空白，未 trim），
与现有契约和 handler 的用法一致。文件首行注释「和 dsh-tui parseCommandName 一致」
随之改为：分隔符比 dsh-tui 的 `parseCommand` 更宽（任意空白），其余语法一致。

### 4.2 `src/input/commands.ts` — `goal` handler 规范化分隔符

```ts
// 改前
execution = await ctx.commands.execute(agent, `/goal${raw}`, [], closeSignal)
// 改后
// 宿主 parseCommand 只认 ASCII 空白：紧跟命令名的空白规范化为一个空格
const line = raw.trim() === '' ? '/goal' : `/goal ${raw.trim()}`
execution = await ctx.commands.execute(agent, line, [], closeSignal)
```

`/goal` 是唯一把 `rawInput` 原样转交给宿主命令解析的 handler，所以只有它需要规范化。
宿主 goal 命令拿到 `rawInput` 后第一件事就是 `trim()`
（`dsh-command-goal/src/index.ts:37`），所以对普通空格输入，改前改后传给宿主的语义相同；
已有断言 `'/goal finish the task'`、`'/goal do it'` 不变。无参数时仍是 `/goal`，不带尾空格。

## 5. 取舍

- **不在 `parseSlash` 里剥掉紧跟命令名的空白**。那样能顺手让 `goal` 少一个 `trim()`，
  但会改变 `rawInput` 的既有契约和 3 条现有断言，另一位设计者也在改同一文件；收益不值。
- **不给 skill 路径加规范化**。宿主已经认任意空白，改写只会污染用户原文（§3.2）。
- **不抽「空白分隔符」常量或工具函数**。`\s` 是全仓的事实口径，正则字面量最直白。
- **副作用（可接受）**：`/stop\u2005now` 这类「名字合法但未注册」的斜杠输入，现在会先经过
  `parseSlash`、多一次 `skills.list` 查询，未命中后仍按普通消息原文投递——结果与现在相同。

## 6. 测试计划

执行：用例已随本波次写好；`npm test` 由 lead 在依赖装好后统一安排。记 `S = '\u2005'`。
每条路径一个用例。

**`tests/input-slash.test.mjs`**（解析层 + 命令分发）

- 原用例改名为 `parseSlash accepts any whitespace separator without trimming`，原断言全部保留。
- 新增：`/status${S}`、`/show-tools${S}a${S}2`、`/trees${S}abs 0 -1`（只断言解析结果，
  不依赖 `/trees` 的参数规则）都解析出命令名，`rawInput` 以 `S` 开头（未 trim）；
  反例 `/trees\u200b`（零宽空格不是空白）、`${S}/trees`（前导空白）仍返回 `null`。
- 新增：`/status${S}` 回状态、`/esc${S}` 正常执行——都没有当普通消息投递，也没有走 skill 预检。
- 新增：`/trees${S}`（`/trees` 改名已落地后补的用例）调用一次 `session.treeList()`，
  没有 followup/steer；不断言树文本。

**`tests/input-args.test.mjs`**（handler 参数口径，一个用例）

- 多参数按任意空白拆分：`/preset${S}standard${S}ignored` → `setPreset('standard')`；
  `/show-thinking${S}on${S}5${S}80` → `setShowThinking(true, 5, 80)`。
- 单参数只去首尾：`/new${S}/tmp/x${S}y${S}` → `prepareNew('/tmp/x\u2005y')`。
  `/sessions` 的参数规则正在改为 0 起编号，这里不测。

**`tests/input-texts.test.mjs`**（`/goal` 转交宿主的命令行）

- `/goal${S}finish the task`、`/goal${S}`、`/goal${S}${S}x` → 宿主依次收到
  `'/goal finish the task'`、`'/goal'`、`'/goal x'`。

**`tests/input-skills.test.mjs`**（skill 路径原文投递）

- `skillsList` 含 `demo`，输入 `/demo${S}one two` → `followup` 的文本恰为原文
  `/demo\u2005one two`（不改写），且无额外气泡。

**`tests/interactions-parse.test.mjs`**（没有代码改动的两条路径，各补一条断言）

- `parseQuestionAnswer('/reply${S}hello', {})` → `{ kind: 'reply', custom: 'hello' }`。
- `isEsc('/esc${S}')` → `true`。

## 7. 文档同步

- `src/input/slash.ts` 首行注释已随 §4.1 更新。
- `CHANGELOG.md`、`README` 由另一位设计者统一修改，本文不动。建议条目：命令名后的分隔符
  放宽为任意空白字符；`/goal` 带非 ASCII 空白时不再报「命令执行失败」。
- requirements / design 基线无需改动：requirements 已写明「空白指任意空白字符」，
  design 基线没有写具体正则。
