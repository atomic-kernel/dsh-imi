# 工具渲染模块化与内容型输入工具渲染

> 状态：已实现（v2，双评审意见已并入，裁决见 §8；代码评审后的修正：结果气泡路径只对内容型工具传 argsRaw、确认句按首行比对、查表用 Object.hasOwn、read/present 专属函数移回各自文件）
> 需求基线：[工具与渲染](../requirements/tools-and-rendering.md) §1–§7、§11、§13、§14 与 `docs/requirements/tools/*.md`（17 个专用工具一工具一文件）。
> 取代：[thinking-width-and-tool-rendering](thinking-width-and-tool-rendering.md) 中关于 todo_write / apply_patch 渲染格式、非预期调用例外、失败标记的描述（A/B 两项仍有效）。

## 1. 目标

1. 实现 `requirements/tools-and-rendering.md` 的三段式渲染（调用头 / 内容 / 结果文本）与 8 个内容型输入工具（write、edit、apply_patch、todo_write、subagent、send_message、create_goal、update_goal）的专用渲染。
2. 代码结构对应文档结构：专用工具的渲染放到 `src/output/tools/`，一个工具一个文件；`render.ts` 只保留对所有工具生效的通用管道。

## 2. 设计原则对照

1. **简单、闭环、不过度设计**：
   - 所有专用工具共用**一个接口、一张分发表**（§4.1），就是现有 `toolCall`/`resultSection` 已经在用的两个函数形状；既有 8 个工具（bash、read、glob、grep、present、job_output、job_kill、job_list）的渲染代码**原样搬迁**进各自文件，不改写、不套新抽象，行为不变（只有失败标记文案随全局更换）。
   - 8 个内容型输入工具按新需求实现：工具文件只负责「从参数和结果取出字段」（视图），预算、宽度、markdown 包裹、拼接、失败显示由一个共用适配器完成（§4.2–§4.4）。不引入 presenter 层、策略注册器或插件机制。
2. **异常从简**：参数或结果形状不符时退回通用渲染（调用侧、结果侧各自独立判断）或省略该字段，不报错、不补提示；失败只显示标记与错误文本。
3. **通用优秀设计**：内容型工具的预算/宽度/包裹/拼接只有适配器一份实现；信封解析、路径来源等跨工具复用的小函数放 `tools/shared.ts`；每个工具文件单一职责。既有工具的 section 保持各自现有实现，不在本波次重写。

## 3. 目录与职责

```text
src/output/
├─ render.ts            通用管道：分发、可见性、失败、结果气泡（C）、非预期/未结束、A/E/N/K、通用兜底
├─ format.ts / truncate.ts / texts.ts / footer.ts   失败标记常量改值，其余不变
├─ blocks.ts / calls.ts / machine.ts                调用登记带上 argsRaw；未结束调用的两条补充（§4.6）
└─ tools/
   ├─ index.ts        分发表 TOOL_MODULES 与内容型工具名单 CONTENT_TOOLS
   ├─ shared.ts       参数解析、信封解析、路径来源、头部字段拼接等跨工具小函数
   ├─ content.ts      内容型工具的共用适配器：视图 → { call, section }，预算/宽度/包裹/拼接/失败
   ├─ types.ts        内容型工具的视图接口
   ├─ bash.ts read.ts glob.ts grep.ts present.ts job_output.ts job_kill.ts job_list.ts   （原样搬迁）
   ├─ pwsh.ts          pwsh 与 bash 同形（DSH 侧 deliberate twin）：bash.ts 的 defineShellTool 工厂，只换工具名与 fence 语言
   └─ write.ts edit.ts apply_patch.ts todo_write.ts subagent.ts send_message.ts create_goal.ts update_goal.ts
```

依赖方向单向：`render.ts → tools/index.ts → tools/*.ts → tools/shared.ts → format.ts/truncate.ts`；工具文件不 import `render.ts`。`render.ts` 里上一波次的 `CONTENT_INPUT_TOOLS`、`inputBody`、`joinCallBody` 及 todo/apply_patch 旧实现一并删除，由新模块取代。

## 4. 设计

### 4.1 单一接口与分发表

```ts
// tools/index.ts
export interface ToolModule {
  /** 调用头（bash 含命令行）。result 供 read 取 meta.path；没并入结果时为 undefined。返回 undefined = 调用退回通用渲染。 */
  call(argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs): string | undefined
  /** 结果正文：并入时（standalone=false）与结果气泡（standalone=true，无 argsRaw 或有）。返回 undefined = 结果退回通用渲染。 */
  section(result: ToolResult, prefs: RenderPrefs, standalone: boolean, argsRaw?: string): string | undefined
}
export const TOOL_MODULES: Record<string, ToolModule>
export const CONTENT_TOOLS: ReadonlySet<string>   // 8 个内容型输入工具
```

- 既有工具的 `call`/`section` 就是现在 `render.ts` 的 `bashCall/bashSection`、`fileCall/fileSection`（read 分支）、`searchCall/globSection/grepSection`、`presentCall/presentSection`、`jobCall/jobOutputSection`，逐字搬迁。
- 内容型工具由 `tools/content.ts` 的 `defineContentTool(view, bubble?)` 生成同形状的 `{ call, section }`，所以 `render.ts` 的 `toolCall`/`resultSection`/`renderC`/`renderUnexpected` 仍只查一张表、走同一条路径；callId 标注继续用现有的 `headerWithCallId`（内容型工具的调用头形状与既有工具一致：plain `[name] 字段`，markdown `**name**(字段)`，字段为空时只有工具名）。

### 4.2 内容型工具的视图接口

```ts
// tools/types.ts
export interface HeaderField { text: string; code?: boolean; truncate?: boolean }
// code：markdown 下用行内代码（标识符）；truncate：按 argsLineWidth 截断。apply_patch 的多路径由其视图先逐个截断再合成一个 code 字段。
export interface ContentSegment { title?: string; lines: string[]; lang: 'diff' | 'text' }
// title：markdown 下单独成行并用行内代码的文件行（apply_patch）；lines：已含 -/+/○ 等前缀的内容行。
export interface ToolView {
  header: { fields: HeaderField[]; sep?: string }          // sep 默认 ", "；subagent 用 " · "
  content?: ContentSegment[]                                 // 多段按显示顺序先到先得占同一预算
  resultText?: string                                        // 并入成功时放在内容后的确认句/状态句（已按取舍规则处理，可多行）
}
export interface BubbleView { content?: ContentSegment[]; fileLines?: string[]; status?: string }
// 结果气泡正文：content 占预算且受正则控制（goal 工具）；fileLines 不占额度、不受正则控制、不截断，markdown 下每行行内代码（apply_patch）；status 为不占额度的状态句。
export interface ContentTool {
  /** result 为 undefined = 调用气泡；有 result = 并入结果（成功或失败，失败由适配器处理，视图不必判断）。返回 undefined = 调用退回通用渲染。 */
  view(argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs): ToolView | undefined
  /** 并入成功时的结果文本（确认句/状态句取舍）；返回 undefined = 结果退回通用渲染。 */
  resultText?(result: ToolResult, prefs: RenderPrefs): string | undefined
  /** 结果气泡（没并入结果）正文；缺省 = 宿主正文（空时 `(no output)`）。 */
  bubble?(result: ToolResult, argsRaw: string | undefined, prefs: RenderPrefs): BubbleView | undefined
}
```

各工具只做字段提取与规则判断（细则以 `requirements/tools/<name>.md` 为准）：

| 工具 | header.fields | content（有 result / 无 result） | resultText（并入成功） | bubble |
|---|---|---|---|---|
| write | 文件名（meta.path → 信封 → 参数；code） | 有：`meta.diffs` 非空取 diff 行（跳空行），否则参数 `content` 的 `+` 行；无：`content` 的 `+` 行 | 信封 `<content>` 文本，否则整段宿主正文 | 信封 `<content>` 文本，否则宿主正文 |
| edit | 文件名（meta.path → 参数；code） | 有：`meta.diffs`（跳空行），为空则无；无：`old_string` 的 `-` 行 + `new_string` 的 `+` 行 | 宿主成功句 | 缺省 |
| apply_patch | ≤3 个路径合成一个 code 字段 / `N 个文件`；无文件头返回 undefined | 每个文件一段：title = 文件行（`A`/`M`/`D` 从文件头推出，`Move to` 显示原路径），lines = 该文件 diff 行；宿主结果里 patch 找不到的文件在末尾只出 title；有无 result 相同 | 首行去首尾空白后为 `Success. Updated the following files:` 时省略首行，其后 `A `/`M `/`D ` 行不再作为状态句，其余行为状态句；否则整段作状态句 | fileLines = 文件行（patch 顺序，多出的排后）+ status |
| todo_write | 并入成功：确认句首行；否则 `N 项`（todos 原始长度）；todos 非数组返回 undefined | 清单行（跳过非法项） | 无（进入 header） | 缺省 |
| subagent | `name`（code）· `description`（truncate）；name 缺省时只有 description | `prompt` 行 | 宿主文本去首尾空白后与 `started subagent <name>` 逐字相等且 header 有名字时省略；否则保留 | 缺省 |
| send_message | `agent`（code）；非字符串返回 undefined | `message` 行 | 与 `message delivered to agent <agent>` 逐字相等时省略；否则保留 | 缺省 |
| create_goal | 无字段 | 只来自结果：`objective` 行（JSON 解析失败或形状不符时 `resultText` 与 `bubble` 都返回 undefined → 结果退回通用渲染） | 无 | content = `objective` 行 |
| update_goal | `action`（code） | 只来自结果：`<phase> · <objective>`；`{"goal":null}` 时无内容、状态句 `[错误] goal 不存在。` | 同左的状态句 | 同左 |

### 4.3 适配器（tools/content.ts）

`call(argsRaw, result, prefs)`：

- `view = tool.view(argsRaw, result, prefs)`；undefined → 返回 undefined（调用退回通用）。
- 调用头：字段各自处理（`truncate` → `truncateLine(…, argsLineWidth)`；`code` → markdown 行内代码），用 `sep` 连接；plain `[name] 字段`，markdown `**name**(字段)`，字段为空时只有工具名（callId 由 `headerWithCallId` 注入，随工具名加粗）。
- 内容：`result === undefined`（调用气泡）或并入成功时，由 `content` 段扁平化后统一处理——`resultVisible(name, prefs)` 为假则不显示；否则按 `resultLimit` 选行、逐行 `toolResultsLineWidth` 截断，超出加独立 `...` 行；再按段分组还原，markdown 下每段有可见行时出一个 ```` ```diff ````/```` ```text ```` 块（title 行在块外、行内代码），没有任何行进入额度的段只输出 title 行，不生成空块或只含 `...` 的块。截断恰好落在段边界时 `...` 单独成行（markdown 下普通文本行），落在段内部时作为该块最后一行。plain 下各行按顺序换行连接。
- 并入成功时调用 = 调用头 + 内容 + `resultText`（单行 markdown 下行内代码，多行整段 ```` ```text ````；不占预算、不截断）。并入失败时 `resultSection` 先于分发走失败路径，适配器不参与。

`section(result, prefs, standalone, argsRaw)`：

- `standalone = false`（并入）：返回 `resultText` 对应的文本（内容已在 `call` 中输出）。
- `standalone = true`（结果气泡）：`bubble = tool.bubble?.(result, argsRaw, prefs) ?? 缺省`；返回 `fileLines`（各行 plain 原样 / markdown 行内代码）、`content`（占预算、受正则控制）、`status`（单行行内代码、多行 text 块）的拼接；缺省且宿主正文为空时 `(no output)`。

### 4.4 render.ts 的通用管道改动

- `toolCall`/`resultSection`/`renderC`/`renderUnexpected` 改为查 `TOOL_MODULES`；`ask_user_question` 与通用兜底不变。
- 可见性：`resultSection` 对 `CONTENT_TOOLS` 中的工具不再因 `resultVisible` 为假而整体短路（确认句、状态句、apply_patch 文件行不受正则控制；内容由适配器自己按正则隐藏）；其它工具保持现有短路。
- 结果气泡（C）：内容型工具在正则不匹配或行数为 0 时，只要 `section` 能产出正文就照常发出；正文为空（既无确认句、状态句，也无内容）时只剩 `[工具结果] name(callId)` 一行也发出。其它工具的 C 规则不变。
- 非预期工具调用：沿用现有路径（`toolCall(name, argsRaw, undefined, { ...prefs, markdown: false, showToolsResult: { ...prefs.showToolsResult, pattern: /.*/ } })` 后去掉开头的 `[name]`），因此内容型工具的 WARNING 行之后自然带内容行，不受正则影响、行数仍取 `/show-tools-result`、markdown 下按 plain。非预期调用的**结果**仍按现有 `[WARNING：非预期工具结果]` 提示处理，不产生结果气泡。
- 失败：标记改为 `[工具执行失败]` / `**工具执行失败**`（`format.ts` 常量改值），对所有工具生效。错误文本的组成按「本次调用是否退回了通用渲染」选择：内容型工具且调用未退回时，第一行 `name: code — reason`（`error.name` 与 `error.code` 都有才有），其后接宿主正文每一行，两者都没有时 `（未知错误）`；其它情况沿用现有规则（`name: code — detail`，缺字段用结果文本）。两条路径共用同一个「标记 + 预算内错误文本 + markdown 包裹」的拼装函数，只有错误行的来源不同；标记不占预算，错误文本占预算并按 `toolResultsLineWidth` 截断，正则不匹配时内容、错误文本与标记都不显示、只剩调用头。
- 删除上一波次在 `render.ts` 内的 `CONTENT_INPUT_TOOLS`、`inputBody`、`joinCallBody` 与 todo/apply_patch 实现。

### 4.5 预算与宽度（适配器统一执行）

- 占行数额度（`/show-tools-result` 行数，默认 3）：内容行、错误文本行、apply_patch 结果气泡里的 `content`；`...` 不占。不占额度：调用头、`resultText`、`[工具执行失败]` 标记、apply_patch 结果气泡的 `fileLines` 与 `status`。
- 宽度：内容与错误文本 `toolResultsLineWidth`（按显示后的整行计算，前缀计入）；调用头里 `truncate` 字段 `argsLineWidth`；`resultText`、`status`、`fileLines` 不截断。
- 行数计算：先去掉每个文本字段末尾的换行再按换行分行；来自参数的行保留空行；`meta.diffs` 跳过空行。

### 4.6 调用登记与未结束调用（machine.ts / calls.ts / blocks.ts）

- `CallRecord` 增加 `argsRaw?: string`：`setTool` 的三个登记点（A 段、独立 B、非预期调用）都带上 `call.arguments` 的原始文本；`makeResult` 把它写进 `ResultBlock.argsRaw?`，供 apply_patch 的结果气泡决定文件行顺序。
- 未结束工具调用（需求 §7.2）在现有「window/FIFO 里的 B 输出一行警告」之外补两条：① 调用块此前已发出（登记记录的 block 已 done）时，在 step/end 时另起一条实时警告；② 调用段已并入 A 但 A 尚未发出时，把该段标为未结束，`renderAssistant` 用警告行替换这一段。两条都复用现有的 `[WARNING：非预期未结束工具调用] <工具名>(callId: …)` 文案，不显示内容。

## 5. 验证

- `npm run build && npm test`。
- 冻结不变的既有用例：bash（B*）、read、glob、grep、present、job_* 的全部 golden，`render-assistant`、`render-stream`、`render-metrics`、`render-footer`、`render-format`、`render-truncate`，以及 acceptance/l4 中与工具渲染无关的用例。
- 只改失败标记的既有用例：含 `[dsh错误：工具失败]` / `**dsh错误：工具失败**` 的断言（`render-tools`、acceptance、l4 的 golden）。
- 重写的既有用例：`render-tools` 中 write/edit（并入时内容来源与确认句位置）、todo_write、apply_patch、C 块（C7/C10 等）相关断言。
- 新增用例按 `requirements/tools/<name>.md` 的示例逐条断言（plain 与 markdown）：每个内容型工具至少覆盖「并入成功 / 并入失败 / 没并入结果两条气泡 / 退回通用渲染 / 非预期调用」；apply_patch 另覆盖预算 5/3/1/0 行、正则不匹配、`*** Move to:`、宿主多出的文件行、中途停止、截断时 `...` 的三种位置；goal 工具覆盖 `{"goal":null}` 与 JSON 形状不符；machine 级用例：三个登记点的 argsRaw 透传到 C、未结束调用的两条补充。
- `npm run test:l4` 不作为门槛。

## 6. 文档同步

- 实现完成后 `CHANGELOG.md` Unreleased：新增（8 个内容型输入工具专用渲染）、变更（失败标记改为 `[工具执行失败]`；非预期工具调用不再受 `/show-*` 正则影响；apply_patch / todo_write / write / edit 的渲染按新需求；未结束工具调用的两条补充提示）、内部（工具渲染改为 `src/output/tools/` 一工具一文件）。

## 7. 明确不做

- 不把既有 8 个工具改写成视图接口（行为不变就不重写）。
- 不为工具渲染新增配置键、命令或 `/show-*` 之外的开关。
- 不解析 patch 语法（只按行前缀识别文件头与 `@@`），不实现 diff 算法。
- 不处理 `ask_user_question`（问卷专用格式不变）；非预期调用的结果不产生结果气泡。

## 8. 评审裁决记录

| 议题 | 评审意见 | 裁决 |
|---|---|---|
| 两类模块两张表 | 会让 render.ts 出现四对重复（调用头形状、callId 注入、可见性、非预期调用） | 收敛为单一接口、单张分发表；内容型工具由适配器生成同形状模块，callId 继续用 `headerWithCallId` |
| `view` 返回 undefined 的语义 | 表达不了「只有结果退回通用」（goal 工具） | 调用侧（`view`）与结果侧（`resultText`/`bubble`）各自独立返回 undefined |
| 结果气泡的文件行 | 占预算、受正则控制与需求相反 | `BubbleView` 拆成 `content`（占、受）、`fileLines`（不占、不受、各行内代码）、`status` |
| write 的结果气泡 | 缺省会打出整段信封 | write 自带 `bubble`，取信封 `<content>` |
| apply_patch 多块 diff | 管道按行前缀切块会把工具特例泄漏进管道，且可能误判 | 视图产出多段 `{ title, lines }`，适配器先扁平化做预算再按段分组 |
| legacy `call` 签名 | 缺 `result` 则 read 取不到 `meta.path` | 签名加 `result` |
| 非预期调用入口 | 未定义 | 复用现有路径，只把 `/show-tools-result` 的正则置为恒匹配 |
| 未结束调用 | 现有实现只有一条 | 补「已发出的调用块另起警告」「并入 A 的段替换为警告」两条 |
| 错误文本两种组成 | 需求明确其它工具不变 | 保留两种，按「本次调用是否退回通用渲染」选择 |
| `name: code — reason` 的方括号 | 需求无方括号 | 去掉 |
