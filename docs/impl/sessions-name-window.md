# /sessions 会话名称与参数化窗口（实现设计）

> 已被取代（部分）：编号改为从 0 起，`/sessions` 的参数规则与 `SessionsWindow` 合同以
> [trees-and-zero-based-numbering](trees-and-zero-based-numbering.md) 为准。本文的名称回退链、
> `sortedSessions`、先裁剪后消化仍然有效；涉及序号与参数规则的描述是改造前的记录，不再重写。
>
> 状态：已实现并通过全量测试与 code review（2026-12-15；review 无 P0/P1，P2-1
> live 回落测试与 P3 零 open 断言已补；`npm test` 1976 tests / 1975 pass / 0 fail /
> 1 skip（既有 skip），`npm run test:l4` 124 tests / 124 pass；含 SessionsWindow
> 类型位置修正——定义挪至 `src/session/controller.ts` 导出，见 §3/§4.1/§4.4 与 §11）。
> 行为依据：[commands-and-config](../requirements/commands-and-config.md) §3 `/sessions` 当前版、
> [window-and-sessions](../requirements/window-and-sessions.md) §4/§5 当前版
> （含 lead 2026-12-15 修正：回退链权威顺序 = dsh-tui 实际，即 title → 首条人类消息 → cwd 目录名）。
> 参考：dsh-tui `sessions/digest.ts`（标题获取）与 `sessions/list.ts`（列表消费）。
> 本设计遵守仓库 [AGENTS.md](../../AGENTS.md) 三条设计原则（简单优雅自洽不过度设计 / 异常从简 / 公共代码·SOLID·单一职责）。

## 0. 目标与硬约束

- **目标**：`/sessions` 每行显示会话名称（`session/title` → 首条人类消息 → cwd 目录名，读取失败按缺失）；参数化窗口（数量 / 全局序号区间）；序号坐标系升级为完整排序列表。
- **硬约束**：
  - `/resume <序号>` 序号语义不变：解析自**完整排序列表**（全局 1-based 坐标），与任意窗口显示的行号同一坐标系；`/resume` 序号路径零日志读取、零名称消化。
  - 输出流水线（queue/loop/send actor、FIFO、render）与事件架构零改动；`/sessions` 仍走 reply 实时路径、无 footer、markdown 空行连接白名单不变。
  - 排序逻辑不变：MRU stamp desc → createdAt desc → id asc，过滤 `origin=subagent`，`*` 标当前会话。
  - backends 零代码改动（命令目录是静态数据合同，`/` 联想自动跟进 usage 字段）。
  - 无新配置键、无新持久化文件；50 字符截断是固定规格。

## 1. 冻结规格（需求侧已定稿）

| 项 | 规格 |
|---|---|
| 无参 | 最近 10 个，最近使用在前；`*` 标当前会话 |
| 单参 `<数量>` | `>= 1` 整数，或 `-1`（全部） |
| 双参 `<开始> <结束>` | 全局排序闭区间；`开始>=1` 且 `结束>开始`；`-1` 在双参中非法 |
| 用法错误 | `用法：/sessions [<数量>|<开始> <结束>]`（超过两个参数、非整数、0、`-1` 以外负数、`结束<=开始` 均归此类）；不调 controller、不列出 |
| 窗口语义 | 越界收拢到实际数量（不回绕）；窗口内无会话回 `没有可恢复的会话。` |
| 序号 | 全局排序坐标（1-based）；窗口只裁显示行、不改行号；`/resume <序号>` 语义不变 |
| 行格式 | `* 1. <会话名称> · <完整 session id> · <cwd>`；cwd 缺失显示 `--`（现状） |
| 名称链 | `session/title`（最后一条非空生效）→ 首条人类消息 → cwd 目录名（兜底）；日志读取失败按缺失处理 |
| 名称整形 | 单行超长截断 50 字符（`previewOf` 现行口径：首个非空行、UTF-16 length、`…` 追加在预算外）；全链回退后仍为空显示 `--` |
| 消化时机 | 先排序裁剪、后消化：只对窗口内实际显示的行读日志（默认 10 → 最多 10 次；`-1` 才读全部） |

## 2. 决策表（对齐裁决 → 设计落地）

| # | lead 裁决 | 设计落地 |
|---|---|---|
| 1 | 回退链 = title → 首条人类消息 → cwd（对齐 dsh-tui 实际） | `title.ts` 两段纯函数：`digestTitle`（日志侧）+ `sessionName`（cwd 收口）；全量读下「tail last-wins ?? head first」退化为「遍历取最后一条非空 title」 |
| 2 | 宿主 API 全量读，不复刻字节窗口 | 复用 controller 既有 `readPersistedSession`（open→read→close），**不**改动 family 路径、不提取新 IO 原语 |
| 3 | `-1` 代价接受；先排序裁剪后消化 | `listSessions` 内 `full.slice(from, to)` 后逐行消化；无缓存、无渐进充实、无后台扫描 |
| 4 | 当前会话名称走 live 快照 | `eventsOfRow`：current 行先 `snapshotLiveEvents`（免持久化 IO，对齐 tree-list 先例）；live 不可得再落持久化读（与其它行同路径） |
| 5 | 口径细节 | human 宽判定在 `title.ts` 本地实现（对齐 dsh-tui `isHumanSource`：source 缺失/null 或 `kind==='user'`；**不**认 `agent/inbox/spliced`）；文本整形 = `textOfMessage` + `previewOf(_, 50)`；title 文本 trim 后为空视为缺失 |
| 6 | 空名称显示 `--` | controller 返回真实名称（可为 `''`）；`--` 映射在 input 渲染层（与 cwd 缺失 `?? '--'` 同层） |
| 7 | 用法文案定稿 | `texts.ts` 新增 `SESSIONS_USAGE` |
| 8 | `/resume` 解耦 | 抽内部 `sortedSessions()`（全量、无窗口、无消化）供 `listSessions` 与 `resume` 序号路径共用；`recentSessions` 去掉 `slice(0,10)` |
| 9 | 模块归属 | 新纯模块 `src/session/title.ts`；参数解析 `src/input/slash.ts`；controller 编排 |
| 10 | 整行不限宽 | 无宽度配置/整行截断；名称 50 上限 + id/cwd 现状原样输出，IM 客户端自然折行 |

## 3. 数据流

```text
/sessions <args>
  → commands.sessions：parseSessionsWindow(raw.trim())
        null → reply(SESSIONS_USAGE)，止（不调 controller）
  → controller.listSessions(window)                      # window = {from, to}，0 基左闭右开
      1. sessionPersistence.list()                       # 抛错 → {code:'error'}
      2. mru.read()（永不抛）+ recentSessions(...)        # 全量排序：过滤 subagent、标 current
      3. full.slice(window.from, window.to)               # 窗口裁剪；越界自然收拢；空 → items=[]
      4. 逐行（显示序，顺序 await）名称消化：
           current 行 → snapshotLiveEvents（live 快照）
                          └ 失败/无 active → 持久化读
           其余行     → readPersistedSession（open → read → close）
                          └ 抛错 → warn 一行日志 → 按缺失处理
           digestTitle(events) → sessionName(·, row.cwd)
      5. ok({ items: [{index, id, cwd, name, current}] }) # index = from + i + 1（全局坐标）
  → sessionsText 渲染：`${prefix}${index}. ${name} · ${id} · ${cwd ?? '--'}`
        name 为 '' → '--'；items 空 → NO_SESSIONS（没有可恢复的会话。）
  → reply（实时，markdown 下空行连接——既有机制）

/resume <序号>（既有路径，仅换数据源）：
  sortedSessions()（步骤 1–2，无窗口、无消化）→ full[index-1].id
```

要点：

- **参数语法全部收敛在 input 层**：controller 只收到 `{from, to}` 切片，语法盲（`-1`/默认 10/双参校验都不进 session 层）。类型 `SessionsWindow` 定义在 **session 层**（controller.ts 定义并导出，见 §4.4），input 层 `import type` 消费——依赖方向 input → session，与 tree spec（`TreeWindowSpec` 放 family.ts、commands.ts import）先例同向；`DEFAULT_SESSIONS_COUNT` 常量留在 slash.ts（无参默认是命令语义）。
- **排序裁剪先于消化**：读日志次数 = 显示行数；`-1` 时 = 会话总数（拍板接受）。
- **逐行顺序 await**：与 tree-list 的逐会话读取一致，无并发 fd 压力，代价可预期。

## 4. 模块划分与函数清单

### 4.1 `src/input/slash.ts`（参数解析，parseLineLimit 同款位置）

```ts
import type { SessionsWindow } from '../session/controller.js'   // 类型在 session 层定义（§4.4）

export const DEFAULT_SESSIONS_COUNT = 10

/**
 * /sessions 参数（args 已 trim）：
 * 空 → {0, DEFAULT_SESSIONS_COUNT}；单参 n（>=1 或 -1）→ {0, n} / {0, Infinity}；
 * 双参 a b（a>=1 且 b>a）→ {a-1, b}；其余 → null（用法错误）。
 */
export function parseSessionsWindow(args: string): SessionsWindow | null
```

解析规则（全部失败形态归 `null`）：

- token 切分：trim 后按 `/\s+/` 分割、去空 token。
- 整数 token 形态：`/^-?\d+$/`，`Number` 后须 `Number.isSafeInteger`（超大数归用法错误，对齐 `parsePositiveIndex` 纪律，避免 `1e+21` 失真）。
- 0 个 token → 默认 10；1 个 → `n === -1` → 全部，`n >= 1` → 数量，其余 null；2 个 → `a >= 1 && b > a`（`-1` 出现任一位置自然被这两条否决——`a=-1` 违反 `a>=1`、`b=-1` 违反 `b>a`，规则闭合无需特判）；>2 个 token → null。
- 单参 `0`、`-2`：不满足 `n>=1` 且非 `-1` → null。

### 4.2 `src/session/title.ts`（新纯模块：名称消化）

零 IO、零 DSH import（family.ts 风格）；只 import `node:path` 的 `basename` 与 family.ts 的 `previewOf`/`textOfMessage`/`FamilyEvent`。

```ts
/** 名称单行截断长度（需求固定规格：50 字符）。 */
export const SESSIONS_NAME_LIMIT = 50

/**
 * 日志侧名称：session/title 事件最后一条非空生效（last-wins）；
 * 缺失回退首条「有文本」的人类消息（user/message 且 human source）。
 * 返回 null = 日志侧无名称（调用方继续 cwd 回退）。
 */
export function digestTitle(events: readonly FamilyEvent[]): string | null

/**
 * 回退链收口：日志侧名称 → cwd 目录名（basename）。
 * 仍为空返回 ''（input 渲染 '--'）。
 */
export function sessionName(logTitle: string | null, cwd: string | null): string
```

`title.ts` 本地实现 human 宽判定 `isHumanSource`（对齐 dsh-tui）：`source` 为 undefined/null → true；为 object 且 `kind === 'user'` → true；否则 false。**不复用** family.ts 的严格 `isUserRow`（那是 `/rewind`「真实用户输入」口径，语义不同，两者有意并存）。

### 4.3 `src/window/mru.ts`

- `recentSessions(snapshots, mru, currentId)`：删去 `.slice(0, MAX_RECENT)` 与 `MAX_RECENT` 常量，返回**全量**排序结果；`RecentSession` 形状（`{id, cwd, current}`）与排序键不变；注释更新为「/sessions 窗口与 /resume 序号共用的全量排序」。

### 4.4 `src/session/controller.ts`

```ts
/** 全量排序（无截断、无名称）：listSessions 与 resume 序号路径共用。
 *  list() 抛错原样上抛由调用方映射；mru.read() 永不抛。 */
async function sortedSessions(): Promise<RecentSession[]>

/** /sessions 窗口化列表 + 逐行名称消化。
 *  ok({ items: Array<{ index; id; cwd; name; current }> })，index = 全局 1-based 序号。 */
async function listSessions(window: SessionsWindow): Promise<SessionResult>

/** 单行名称编排：live 快照 / 持久化读 → digestTitle → sessionName。失败按缺失。 */
async function nameOfRow(row: RecentSession): Promise<string>
async function eventsOfRow(row: RecentSession): Promise<readonly FamilyEvent[] | null>
```

- `resume()` 序号路径：`listSessions()` 调用替换为 `sortedSessions()` + try/catch；错误映射形状保持现状（`precheckFailed(safeString(reasonOf(e)) ?? '列表读取失败')`），越界判定从「> 截断 10」变为「> full.length」。
- `readPersistedSession` **原样复用**（sessions 消化只取 `.events`，`cut`/`member` 字段忽略）；family/tree 路径零改动。
- `SessionController` 接口：`listSessions(window: SessionsWindow)`（唯一签名变化）。`SessionsWindow` 接口在 **controller.ts 定义并导出**（`{from: number; to: number}`，0 基左闭右开，`to = Infinity` 表全部）——controller 是该合同的实现方，session 层不 import input；`slash.ts` 以 `import type` 消费。
- per-row 失败 warn 一行（`dsh-imi: read session "<id>" log for name failed: <原因>`；live 失败同款），对齐既有 warn 风格。

### 4.5 input 层

- `commands.ts` `sessions(raw)`：`parseSessionsWindow(raw.trim())` → null 回 `T.SESSIONS_USAGE`；否则 `session.listSessions(window)`（try/catch → `{code:'error'}`，与现状同款）→ `reply(sessionsText(res))`。
- `commands.ts` `sessionsText(res)`：行模板改为 `` `${prefix}${index}. ${name} · ${id} · ${cwd ?? '--'}` ``；`name` 非 string 或 `''` → `'--'`；`items` 空仍回 `NO_SESSIONS`；非 ok 仍 `logUnexpected` + `ERROR_COMMAND`。
- `texts.ts`：新增 `export const SESSIONS_USAGE = '用法：/sessions [<数量>|<开始> <结束>]'`。
- `command-catalog.ts`：`sessions` 条目补 `usage: '[<数量>|<开始> <结束>]'`（description 不变；/help 行与 backend `/` 联想自动跟进）。

## 5. 名称消化算法

```text
digestTitle(events):                        # events = 完整日志（含继承前缀），seq 升序
  title = null; prompt = null
  for event of events:
    if event.type === 'session/title':
      if typeof data.title === 'string':
        t = previewOf(data.title, 50)       # trim + 首个非空行 + 截断
        if t !== '': title = t              # last-wins；空白/非字符串 title 不覆盖已有
    elif event.type === 'user/message' 且 prompt === null:
      if isHumanSource(data.source):        # 缺失/null 或 kind==='user'
        p = previewOf(textOfMessage(data.content), 50)
        if p !== '': prompt = p             # 越过无文本的人类消息，继续扫描
  return title ?? prompt ?? null

sessionName(logTitle, cwd):
  if logTitle !== null 且 !== '': return logTitle
  return (cwd !== null 且 !== '') ? basename(cwd) : ''    # '' → input 渲染 '--'

nameOfRow(row):
  events = eventsOfRow(row)                 # null = 日志不可得（读取失败）
  return sessionName(events === null ? null : digestTitle(events), row.cwd)

eventsOfRow(row):
  if row.current === true 且 state.active !== null:
    try: return snapshotLiveEvents('sessions name')       # live 优先，免持久化 IO
    catch e: warn(...)                                    # 落持久化读（不直接判缺失）
  try: return (await readPersistedSession(row.id)).events
  catch e: warn(...); return null
```

设计说明：

- **title last-wins 的退化**：全量读无窗口盲区，「遍历取最后一条非空 title」严格强于 dsh-tui 的 tail/head 两窗近似；空白 title 视为缺失（对齐 dsh-tui `titleOf` 的 `text.trim().length === 0 → undefined`，不覆盖已见 title）。
- **首条人类消息含继承前缀**：分支（rewind/fork 副本）日志的复制历史照常参与——与 dsh-tui 从文件头扫描同义；副本的名称 = 祖先首条消息，符合「复制历史得到的普通会话」语义。
- **越过无文本的人类消息**：对齐 dsh-tui `prompt ??= human?.text`（文本缺失只置 hasHumanMessage、不定格 prompt）。
- **整形统一走 `previewOf(_, 50)`**：title 与 prompt 同一出口，天然保证单行（无 `\n`、已 trim、≤50+`…`），渲染层无需再整形。
- **current 行 live 优先**：对齐 tree-list「当前会话取 live 快照」先例；live 与持久化短暂不一致（title 刚写入未落盘）时以 live 为准。live 不可得（`snapshotEvents`/`events` 均缺失或 seq 违约）→ 落持久化读，与其它行同路径。

## 6. 失败路径（异常从简）

| 场景 | 行为 | 用户可见 |
|---|---|---|
| 参数非法 | `parseSessionsWindow` → null，不调 controller | `用法：/sessions [<数量>|<开始> <结束>]` |
| `list()` 抛错 | `{code:'error', reason}` | `[错误] 命令执行失败。`（现有映射不变） |
| 窗口空（含越界后为空） | `items: []` | `没有可恢复的会话。` |
| 单行 open 缺失/抛错、read 抛错、seq 违约 | `eventsOfRow` → null → 回退链 | 行正常显示，名称 = cwd 目录名；warn 一行日志 |
| current 行 live 快照不可得 | 落持久化读；再失败同上 | 同上 |
| 名称全链空 | `name: ''` | 行内名称位置显示 `--` |
| 无活动会话 | 全部行走持久化读；无 `*` 行 | 与现状一致 |
| `/resume` 列表读取失败 | `sortedSessions` 抛错 → `precheckFailed` | `恢复会话失败：<原因>。`（现状不变） |

- 不重试、不缓存、不渐进充实、不并发读；单行失败不影响其它行（逐行独立 catch）。
- 「`list()` 整体失败 = 命令错误」与「单行日志读取失败 = 该行按缺失」是两级刻意不同的口径（前者列表不可得，后者列表可得仅名称降级）。

## 7. 与 dsh-tui 的有意偏差清单

| # | 偏差 | 理由 |
|---|---|---|
| 1 | 读取机制：宿主 `persistence.open(id,'read')` 全量 events，非直读日志文件的 head(64KB)/tail(128KB) 字节窗口 | dsh-imi 声明的宿主面无文件路径可得（host.ts `SessionPersistenceService` 仅 `list` + 可选 `open`）；帧解码对 IM 插件属过度设计；tree-list 先例已接受全量读 |
| 2 | human 判定不认 `agent/inbox/spliced` 注入消息 | 全量读下 `user/message` 必然可见，spliced 无增益，从简 |
| 3 | 文本口径：`textOfMessage`（全部 text parts 以 `\n` 连接）+ `previewOf`（首个非空行）vs dsh-tui `textOfContent`（首个非空 text part / 字符串 content） | 复用 family.ts 现成组合；差异仅在「多 text block 且首个为空」「content 为纯字符串」的罕见日志，且被 previewOf 首非空行口径吸收 |
| 4 | 截断 50 在消化层完成（UTF-16 length、`…` 追加预算外）vs dsh-tui digest 不截断（TUI 显示层自管宽度） | 50 是 dsh-imi 需求固定规格；`previewOf` 现行口径 |
| 5 | 空名称显示 `--` vs dsh-tui 显示层 `basename(cwd) \|\| id 前 8 位` | 需求拍板（对齐 `/status` 缺失值惯例） |
| 6 | title 优先级「全量遍历 last-wins」vs dsh-tui「tail last-wins ?? head first」的窗口近似 | 全量读下退化为更强判定，无窗口盲区 |
| 7 | 无渐进充实/恢复队列/磁盘缓存（dsh-tui list.ts 的 scanWork/recovery 不搬） | AGENTS.md 不做可靠性额外功能；`/sessions` 一次性同步命令 |

## 8. 不变量

1. **序号 = 全局排序坐标**：排序键（stamp desc → createdAt desc → id asc）、subagent 过滤、`*` 标记不变；窗口与名称消化不改变排序与序号；行号永远来自完整列表位置，与显示窗口无关。
2. **`/resume <序号>` 与 `/sessions` 行号同源**：两者都解析自 `sortedSessions()` 的完整列表；`/resume` 序号路径零日志读取。
3. **名称消化失败永不影响行显示**：任何一行都渲染，名称沿回退链降级（`--` 是最低级）。
4. **消化代价 ∝ 显示行数**：只对窗口裁剪后的行读日志。
5. **名称恒为单行**：`previewOf` 出口保证（无 `\n`、已 trim、≤50+`…`）。
6. **输出/事件架构零触碰**：reply 实时路径、无 footer、markdown 空行连接白名单、running gate（`/sessions` 无 gate）全部现状。
7. **`readPersistedSession`/family 路径行为不变**：sessions 消化只读不改；tree-list/rewind/fork 零影响。
8. controller 保证 items 的 `index` 为安全正整数、`name` 为 string（可为 `''`）；渲染层对其余字段保持现有信任级别。

## 9. 测试计划

单元（`npm test` = build + tests/*.test.mjs + acceptance + backends）：

| 文件 | 内容 |
|---|---|
| `tests/input-slash.test.mjs` | `parseSessionsWindow`：空 → `{0,10}`；`5` → `{0,5}`；`-1` → `{0,Infinity}`；`3 7` → `{2,7}`；`1 1`/`0`/`-2`/`1.5`/`abc`/`7 3`/`1 -1`/`-1 5`/`1 2 3`/非安全整数/多余空白 → null |
| `tests/session-title.test.mjs`（新） | `digestTitle`：多条 title last-wins；空白 title 跳过且不覆盖；title 优先于 prompt；kind='user' 与 source 缺失都算 human；非 human source 跳过；越过无文本人类消息；多行消息取首个非空行；截断 50+`…`；全缺失 → null；空数组 → null。`sessionName`：cwd basename 回退；cwd null/`''` → `''`；`SESSIONS_NAME_LIMIT` |
| `tests/session-mru.test.mjs` | **改**「slices 10」断言 → 全量不截断（12 个快照返回 12 项；排序/subagent 过滤/current 标记断言保留） |
| `tests/session-controller.test.mjs` | `listSessions(window)`：range 起始 >1 时 `index` 从 `from+1` 起；窗口越界收拢；`list()` 抛错 → error；open 抛错/缺 read 面 → 名称回退 cwd 目录名；current 行走 live（fake agent 有 events）；**live 不可得（snapshotEvents 无函数面且 events 非数组）→ 回落持久化读**（§6 失败路径表的中间分支）；**新增**：>10 个快照时 `resume('12')` 命中第 12 个（去截断的回归锚点）；`resume('13')` 越界 → 零 open 调用（§8 不变量 2 的 /resume 零日志读取） |
| `tests/input-texts.test.mjs` | `/sessions` 文案：行含名称（`'* 1. <name> · s-1 · /work'`）；name `''` → `--`；用法错误文案；items 空 → `没有可恢复的会话。`。**改**现有精确断言 `'* 1. s-1 · /work'`、`'  1. b · --\n* 2. a · /a'` |
| `tests/input-helpers.mjs` | fake `listSessions(window)` 记录 window 并回显 `state.results.listSessions`；默认结果 items 补 `index`/`name` |
| `/help` 与命令目录断言 | `tests/input-texts.test.mjs` HELP 常量、`tests/helpers/golden-texts.mjs` `helpText()`（被 `input-markdown.test.mjs`、`tests/acceptance/input-commands.test.mjs` 复用）：`/sessions — 列出最近会话` → `/sessions [<数量>|<开始> <结束>] — 列出最近会话`；golden-texts 同步补 `SESSIONS_USAGE_TEXT` |

验收（L2，`tests/acceptance/`，fake host 的 persistence.open/read 与 `session.append` 均已可用）：

- 新 `sessions-window.test.mjs`（或并入 `session-family.test.mjs`）：
  - 无参默认行为 + `*` 标记 + 行格式三段；
  - `session.append('session/title', {title, messageSeqs, source})` → 行名 = title；追加第二条 → last-wins；
  - 无 title → 回退首条用户消息（首个非空行、截断）；无消息的空会话 → cwd 目录名；
  - `/sessions 2`、`/sessions -1`、`/sessions 3 5`（行号 3..5 全局编号）、`/sessions 8 15`（收拢）、`/sessions 20 30` → `没有可恢复的会话。`；
  - `/sessions 1 1`、`/sessions 0`、`/sessions -1 5`、`/sessions 1 2 3` → 用法错误；
  - `/resume <n>`（n>10，配合快照注入）与全局坐标一致。
- `tests/acceptance/session-family.test.mjs` `/fork` 用例的 `includes(id)` 断言天然兼容（行格式插名不破坏 includes）；可顺带断言副本行含名称。

L4（破坏性更新，必须改）：

- `tests/l4/window-session.test.mjs`「/sessions lists numbered sessions…」：行正则 `^\* 1\. ${id} · .+$` → 名称字段插在序号后，改为 `^\* 1\. .+ · ${id} · .+$`（两行同理）；`startsWith('* 1. ')` 保留。
- `tests/l4/tree-fork-rewind.test.mjs` `startsWith('* 1. ')` + `includes(...)` 兼容，无需改（执行验证即可）。
- `tests/l4/TEST-PLAN.md` P1-6 格式描述 `序号. id · cwd` → `序号. 名称 · id · cwd`（并补参数形式一句）。

## 10. 改动面全集

| 文件 | 改动 |
|---|---|
| `src/input/slash.ts` | +`SessionsWindow`/`DEFAULT_SESSIONS_COUNT`/`parseSessionsWindow` |
| `src/session/title.ts` | **新文件**：`SESSIONS_NAME_LIMIT`/`digestTitle`/`sessionName`/本地 `isHumanSource` |
| `src/window/mru.ts` | `recentSessions` 去 slice；删 `MAX_RECENT`；注释更新 |
| `src/session/controller.ts` | +`sortedSessions`/`nameOfRow`/`eventsOfRow`；`listSessions` 签名与实现；`resume` 序号路径换 `sortedSessions`；接口同步 |
| `src/input/commands.ts` | `sessions` handler 解析+用法错误；`sessionsText` 行格式 |
| `src/input/texts.ts` | +`SESSIONS_USAGE` |
| `src/input/command-catalog.ts` | `sessions` 条目 +usage |
| 测试 | §9 所列（含新 `session-title.test.mjs`、acceptance 新用例、`golden-texts.mjs` helpText/新 `SESSIONS_USAGE_TEXT`、l4 两处；`acceptance/session-switch.test.mjs` 的行格式断言为初版清单漏项，随实现同步） |
| 文档 | CHANGELOG Unreleased 条目已由 lead 写好；实现合入时可在「内部」节补一句「设计见 docs/impl/sessions-name-window.md」 |
| 需求/README 联动 | requirements（commands-and-config / window-and-sessions / definitions）与根 README/README.en 的 `/sessions` 条目由 lead 需求定稿**先行刷新**（工作区既有改动，非本实现产出）；acceptance 断言（session-switch 行格式、golden-texts helpText）随实现同步 |

**零改动**：`family.ts`、`host.ts`、`precheck.ts`、`presets/*`、`window/prefs.ts`、`window/cwd.ts`、`output/*`、`events/*`、`backends/*`、`config.ts`、`interactions/*`、`index.ts`（无新导出面）。

## 11. 复审裁定记录（2026-12-15，lead）

| # | 复审点 | 裁定 |
|---|---|---|
| 1 | `{from, to}` 切片合同 + controller 语法盲 | **认可**；修正一处：`SessionsWindow` 类型定义挪至 `src/session/controller.ts` 导出（controller 是合同实现方；slash.ts `import type` 消费；避免 session 层反向 import input 层），§3/§4.1/§4.4 已按此修订。`DEFAULT_SESSIONS_COUNT` 留 slash.ts（无参默认是命令语义）；`MAX_RECENT` 删除认可 |
| 2 | `readPersistedSession` 原样复用、不提取读取原语 | **认可**（提取是纯重构无行为收益；接口隔离让位于零 churn） |
| 3 | current 行 live 失败后落持久化读 | **认可**（live 与持久化是两个来源而非重试；current 行与其它行收敛同一路径） |
| 4 | items 契约三处形状（`index`/`name`/`--` 在渲染层） | **认可** |
| 5 | 越过无文本人类消息继续扫描 | **认可**（对齐 dsh-tui `prompt ??=`） |
| 6 | L4 破坏性更新 | **接受**：l4 断言与实现同 PR 修改、单独跑 `npm run test:l4`，lead 亲验 |
| 附 | `previewOf` 50+`…`（截断标记不占预算） | 接受（仓库通用规则，tools-and-rendering §1 同款），关闭 |
| 附 | `snapshotLiveEvents(label)` 签名 | 与现状一致（controller.ts L651，tree 路径同款调用），无出入 |
