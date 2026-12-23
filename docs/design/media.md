# 媒体：图片与文件

> 本文是 dsh-imi 图片 / 文件支持的整体设计与接口设计：数据流、核心内部接口、临时文件规则、
> 输出抽图规则、失败语义、决策记录。core↔backend 的合同条款在
> [backend 合同](backend-contract.md)（§1/§2/§16），用户可见行为在
> [需求 · 媒体](../requirements/media.md)，DSH 侧事实在
> [研究 · 图片 / 文件附件](../research/dsh-attachments.md)。

## 0. 纲领（大方向，已定，不改；细节以本文其余章节为准）

**需求**

- 支持文本、图片、文件输入，对标 dsh-web / dsh-desktop：一次输入可多图 + 多文件 + 文本。
- 语义：一次用户发送 IM 消息 == 一次 dsh-web/desktop/tui 发送 == 一次 `backend.input()` ==
  一次 `steer/followup`（命令、审批 / 问卷答案不投递，是例外）。
- 触发命令时只看正文，引用内容丢弃（命令 / 答案无视 quote）。
- 图片输出：`assistant/message` text 里的 `![]()` 原位显示为图片。
- 文件输出：`present` 工具成功结果输出为文件。
- `/pending [add]` 允许文字 + 图片 + 文件；`/pending list` 可打印图片，文件只回复文件名。

**调研结论**（依据见研究文档）

- `steer/followup` 接受 text / image / file 块；图片与文件在消息里都是**内容寻址引用**
  （`attachmentId: sha256:…`，不是数据库索引）。
- 图片 / 文件经 **admission**（校验 → 归一化 → fsync 落盘 → 返回引用）进入 DSH 附件库，
  按 sha256 去重。
- dsh-web 输入：可一次多图 + 多文件 + 一段文字，**不支持图文交错**（附件在前、文字在后）；
  可输入大文件（流式、无上限）。

**设计**

- `input(bubble: Bubble, quote: Bubble)`（两参必填，`[]` 表示空，至少一个非空）；`imi_backend_send(bubble: Bubble)`。
- `Bubble` = 有序的 text / image / file 部件，可多个、可交错；不出现连续 text（调用方保证，
  被调用方不检查）；一个 Bubble 对应一个逻辑气泡。
- 核心把 quote + bubble 合并为一条 `UserMessage`：quote 在前，正文非空时其 text 每行加 `> `，
  正文为空（只 `@bot` + 引用）时不加 `> `、原样作为用户消息；媒体一并入库。
- 平台不支持交错时 backend 自行拆分真实消息并保序——纯 backend 行为，不写进合同；语义仍是
  一个逻辑气泡。backend 不感知 footer。
- 核心输出不变：仍是今天的逻辑气泡，只是把正文里的 `![]()` 原位换成图片部件、`present`
  结果换成文件部件，其余仍是文本，footer 自然在末尾。
- 入站临时文件在 `~/.dsh-imi/inbound/<进程 uuid>/`，由核心经 `stage` 写入、入库后删除。

## 1. 定位与范围

dsh-imi 把 IM 的图片 / 文件接到 DSH 的附件子系统（`ctx.attachments`）上，自己**不做**
转码、预览、压缩、持久化——这些全由 DSH 负责（"只做界面，不做能力"）。

本期只做两条入站、两条出站，其它一切仍是纯文本：

| 方向 | 来源 | 去向 |
|---|---|---|
| 入站 | 用户气泡里的图片 / 文件（backend 下载） | DSH 附件库 → `UserMessage` 的 image / file 块 → `steer/followup` |
| 出站 | 模型正文 `![alt](本地绝对路径)` | 原位替换为图片部件 |
| 出站 | `present` 声明的文件 | 文件部件 |

**不转发**：`read_image` / MCP / computer-use 等 `tool/result` 里的 image 块（那是模型"看图"的输入，不是给用户的交付）、thinking、子 agent 结果。`read_image` 仍走通用文本渲染。

## 2. 数据流

### 2.1 入站

```text
IM 平台事件（文字 + 图片 + 文件）
  │ backend：全部过滤通过后 → 图片下载成字节 data；文件 context.stage(name, 下载流) → 临时路径
  │ backend：剔 @bot；被引用消息的内容作为 quote（Bubble，不加 >；媒体与正文同一套约定）
  ▼
input(bubble, quote)                                     同步入队（合同 §2；保序义务在 backend）
  ▼
事件队列 { type:'inbound', bubble, quote }             原始字节 / 临时路径随事件驻留（quote 缺省为 []）
  ▼ loop
handleInput(bubble, quote)                             核心不检查、不合并部件（不变量由 backend 保证）
  ├ 交互模态：只看 bubble、无视 quote；不是「恰好一个 text」→ 无效答案（审批重发提示 / 问卷回指导）
  │            discardStaged(bubble, quote)
  ├ 命令：bubble[0] 是 text 且匹配 /<命令> 才算命令；命令要求 bubble 恰好一个 text，否则回错误不执行
  │        命令无视 quote；discardStaged(bubble, quote)
  │        唯一例外 /pending [add]：允许带媒体 → admitBubble(attachments, [], [{text: 命令里的文字}, ...媒体部件], logger) → queuedMeta → deliverQueued（§4.5）
  └ 投递 → admitBubble(attachments, quote, bubble, logger)
        image.data → 魔数嗅探 → saveImage（逐张，失败该张占位）
        file.path → createReadStream → saveFileStream（逐 chunk，不聚合）
        quote 的 text 每行加 "> "（正文为空时不加、原样）；合并相邻 text；每个 path 部件入库后 unlink
  ▼
deliverMessage(content)  →  agent.steer / followup 一次（三条投递路径与同步段不变）
  ▼
failed > 0 → reply(文案见需求 · 媒体)
```

DSH 接手后：`user/message` 落日志（引用，不含字节）；LLM adapter 在请求组装时
`readImageRequest` 投影图片，`projectFilesToText` 把 file 块投影成可读路径句柄。这些
dsh-imi 都不碰。

取舍：backend 串行"下载 → stage → input"意味着一个大文件的下载会阻塞同一 backend 后续
输入（含 `/status`）。这是"一次气泡 = 一次输入、按到达序处理"的直接代价，接受；平台
下载上限天然限界了阻塞时长。

### 2.2 出站

```text
assistant/message 事件 → FIFO（与今天相同）
tool/result（present）   → FIFO
  ▼
render(block, prefs, readable)                        每块渲染成 BubblePart[]
  │ A 块正文：text 里的 ![]() 原位换成 { type:'image', path }（§5.1）
  │ present：可读的 Presented 路径 → { type:'file', path }（§5.2）
  │ 其余（thinking / 工具段 / 其它块）仍是 text 部件
  ▼
flushFifo：各块 parts 按序拼接，块间插 separator text 部件，追加 { text: footer }，合并相邻 text
  ▼
一次 enqueue(bubble) = 一次 imi_backend_send = 一个逻辑气泡
  ▼
backend：逐部件按序发送；文本分段；媒体上传与不支持交错时的拆分由 backend 决定（backends/README §5）
```

## 3. 接口

### 3.1 合同类型（`src/backends.ts`，backend `import type` 引用）

`Bubble` / `BubblePart` / `BackendContext { logger, input, stage }` / `BackendModule.send(bubble)`
见 [backend 合同 §1/§2/§16](backend-contract.md)，此处不重复。

一个纯函数：`textBubble(text): Bubble`（实时旁路、状态气泡、失败补偿用）。

### 3.2 核心内部面（本地视图类型，`src/host.ts` 约定：不引入 DSH 类型包）

```ts
// ctx.attachments 使用面：只为入站 admission 与 /pending list 出图
interface ImageAttachmentRef { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string }
interface FileAttachmentRef  { attachmentId: string; name: string; bytes: number }
interface AttachmentService {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<ImageAttachmentRef>
  saveFileStream(input: { data: AsyncIterable<Uint8Array>; name?: string }): Promise<FileAttachmentRef>
  imageHostPath(ref: ImageAttachmentRef): string | undefined   // attachment-local 返回归一化图的宿主路径；基类默认 undefined
}
// HostContext 加 attachments；src/index.ts inject 加 'attachments'（dsh-base 已含 attachment-local，缺失即加载失败）

// 投递给宿主的 UserMessage（放宽本地收窄视图）
type UserContent = Array<
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: ImageAttachmentRef }
  | { type: 'file'; attachment: FileAttachmentRef }>
interface UserMessage { id: string; role: 'user'; content: UserContent; source: { kind: 'user' } }
// makeUserMessage(content) 取代 makeUserMessage(text)；deliverMessage(deps, content) / deliverQueued(deps, content) 三条路径不变

// 事件队列
| { type: 'inbound'; bubble: Bubble; quote: Bubble }     // quote 缺省归一为 []，部件不做任何加工

// 输出侧注入
interface MachineDeps {
  send: (bubble: Bubble) => boolean | Promise<boolean>
  readable?: (path: string) => boolean        // 默认宿主 statSync().isFile()；SSH 工作区天然 false
}
// Core.sendRealtime(bubble: Bubble)：string 入参自动包 textBubble；reply()/ERROR/WARN 文案零改动

// 渲染：readable 作为第三参注入，render 仍是纯函数
render(block, prefs, readable?): BubblePart[]   // 空数组 = 该块不进发送链
interface ToolModule { …; media?: (result: ToolResult, argsRaw: string | undefined, readable?: (path: string) => boolean) => BubblePart[] }

// /pending 台账
interface PendingMark {
  no: number; text: string
  images: ReadonlyArray<{ type: 'image'; path: string }>   // /pending 路径在 input/index.ts 由 imageHostPath 解析（queuedMeta）
  files: readonly string[]                                  // 只列文件名
}
```

## 4. 入站设计

### 4.1 backend 侧（合同 §2/§16）

- 图片：下载成 `Uint8Array` → `{ type:'image', data, mediaType?, name? }`。受 DSH 单图 50 MiB
  上限约束（超限由 DSH 拒绝 → 占位），字节进内存可接受。
- 文件：下载流原样交 `context.stage(name, stream)` → `{ type:'file', path, name? }`，任意大小。
  `stage` 只在全部过滤通过后调用；reject 时 backend 按自己的下载失败策略处理（backends/README §5.3，留一行文字占位），
  核心保证不留半写文件。
- `input()` 必须在下载 / `stage` 完成后调用；保序义务在 backend（按到达序串行）。

### 4.2 核心路由（`src/input/index.ts`）

- `handleInput(bubble, quote)` 替代 `handleInput(text)`；空判从 `text.trim()===''` 改为
  "bubble 与 quote 都没有非空 text 部件且没有媒体部件"才丢弃（暂存文件一并删）；正文没有
  可见部件时规范化为 `[]` 交给下游，下游用 `bubble.length === 0` 判定「正文为空」。
- 核心假定两个 Bubble 都满足「不连续 text」不变量（合同 §16，backend 保证），不做检查、
  不做合并；下面的「恰好一个 text 部件」就是字面的 `length === 1 && [0].type === 'text'`。
- **交互模态**（审批 / 问卷）：只看 `bubble`，**无视 `quote`**；正文为空（只 `@bot` + 引用）
  时静默丢弃、不按无效答案处理；否则 `bubble` 必须恰好一个 text 部件且没有媒体，不满足
  按无效答案处理（审批重发提示 / 问卷回指导气泡，与今天的无效输入路径相同）；合法时
  答案 = `bubble[0].text`，不再剥 `> ` 行。两个气泡的媒体都不入库，`discardStaged(bubble, quote)`。
- **命令**：只有 `bubble[0]` 是 text 且 `parseSlash` 命中已注册命令才算命令（`[{image},
  {text:'/status'}]` 是普通消息）；命令**无视 `quote`**（引用着提示消息发 `/status` 照常
  执行）；`bubble` 必须恰好一个 text 部件，否则回 `[错误] 命令不接受附件。` 不执行；
  媒体不入库，`discardStaged(bubble, quote)`。唯一例外 `/pending [add]`（§4.5）。
- 投递：`admitBubble`（内部已 unlink）→ `deliverMessage(content)`。`ensureSession` 失败时
  暂存文件已删、已入库的附件成为 DSH 附件库里的孤儿（永不自动删除，与 Web 端 prompt 已
  admission 后 agent 被 dispose 的情形相同），不另处理。
- **admission 是 await**：`inputBegin` / `noteUser` / 零间隔原因都在 admission 之后才发生，
  大文件入库期间不开零间隔、不 flush FIFO；`/pending` 的 `inTurn()` 门禁在 admission 前
  检查，admission 后**不复查**（回合此时已结束也照常 followup，宿主 inbox 下个 run 领取）。
  "同一同步段禁止 await"的纪律从 admission 之后开始算。
- `lifecycle.inputCallback`：非数组 / 未知部件类型 → 先 `discardStaged` 气泡里合法的 `path`
  部件，再 warn + 忽略；已关闭 → 忽略并 `discardStaged`。
- shutdown 丢弃队列里的 inbound 事件：其暂存文件随进程目录在 `shutdown` 时整目录删除，
  不逐条 `discardStaged`。`/esc`、会话切换不涉及（admission 在 `handleInput` 内已完成，
  文件已 unlink）。

### 4.3 admission（新模块 `src/input/media.ts`）

```ts
admitBubble(attachments: AttachmentService, quote: Bubble, bubble: Bubble, logger: Logger): Promise<{ content: UserContent; failed: number }>
queuedMeta(attachments: AttachmentService, text: string, content: UserContent): QueuedMeta   // 只有 /pending 路径调用
```

- 按 `[...quote, ...bubble]` 逐部件处理，输出顺序 = 输入顺序。只返回 `content` 与 `failed`；
  图片宿主路径不在这里解析（普通投递用不到），只有 `/pending` 路径再对 content 调 `queuedMeta`。
- `image.data`：读出字节后**总是**按魔数嗅探（PNG / JPEG / GIF / WEBP，与 DSH `read-image.ts`
  同款），`mediaType = 嗅探结果 ?? 部件声明`，仍为空 → 占位；然后 `saveImage`，**逐张**
  try/catch，失败只占位该张（一张坏图不拖累同消息的好图；一张声明错也只拖累自己）。
- `file.path` → `createReadStream` → `saveFileStream`（逐 chunk，不聚合）。
- 占位文案：`[图片 #k: 未入库]`，`k` 是该图在合并后序列里 image 部件的 1-based 序号；
  `[文件 <name>: 未入库]`，`name` 缺省取 `basename(path)`。原因只记日志，`failed++`。
- 每个 `path` 部件在入库成功或失败后 `unlink`（删不掉只记日志，残留随 shutdown 的 cleanup 消失）。
- 最后把来自 quote 的 text 部件 `trimEnd` 后每行加 `> `（正文为空时不加、原样；backend 的旧 quote 可能带尾换行），合并相邻的
  text 块（引用只有文字、正文也只有文字时 `'> 引用\n正文'` 是一个块；引用带图时是
  `[text('> 引用'), image, text('正文')]`；两张都失败时占位与前后文字也合并成一块）。

### 4.4 临时文件与 `stage`

| 项 | 规则 |
|---|---|
| 模块 | 新 `src/input/stage.ts`：`createStage(attachments 无关, opts)` → `{ stage, discardStaged, cleanup }`；`createRuntime` 创建，shutdown / `cleanupPartial` 调 `cleanup` |
| 目录 | `~/.dsh-imi/inbound/<进程 uuid>/`：多个 bot 进程共用 `~/.dsh-imi`，每进程一个子目录互不干扰。不带会话 id——backend 不知道会话 id，且暂存发生在会话可能尚未创建时 |
| 命名 | `<uuid>-<消毒后的 name>`；`name` 只取 basename、去路径分隔符、限长（只服务 `ls` 调试，显示名随部件的 `name` 单独传给核心） |
| 写入方 | 只有核心（`stage` 实现）；backend 不写磁盘（`backends/README` §8 不变） |
| `stage(name, data: AsyncIterable<Uint8Array>): Promise<string>` | 逐 chunk 写入 + fsync 后返回绝对路径；Node `Readable`（字节模式，勿 `setEncoding`）与 Web `ReadableStream` 都是异步可迭代；reject（磁盘满、写失败、已关闭）时保证不留半写文件 |
| 删除点 | ① `admitBubble` 内每个 path 部件入库后；② 模态 / 命令 / 非法气泡 / 已关闭的迟到输入的 `discardStaged(...bubbles)`；③ `cleanup`：`shutdown` 时在 `backend.stop()` **之后**整目录 `rm -rf`（否则在途 `stage` 会在删除后重建文件）；启动失败的 `cleanupPartial` 同样删 |
| 不做 | 启动清扫（崩溃残留与 DSH 自己的 `attachments/v1/tmp` 同性质，不清）、TTL、跨进程协调（AGENTS.md：不做恢复 / 清理类可靠性功能） |

### 4.5 `/pending [add]` 带媒体

- `/pending [add]` 是投递路径而非普通命令。排队消息的内容 = 命令里的文字 `args.text` + 气泡里的非 text
  部件（不是整个 bubble）：`admitBubble(attachments, [], [{ text: args.text }, ...媒体部件], logger)` →
  `queuedMeta` → `deliverQueued(deps, content, queued)`。`inputBegin` 的 `queued` 选项是
  `QueuedMeta { text, images, files }`（`PendingMark` = `QueuedMeta` + 编号）：index.ts 注入的 `deliverQueued`
  在 admission 之后对 content 里每个图片引用调 `imageHostPath` 解析成 `{ type:'image', path }`（返回
  `undefined` 或抛错则跳过该图），文件只记 `name`。admission 是 await：之后 `isClosed()` 直接返回；
  `currentAgent() === null` 回 `[INFO] 消息已丢弃。`、不回列表（门禁在 admission 前检查过，不复查）。
- `/pending list` 渲染：每项 `<编号>. <正文首行>`（有文件时追加 `📎 <name>`，多个用逗号）
  一个 text 部件；该项有图片时紧跟 `{ type:'image', path }`；合并相邻 text。
- `add` 受理回复仍"等同 `/pending list`"（图片一并发出），不特判。
- 入库失败的附件以文字占位进排队消息，`failed > 0` 同样回 `[附件] N 个附件未入库…`。

## 5. 出站设计

### 5.1 正文抽图（render 层，`textSection(text, prefs, readable)`）

只对 `assistant/message` 的 **text 块**做（reasoning、attempt 不抽：attempt 渲染时不传
`readable`），与 `markdown` 配置无关——模型写 `![]()` 是 DSH 系统提示引导的，不管 imi
开不开 markdown 渲染文字里都有。

规则：
1. 按 fenced 代码块（``` ``` ```）切段，只对非代码段扫描；行内 code（反引号）里的不抽。
2. 语法：`![alt](path)`、`![alt](<path with spaces>)`，允许尾随 ` "title"`（DSH 提示词要求
   模型用尖括号包路径）。
3. 只抽**本地绝对路径**（`/` 或盘符开头）；`http(s):`、`data:`、相对路径保留原文。
4. `readable(path)` 为假或未注入 → 保留原文（用户看到 alt 与路径，而不是一个"未发送"占位）。
5. 命中则整段 `![]()` 移出文字，原位插 `{ type:'image', path }`（alt 非空时作 `name`）；
   前后文字各成一个 text 部件（各自 `stripBlankEdges` + 按宽度截断），空的不留。
   只抽图不抽文件链接（文件交付走 `present`，避免自动发大文件）。

### 5.2 present 文件

- `ToolModule.media(result, argsRaw, readable)`：`presentedPaths(result.text)` 过滤
  `isAbsolute && readable` → 每个路径一个 `{ type:'file', path, name: basename }`。
  `Presented <path>` 文本行照常渲染（可读性由注入的 `readable` 做 `stat`，渲染器不读文件）。
- 文件部件**不受 `/show-tools` / `/show-tools-result` 控制**：`media()` 在 `renderToolUnit`
  的 `callVisible` 门之外计算——工具卡可以隐藏，交付物不隐藏。
- 一律 `file`，png 也一样：与正文内联图形成语义区分。backend 可按平台把图片扩展名的 file
  升级成 photo，那是平台知识。不订阅 `deliverables/presented` 事件。

### 5.3 渲染与 flush

- `render(block, prefs, readable?)` 返回 `BubblePart[]`（原 `string`）：A 块的正文经
  `textSection` 变成 text / image 交错的部件，thinking / 工具段 / 其它块仍是 text 部件；
  `AssistantBlock.text` / `AttemptBlock.text` 仍是 `string`，形状不变。
- **空判定**：块为空 = 去掉空白 text 部件后没有部件（既无非空文字也无媒体）。`finalize()`
  与 `flushFifo` 的 `trim()===''` 判空改为这个规则。
- `FifoItem { id, parts, metrics }`（原 `text`）；send-actor 队列项是 `bubble`；
  `/output-interval` 聚合 = 各块 parts 按序拼接。聚合 / 非聚合、临时零间隔、保序规则不变。
  "footer 的 tps/ttft 取最后一个非空块" = 最后一个 `parts.length > 0` 的项。
- flush 最后：各块 parts 拼接，块间插 separator text 部件，追加 `{ type:'text', text: footer }`，
  然后合并相邻的 text 部件。无媒体时结果就是 `[text(正文 + footer)]`，与今天的 `send(text)`
  完全等价；以媒体结尾时 footer 自然成为最后一个 text 部件——不需要特例。
- 核心是出站的调用方，受不变量约束：交给 `send` 的 bubble 不出现连续 text。

### 5.4 backend 物理拆分

拆分是 backend 的事（合同 §1 只要求按顺序发出；细节在 `backends/README` §5）；媒体上传
发不出去时降级继续发、返回 `true`（降级方式是 backend 自己的事，backends/README §5.2）。核心只保证产出的 `Bubble` 顺序正确、不变量成立。

## 6. 失败语义

| 场景 | 行为 | 用户看到 |
|---|---|---|
| 入站图片入库失败（格式 / 大小 / 损坏） | 该张变文本占位交给模型，同消息其它图片与文件照常；`failed > 0` 另回一条 | `[附件] N 个附件未入库，已以文字占位交给模型。` |
| 入站文件入库失败（读不到 / 存储失败） | 同上 | 同上 |
| 入站文件 > 平台能下载的上限 | backend 拿不到流，不进气泡，留一行文字占位 | 模型转述 `[文件 <name>: 平台不支持下载]` |
| 出站图片 / 文件读不到 | `readable` 判假 → 原文保留 / 只剩 `Presented` 文字行 | 模型写的 `![alt](path)` 原样 |
| 出站媒体上传失败（超平台上限 / 平台拒绝） | 该部件原位文本占位，后续继续，`send` 返回 `true` | `[图片 未发送]` / `[文件 <name> 未发送]` |
| 出站文本部件发送失败 | `send` 返回 `false` | 现有 `[发送失败] 消息未送达。` |
| 命令带附件（`bubble[0]` 是 `/xxx` 且还有其它部件） | 不执行；`discardStaged` | `[错误] 命令不接受附件。` |
| 审批 / 问卷答案带附件或多个部件 | 按无效答案处理；`discardStaged` | 与今天的无效输入相同 |
| 命令 / 答案带引用 | 无视 `quote`，照常解析正文；引用的暂存文件删 | 与不带引用相同 |
| `/pending [add]` 带附件入库失败 | 占位进排队消息，照常排队 | `[附件] N 个附件未入库…` |
| `/rewind` / `/trees` 遇到纯媒体的用户消息 | 预览回退 `（无正文）`（与 assistant 行口径一致）；输入框编辑气泡只还原文字，不带媒体 | `（无正文）` |
| 会话标题（`title.ts`）遇到纯媒体的首条用户消息 | 沿用现状：`textOfMessage` 只取 text 块，得空标题后按既有规则回退 | 与今天相同 |
| 进程崩溃留下 `inbound/<进程 uuid>/` | 正常退出时删除；崩溃残留不清扫 | 无 |

## 7. 决策记录

| 决策 | 否决的备选 | 理由 |
|---|---|---|
| admission 放核心（backend 只给字节 / 临时路径） | 放各 backend；放 `backends/shared` helper | 9 个真实 backend 零 DSH 词汇、零磁盘代码；失败有现成 `reply()` 回路；与 DSH 官方 IM 包"平台层只给引用、宿主层入库"同构；总代码最少 |
| `Bubble = BubblePart[]` 有序数组；入站图片 `data`、文件 `path`，出站只有 `path` | `{text, media[]}` 两段式；DSH `PromptContentPart` 线格式；入站 `data｜path` 双变体 | 与 `UserMessage.content` 同形（admit = 逐部件 map）；保留交错顺序；线格式为 RPC 设计；入站每种媒体只有一种载荷，admit / discard 少一半分支 |
| 图片逐张 `saveImage`，失败该张占位 | 整批 `saveImages` + `validateImage` 分拣重入库；整批直接占位 | 一个 for + try/catch 最少代码，同样满足"该附件占位、其它照常"；分拣要解码 2–3 次；逐张时声明错只拖累自己 |
| `quote: Bubble`（无引用传 `[]`），backend 不加 `> `；命令 / 答案无视 quote | `quote?: string`（backend 拼 `> ` 行，核心剥行取答案） | 引用可带图（"这张图是什么"直接问）；backend 不需要知道 `> ` 惯例；模态解析不再依赖剥行，正文以 `>` 开头也不会被误剥 |
| Bubble 不变量：不出现连续 text 部件，调用方保证（入站 backend、出站核心）、被调用方不检查 | 允许连续 text；消费方合并兜底 | "第一个部件是不是 text""是否恰好一个 text"要有确定含义；调用方保证、被调用方不检查，不做防御性代码 |
| `stage` 由核心注入，目录 `~/.dsh-imi/inbound/<进程 uuid>/` 不带会话 id | backend 直接写临时文件；带上会话 id；`os.tmpdir()`；DSH `attachments/v1/tmp` | §8 不改、backend 零 fs 代码；backend 不知道会话 id 且暂存早于会话创建；`~/.dsh-imi` 已是核心的目录；多个 bot 进程共用 `~/.dsh-imi`，进程子目录互不干扰 |
| 进程目录运行时建、`shutdown` 整目录删；不做启动清扫 / TTL | 启动清空整个 `inbound/`（会误删同机其它 bot 进程的在途文件）；dsh-im 式 TTL 清扫器 | AGENTS.md 不做恢复 / 清理类可靠性功能；崩溃残留与 DSH 自己的 `attachments/v1/tmp` 同性质，不清 |
| 入站不设大小上限，文件走流式 | 统一硬上限 50 MiB + 拒绝（DSH 官方 IM 做法） | dsh-web 对话框可传任意大文件，不少平台也能收发大文件；`saveFileStream` 逐 chunk 不聚合，内存与文件大小无关 |
| 出站只转两处（正文 `![]()`、present） | 转发 `read_image` / MCP / computer-use 的 image 块 | 那是模型"看图"的输入，转发只会刷屏；TG 群 15 条/分钟预算 |
| 输出布局交错：现有气泡里把 `![]()` 原位换成图片部件，其余不变 | 媒体在前、正文在后 | 保留模型"文字穿插图片"的表达；flush / 聚合逻辑不动，footer 作为一个 text 部件追加后与相邻 text 合并 |
| 抽图与 present 媒体都在 render 做，`readable` 作第三参注入 | 在 `makeAssistant` 事件时刻抽图、`ToolModule.media` 挂在 render | 每块只 render 一次；`renderAssistant` 只面对 `text: string` 一种形状；`readable` 一条管道；仍是纯函数 |
| `mediaType` 可选，核心嗅探 | 必填；信任声明值 | wecom 等平台入站图只给 `url + aeskey` 无 mime；DSH 会把声明值与解码字节比对，声明错会被拒 |
| `/pending list` 用 `imageHostPath` 出图，`/pending` 路径 admission 后解析存进 `QueuedMeta` | 列表时再 `readImage` 读字节；只显示 `[图片]` 占位；`admitBubble` 一并解析 | 不读字节、列表渲染不依赖 attachments；普通投递不为用不到的路径多调一次；纲领要求可打印图片 |
| backend 串行"下载 → stage → input"，大文件阻塞后续输入 | 每条消息独立下载、core 侧重排 | 保序义务已在 backend（合同 §2）；平台下载上限天然限界阻塞时长 |
| 全部 9 个真实 backend 实现（telegram / feishu / qq / wechat / wecom / dingtalk / discord / slack / whatsapp）；fake-tui 只做签名切换、不做媒体 | 一次做完 11 个 | fake-tui 是本地联调工具，媒体占位文本足够；各 backend 的平台事实与偏离记录在各自设计文档的媒体一节 |

## 8. 与其它文档的关系

- 合同条款：[backend 合同 §1/§2/§4/§5/§6/§12/§13/§14/§16](backend-contract.md)
- 用户可见行为：[需求 · 媒体](../requirements/media.md)；输入分流
  [需求 · 输入](../requirements/input-turn-control.md)；footer [需求 · 底栏](../requirements/status-footer.md)；
  `/pending` [需求 · 命令与配置](../requirements/commands-and-config.md)
- 事件队列 / send actor：[事件队列与处理循环](output-flow.md)（`enqueue(text)` → `enqueue(bubble)`，其余不变）
- DSH 事实：[研究 · 图片 / 文件附件](../research/dsh-attachments.md)
