# 思考宽度、N 包裹、todo_write 与 apply_patch 渲染

> 状态：v3 已定稿（双评审意见已并入，裁决见 §9；v3 按需求方裁定把内容型输入工具的行数口径改为 `/show-tools-result`）
> 已被取代（部分）：思考宽度默认值改为 80、思考头标注行数、行数超限时不再追加 `...`，以
> [render-bash-inline-and-thinking-header.md](render-bash-inline-and-thinking-header.md) 为准；本文其余部分仍然有效。
> 2026-12-16：需求方第 3 稿已写入 `requirements/tools-and-rendering.md` §1 与 `requirements/tools/*.md`；其中 todo_write / apply_patch 的渲染格式、非预期工具调用不受 `/show-*` 正则影响、失败标记与错误文本等规则取代了本文 §3 的相应描述。当前代码仍是本文（v3）的行为，实现待按新需求更新。
> 范围：四项用户可见的小改动，互不依赖，合并为一个波次实现。
> 行为基线：[工具与渲染](../requirements/tools-and-rendering.md)、[命令与配置](../requirements/commands-and-config.md)；
> dsh-tui 事实：[dsh-tui 工具显示研究](../research/dsh-tui-tools.md)，本波次补充调研见 §8。

## 1. 目标

| # | 需求 | 现状问题 |
|---|---|---|
| A | `/show-thinking <on\|off> [行数 [宽度]]`：新增第三个位置参数「宽度」，默认 60，超出用 `...` 表示 | 思考每行宽度跟着配置 `textResultsLineWidth`（默认 10000），IM 里几乎不限宽 |
| B | `[任务]` 异步通知在 markdown 模式下用 ` ```text ` 包裹 | N 正文裸露，含 `*`/`_`/反引号等字符时 markdown 渲染错乱 |
| C | `todo_write` 专用渲染 | 走通用 fallback，参数显示成一行 JSON |
| D | `apply_patch` 专用渲染 | 走通用 fallback，整段 patch 以转义 JSON 挤在一行 |

## 2. 设计原则对照

本波次的每条取舍都以 [AGENTS.md](../../AGENTS.md) 三条原则为准绳：

1. **简单、闭环、不过度设计**：四项都只改 `render.ts` 及其上游偏好管道，不新增模块、不新增配置键、不引入 presenter/策略层；todo/apply_patch 的格式化函数与现有 bash/glob/present/job 同级（`toolCall` 内按名分发）。宽度沿用全仓唯一的宽度口径（安全整数 `>= 1`，同三个 `*LineWidth` 配置键），不借用行数口径；内容型输入工具的输入内容沿用既有的结果规则（`/show-tools-result`，默认 3 行），不引入新口径或硬编码上限。
2. **异常从简**：参数非法只回用法并保持旧设置（沿用现有口径）；todo/apply_patch 的参数形状不可解析时跳过该项或回退通用渲染，不报错、不补发提示；不校验 patch 语法（那是宿主的事），只做行级过滤。
3. **通用优秀设计**：宽度截断复用 `truncateLine`（经 `truncateText` 同时做行数与宽度），`...` 语义与全仓一致；markdown 包裹复用 `fenced()`（自带反引号串加长）；偏好字段的持久化/校验/快照沿 `showThinking` 既有管道各加一个字段。

## 3. 需求定义（用户可见）

### A. `/show-thinking <on|off> [行数 [宽度]]`

- 语法：三个位置参数。行数省略 = 3（不变）；宽度省略 = 60（默认值为需求方指定的产品决策）。
- 宽度语义：思考段每行最多 N 个字符，超出保留前 N 个字符并追加 `...`（`...` 不计入宽度）。合法值与配置键 `textResultsLineWidth` 同口径：安全整数且 `>= 1`；否则回 `用法：/show-thinking <on|off> [行数 [宽度]]`，保持旧设置。
- 回执（设置与无参查询同形）：`思考：on，最多 3 行，每行 60 字符。`
- 持久化：`~/.dsh-imi/window.json` 的 `showThinking` 增加 `maxWidth` 字段；旧文件缺该字段或值非法时取 60。
- 渲染：思考段（A 与 E 共用）每行按宽度截断；markdown 下先截断再加 `> ` 前缀（前缀不计宽，与现有规则一致）。行数规则不变（`0` 只显示头部，超出追加独立 `...` 行）。
- **有意变更**：配置键 `textResultsLineWidth` 的职责收窄为只管正文（A/E 的 text），不再作用于思考；思考默认宽度由「实际不限」变为 60。

### B. N 的 markdown 包裹

- markdown 模式下 N 统一为 `**[标签]**` + 空行 + ` ```text ` 包裹的正文；plain 模式不变（`[标签]` + 换行 + 正文）。
- 适用全部 N 来源（任务 / 子 agent / agent / team / webhook / schedule）：一条规则，不按来源分支。N 是宿主与工具产生的通知原文（含 `Output:` 原始输出），不是模型写的 markdown；K 摘要与 A 正文是模型文字，保持不包裹。
- **有意变更**：`[子 agent]` 的结论在 markdown 模式下也按原文（源码）显示，不再当 markdown 排版。
- 20 行上限、不应用宽度截断等规则不变。

### C. `todo_write`

- 调用头：plain `[todo_write] N 项`；markdown `**todo_write**(N 项)`。N 为 `todos` 数组长度（原始长度，不过滤）。
- 调用体：每个 todo 一行 `<符号><content>`，符号照 dsh-tui 待办面板：`● ` 进行中（in_progress）、`✓ ` 已完成（completed）、`○ ` 待办（pending）；顺序保持模型给出的顺序，不排序。`content` 不是字符串或 `status` 不在三值内的项跳过；`content` 内的空白折叠为单个空格，保证一项一行。
- 行数与宽度：清单是输入内容，按结果规则渲染（§3.E）——可见性与行数受 `/show-tools-result <正则> <行数>` 控制（行数默认 3，`-1` 不限、`0` 只显示头部，超出追加独立 `...` 行），每行按 `toolResultsLineWidth` 截断加 `...`；调用头仍受 `/show-tools` 控制。
- markdown：有正文时调用头 + 空行 + ` ```text ` 包裹；plain：调用头 + 单换行 + 行。正文为空（如 `todos` 为空数组或全部项被跳过）时只输出调用头。
- 结果：不变，仍按通用结果显示宿主文本（`Updated todo list: N pending, N in progress, N completed.`）。
- 可见性：调用头受 `/show-tools` 过滤（调用不可见时清单、结果都不渲染）；清单正文与结果文本受 `/show-tools-result` 过滤，正文不可见时只输出调用头。
- 与 dsh-tui 的差异：dsh-tui 的专用展示是常驻待办面板（由 `todo/write` 事件驱动，上限 8、可折叠）；IM 没有面板，映射为调用时一次性列出清单。不订阅 `todo/write` 会话事件、不维护面板状态。

### D. `apply_patch`

- 参数只有一个字段 `input`（patch 文本，通常为 `*** Begin Patch` … `*** End Patch`）。
- 调用头：按行前缀匹配文件头 `*** Add File: p` / `*** Update File: p` / `*** Delete File: p`（遇 `*** End Patch` 停止；不要求 `*** Begin Patch`/`*** End Patch` 存在）。目标 ≤ 3 个：`[apply_patch] a.ts, b.ts`；> 3 个：`[apply_patch] 4 个文件`。路径按 `argsLineWidth` 截断加 `...`。`input` 不是字符串或一个文件头都匹配不到时，回退现有通用调用渲染。`*** Move to:` 不单独解析（它以 `***` 开头，不会进入正文）。
- 调用体：patch 正文行——去掉 `***` 开头的行与 `@@` 开头的行后剩下的 `+`/`-`/上下文行，保持原顺序。行数与宽度同 C（`/show-tools-result` 行数、`toolResultsLineWidth`）；调用头里的路径仍按 `argsLineWidth` 截断。
- markdown：有正文时调用头 + 空行 + ` ```diff ` 包裹；plain：调用头 + 单换行 + 行；正文为空时只输出调用头。
- 结果与错误：不变（成功按通用结果显示宿主文本 `Success. Updated the following files:` 等；失败走现有 `[dsh错误：工具失败]` 路径）。
- 非预期工具调用（tools-and-rendering §7.1）复用同一调用渲染：正文的可见性与行数同样跟随 `/show-tools-result`，提示可能因此多行（默认 3 行正文 + `...`）或在正则不匹配时只剩调用头。这是 §7.1「不受 `/show-*` 影响」的唯一例外，接受，不另加分支。
- 与 dsh-tui 的差异：dsh-tui 用 `structuredPatch` 重算 hunk、8 行上限、单行 1000 字符，并以 `meta.diffs` 渲染结果；dsh-imi 直接展示 patch 自带的行（不实现 diff 算法），行数沿用 `/show-tools-result`、宽度沿用 `toolResultsLineWidth`，调用头里的路径仍按 `argsLineWidth` 截断。

### E. 内容型输入工具的输入内容按结果规则渲染

- 规则：write、edit、todo_write、apply_patch 这类工具的实质内容在输入参数里，结果只是确认。渲染时把输入内容当作结果对待：可见性、行数、宽度都按结果规则——`/show-tools-result <正则> <行数>` 与 `toolResultsLineWidth`，默认 3 行；调用头仍由 `/show-tools` 控制。
- 白名单：以 `render.ts` 内的常量 `CONTENT_INPUT_TOOLS`（write、edit、todo_write、apply_patch）管理这类工具，与 `FILE_TOOLS`/`SEARCH_TOOLS`/`JOB_TOOLS` 同级；不在名单里的工具一律不受影响，通用渲染工具的参数仍按 `/show-tools`。
- write / edit 的内容已经通过结果的 `meta.diffs` 按此规则显示，本次不改。
- B 块（调用）在结果到达前被 flush 时，正文照常显示并标注 callId；C 块（独立结果）没有调用参数，只显示宿主文本。
- todo_write / apply_patch 的内容来自调用参数，在调用体位置按结果规则显示（行数取 `/show-tools-result` 的行数，正文可见性取 `/show-tools-result` 的正则）；结果文本照旧按通用结果显示。
- `/show-tools <正则> <行数>` 的行数口径与回执文案不变（行数只对 bash 命令行生效）。

## 4. 实现设计

### A. 宽度管道（偏好 → 快照 → 渲染）

- `src/output/format.ts`：新增 `DEFAULT_THINKING_WIDTH = 60`。
- `src/window/display-prefs.ts`：`ShowThinkingState` / `PersistedWindowPrefs` / `snapshotOf` / `persistedOf` / `applyWindowPrefs` / `setShowThinking` 各加 `maxWidth`；校验复用 `format.positiveWidth`（全仓唯一的宽度口径：安全整数且 `>= MIN_WIDTH`，非法或缺省回 60），文件内原先与之重复的本地 `width()` 一并删除。
- `src/session/controller.ts`：`setShowThinking(enabled, maxLines, maxWidth)` 透传。
- `src/input/slash.ts`：`parseShowThinking` 正则改为 `^(on|off)(?:\s+(-?\d+))?(?:\s+(-?\d+))?$`；行数按「安全整数且 `>= -1`」、宽度按「安全整数且 `>= 1`」校验，返回 `{ enabled, maxLines, maxWidth }`。
- `src/input/texts.ts`：`SHOW_THINKING_USAGE` 改为新用法；`showThinkingValue(enabled, lines, width)` 输出 `思考：on，最多 3 行，每行 60 字符。`；`showToolsValue` 保持原文「命令行最多 N 行」（v2 工作区里的「参数最多」改动回退）。`src/input/command-catalog.ts` 的 `/show-tools` 描述同样保持原文「工具调用过滤/命令行行数」。
- `src/input/commands.ts`：`show-thinking` handler 传三参；无参查询读 `maxWidth`。
- `src/input/command-catalog.ts`：usage 改为 `[on/off] [行数] [宽度]`。
- `src/output/render.ts`：`RenderPrefs.showThinking` 加 `maxWidth?`；`thinkingPrefs` 返回 `maxWidth: value.maxWidth ?? DEFAULT_THINKING_WIDTH`（宽度只在入口校验：命令解析与偏好加载/设置两处，render 纯消费）；`renderAssistant` 中思考段改用 `truncateText(reasoning, maxLines, thinking.maxWidth)`。

### B/C/D/E. `src/output/render.ts`

- `renderN`：markdown 分支改为 `**[${label}]**\n\n${fenced(limited, 'text')}`。
- 新增常量 `CONTENT_INPUT_TOOLS` 与助手 `inputBody(name, lines, prefs)`：名单内才按结果规则出正文——`resultVisible(name, prefs)` 为假返回空串，否则 `truncateText(lines.join('\n'), resultLimit(prefs), toolResultsLineWidth(prefs))`；名单外返回空串。
- 新增 `todoCall(argsRaw, prefs)`：`parseArgs` 取 `todos`，取数组长度作 N；过滤出 `content` 为字符串且 `status` 在三值内的项，按状态取符号得到行；正文经 `inputBody(TODO, lines, prefs)`；正文为空只回头部。
- 新增 `applyPatchCall(argsRaw, prefs)`：`parseArgs` 取 `input`（非字符串 → 回退 `genericCall`）；`patchTargets(input)` 按行前缀匹配文件头生成调用头（匹配不到 → 回退 `genericCall`）；`patchBody(input)` 过滤 `***`/`@@` 行后经 `inputBody(APPLY_PATCH, lines, prefs)`；正文为空只回头部。
- `toolCall` 增加 `name === 'todo_write'` 与 `name === 'apply_patch'` 两个分支，与 bash/search/job/present/file 分支同级。
- 不改 `resultSection`、`renderToolUnit`、`renderUnexpected` 的行为（后者只补注释）、`machine.ts`、`blocks.ts`；C 块（独立结果）路径不受影响。

## 5. 验证

- 环境：`npm install --include=dev && npm run build && npm test`。本机基线 1977 / 1976 pass / 0 fail / 1 skip，合入后只增不减。
- 新增用例：
  - `tests/input-args.test.mjs`：`parseShowThinking` 三参、省略宽度（= 60）、宽度 `0`/`-1`/非整数/超大值回 null、多余空格、前导零。
  - `tests/render-assistant.test.mjs`：思考宽度截断（plain、markdown `> ` 前缀不计宽、`...` 标记、行数 `0`）。
  - `tests/render-tools.test.mjs`：N 的 markdown 包裹（含反引号串正文）；todo 头/符号/顺序/跳过非法项/行数 `-1`·`0`·超出/宽度截断/空清单只回头部/markdown fence；apply_patch 头（≤ 3、> 3、路径截断）、正文过滤 `***`/`@@`、行数与宽度、空正文只回头部、`input` 非字符串与无文件头回退通用、非预期调用路径的多行提示。
- 必改的既有断言：
  - `tests/render-async-compact.test.mjs` N9：markdown N golden 改为 fence 形状。
  - `tests/render-assistant.test.mjs` A22 / A25b：`textResultsLineWidth` 不再影响思考，改用 `maxWidth`；另保留一条「正文仍受 `textResultsLineWidth`」。
  - `tests/input-args.test.mjs`：`parseShowThinking` 的 `deepEqual` 与 `setShowThinking` 调用记录加 `maxWidth`。
  - `tests/session-settings.test.mjs`：快照加 `maxWidth`。
  - `tests/input-texts.test.mjs`、`tests/acceptance/input-commands.test.mjs`：`/show-thinking` 回执新文案。
  - `tests/render-tools.test.mjs`：todo / apply_patch 的行数改由 `showToolsResult.maxResultLines` 控制（默认 3 行 + `...`），`/show-tools-result` 正则不匹配时只回头部；`/show-tools` 行数不再影响二者。
  - 注意 `tests/render-tools.test.mjs` 的基础偏好里 `maxResultLines` 是 20：用默认偏好的断言要显式钉住行数；「正文隐藏而结果文本仍显示」在新规则下不可达，相关断言改为只回头部。
  - `tests/input-args.test.mjs`、`tests/input-texts.test.mjs`、`tests/helpers/golden-texts.mjs`、`tests/acceptance/input-commands.test.mjs`：`/show-tools` 回执与 `/help` 描述恢复「命令行」原文。
  - `tests/helpers/golden-texts.mjs`：`/help` 行 `[on/off] [行数] [宽度]` 与 `SHOW_THINKING_USAGE`。
- `npm run test:l4` 需要真实 DSH 环境，本波次不涉及链路改动，不作为合入门槛；有环境时顺带跑一遍比对。

## 6. 文档同步

- `docs/requirements/commands-and-config.md`：命令表与 §3 的 `/show-thinking` 语法、用法错误、回执；`/show-tools` 段恢复原文（行数只对 bash 命令行生效，回执「命令行最多 N 行」）；`/show-tools-result` 段补「也控制内容型输入工具（todo_write 清单、apply_patch patch 行）的输入内容，默认 3 行」；§5 `textResultsLineWidth` 说明去掉「思考」，`argsLineWidth` 说明保留 apply_patch 的调用头路径。
- `docs/requirements/tools-and-rendering.md`：§1 宽度归属（正文受 `textResultsLineWidth`，思考受 `/show-thinking` 宽度）并补「内容型输入工具（write、edit、todo_write、apply_patch）的输入内容按结果规则渲染」一句；§3.1 恢复「行数只对 bash 命令行生效」；§5.5 / §5.6 的行数与宽度改为 `/show-tools-result` 与 `toolResultsLineWidth`；§7.1 写明 todo_write / apply_patch 的正文是「不受 `/show-*` 影响」的例外；§8 思考宽度；§9 N 包裹；§11 表（`/show-thinking` 列数；`/show-tools` 恢复只管 bash；`/show-tools-result` 补输入内容）；已知限制补「宽度截断按 UTF-16 长度，可能切开 emoji」。
- `README.md` / `README.en.md`：命令列表（`/show-thinking [on/off] [lines] [width]`）、配置表 `textResultsLineWidth` 说明。
- `CHANGELOG.md` Unreleased：新增（`/show-thinking` 宽度参数；`todo_write`、`apply_patch` 专用渲染，输入内容按结果规则显示）、变更（N 在 markdown 下用 text fence 包裹，`[子 agent]` 结论按原文显示；思考默认宽度 60、`textResultsLineWidth` 不再作用于思考）。

## 7. 明确不做

- 不给 todo/apply_patch 增加 `/show-*` 以外的新配置键或新命令。
- 不校验 patch 语法、不实现 diff 算法、不渲染 apply_patch 结果的 `meta.diffs`、不单独解析 `*** Move to:`。
- 不订阅 `todo/write` 会话事件，不做待办面板或折叠状态。
- N 包裹不做按来源的例外；思考宽度不做按 markdown/plain 分别配置；宽度截断不改为按码点截断（全仓 `truncateLine` 共用，另开波次）。

## 8. 本波次调研要点（dsh-tui 0.21.2 / DSH 0.3.0-rc.2）

- `todo_write`：参数 `{ todos: [{ content, status: pending|in_progress|completed }] }`，整表替换；成功文本 `Updated todo list: N pending, N in progress, N completed.`；无 `presentResult`。dsh-tui 工具卡是 generic（标题 `Update todo list`），专用展示在 `GoalTodoPanel`：符号 `● `/`✓ `/`○ `，顺序保持，`MAX_TODOS = 8`。
- `apply_patch`：定义在 `@deepseek-ai/dsh-tool-fs`，参数 `{ input: string }`；`presentCall` 给 diff 卡（标题 `Apply patch (N files)`），dsh-tui 本地改写为 `Patch(a.ts, b.ts)` / `Patch(4 files)`；成功文本 `Success. Updated the following files:` + `A|M|D <path>`；`meta.diffs` 为 `{ path, oldText, newText }[]`；语法错误时 `presentCall` 为 undefined，dsh-tui 回退通用卡。
- 思考宽度在 dsh-tui 中没有对应研究（dsh-tui 思考按终端宽度折行），默认 60 是产品决策。

## 9. 评审裁决记录（双评审）

| 议题 | 评审意见 | 裁决 |
|---|---|---|
| 宽度是否允许 `-1`/`0` | 两位评审都指出与行数口径混用会自相矛盾（`-1` 不限、`0` 只剩 `...`） | 宽度只收安全整数 `>= 1`，与 `*LineWidth` 配置键同口径；不留特殊值 |
| N 包裹全部来源 | 同意统一规则；要求把 `[子 agent]` 结论按原文显示标为有意变更 | 采纳，写入 §3.B 与 CHANGELOG |
| todo 行数 | 两位评审都认为固定 20 与 apply_patch 复用 `/show-tools` 是两套口径 | （v2 裁决，已被下方 v3 裁决取代）todo 与 apply_patch 都复用 `/show-tools` 行数；`/show-tools` 文案改为「参数最多 N 行」 |
| todo 未知 `status` | 按 pending 显示会把异常吞成正常项 | 跳过该项；头部 N 仍用原始长度 |
| `*** Move to:` | 不是独立文件目标 | 不解析，不计数 |
| apply_patch 非预期调用多行 | 提示会因正文变多行 | 接受并写入 §3.D，不另加分支 |
| `*** Begin/End Patch` 缺失 | 应写明不依赖 | 采纳 §3.D 措辞 |
| UTF-16 截断切开 emoji | 全仓 `truncateLine` 共用，不建议本波次改 | 记入已知限制 |
| 内容型输入工具的行数口径（v3，需求方裁定） | 输入才是内容、结果只是确认的工具，输入参数应当当作结果对待：默认 3 行，受 `/show-tools-result` 控制；这类工具用白名单管理，通用渲染工具不涉及 | 以 `CONTENT_INPUT_TOOLS` 白名单 + `inputBody()` 助手落实：名单内工具的输入内容按结果规则（可见性、行数、宽度）；`/show-tools` 的口径与文案恢复原样；write / edit 已符合，不改；非预期调用路径是「不受 `/show-*` 影响」的例外 |
