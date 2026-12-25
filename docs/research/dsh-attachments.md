# DSH 图片 / 文件附件研究（attachment 子系统）

> 研究记录，按 DSH dsh-v0.4.0-alpha.1（`DSH` = /tmp/dsh-tag，git tag `dsh-v0.4.0-alpha.1` 的 checkout）核验
> （2026-12-24）：三条链路、日志形状与官方 `experimental/im` 的做法全部成立，引用为 tag checkout 的
> TS 源码位置，行号在 checkout 内逐一验证。路径缩写见 [README](README.md)。
> 本文只描述 DSH 的行为，不是 dsh-imi 的需求或设计；dsh-imi 的取舍写在 `docs/design`。
> §8 列出 dsh-imi 现状与差距（事实），供设计时参考。

## 1. 总览：三条链路

| 链路 | 入口 | 落点 | 模型看到什么 |
|---|---|---|---|
| A. 输入图片 | 浏览器 prompt 带 base64 图 | `ctx.attachments.admitPromptContent()` → user message `image` block | 原生图片（vision 模型）或 `[image omitted …]` 文本（纯文本模型） |
| B. 输入文件 | `ctx.fileUploads.upload()` / `admitEncodedFile()` | user message `file` block | 永远是文本句柄：`[File "x.pdf" (N bytes, sha256:…): verbatim read-only copy saved at "/path"…]` |
| C. 输出图片/文件 | `read_image` 工具 / 正文 `![](/abs/path)` / `present` 工具 | `tool/result` 的 `image` block；文件路径 | 工具自己产出的 `image` block；文件路径链接 |

所有二进制都由 **`ctx.attachments`（`AttachmentStore`）** 这一个服务持有；会话日志里只放**引用**（`ImageAttachmentRef` / `FileAttachmentRef`），不放 URL、临时路径或 base64。

## 2. 核心：`ctx.attachments`（`AttachmentStore`）

- 抽象 seam：`DSH/packages/attachment/attachment/src/index.ts`；类型：`types.ts`；本地实现：`packages/attachment/attachment-local/src/index.ts`。
- **dsh-base 已内置**：`DSH/packages/bundle/base/cordis.patch.yml:167-168`（`id: attachment-local`），dsh-imi 用的就是 dsh-base，所以 `ctx.attachments` 在 imi 进程里已经存在。
- 存储：`<DSH_HOME>/attachments/v1/objects/<sha256 前 2 位>/<sha256>`，内容寻址去重，**永不自动删除**；图片按 EXIF 转正、去元数据、总像素 ≤ 2048×2048、长边 ≤ 8192、编码 ≤ 4 MiB 归一化（alpha → WebP，否则 JPEG，`attachment-local/src/encoding.ts:33-34`）。
- 限制（admission 时才检查）：每消息 ≤ 20 张、≤ 200 MiB；单张 ≤ 50 MiB、≤ 6400 万像素、单边 ≤ 65535；格式 `image/png | jpeg | webp | gif`（`attachment/src/types.ts:8`）。

两种引用（`attachment/src/types.ts:11-46`）：

```ts
interface ImageAttachmentRef { attachmentId: `sha256:…`; mediaType; bytes; width; height; name?; originalDimensions? }
interface FileAttachmentRef  { attachmentId: `sha256:…`; name; bytes }
```

imi 会用到的方法（`docs/subsystems/attachment.md` Cordis API）：

| 方法 | 作用 |
|---|---|
| `saveImages([{data, mediaType, name?}])` | 校验 + 归一化 + 落盘，返回 `ImageAttachmentRef[]`（批量全过才写：抽象层 `attachment/src/index.ts:116-123` 先 `validateImage` 全部；本地实现 `attachment-local/src/index.ts:232-240` 先 `Promise.all(prepareImageFile)` 再逐个 commit——一张不过整批抛错，错误不指明哪张） |
| `saveFile({data, name?})` / `admitEncodedFile({data: base64, name?})` | 逐字节保存文件 |
| `readImage(ref)` | 读回并校验（digest / 格式 / 尺寸），返回 `{ref, data: Uint8Array}` |
| `readFileStream(ref)` / `fileHostPath(ref)` | 读文件字节 / 宿主路径 |
| `imageHostPath(ref)` | 归一化图片的宿主绝对路径 |
| `admitPromptContent(parts)` | 把 base64 图换成持久引用（Web prompt 路径用） |
| `saveFileStream({data: AsyncIterable<Uint8Array>, name?})` | 逐 chunk 写暂存 + 增量 sha256，不聚合、带背压，文件任意大小（`attachment-local/src/file-store.ts:115-140`，逐 chunk 循环在 `store.ts:308-347`）；Web 浏览器上传走这条路，无大小上限 |
| `imageLimits` | 部署限制（`maxImageBytes` 等） |

落盘细节（`attachment-local/src/store.ts:308-387`）：先写 `$DSH_HOME/attachments/v1/tmp/<uuid>`（`O_EXCL` 0600，逐 chunk，`fsync`），再 `link()` 到 `file-objects/<前2位>/<sha256>`（`EEXIST` 时比对摘要去重），成功后 `unlink` 暂存名；文件另在 `files/<前2位>/<sha256>/<name>` 建一个硬链接别名（`file-store.ts:79-84` 的路径布局、`store.ts:271` 的 `publishImmutableAlias`）。`tmp/` 没有启动清扫，崩溃残留永久留存；`objects/`、`file-objects/`、`cache/attachments/request-images/` 均不自动删除。

## 3. 链路 A：输入图片（Web / Desktop）

### 3.1 浏览器 → Host

`PromptContentPart = text | { type:'image', mediaType, data: base64, name? }`（`attachment/src/types.ts:100-107`）。大图先走 `ctx.fileUploads.uploadImageStream()` 拿 receipt，再在 prompt 里引用 receipt。

浏览器侧的实际发送（`DSH/packages/client/ui-conversation/src/client/service.ts:282-288,309-320`）：图片未走上传则 `encodeImage(file)` 内联 base64，否则用 `receiptId`；`content = [...attachments, {type:'text', text}]`，`session.prompt(content, mode, signal, requestId)`。RPC 请求类型 `SessionPromptRequest.content: readonly PromptContentPart[]`（`packages/api/session-controller/src/types.ts:267-275`）。

### 3.2 `steer` / `followup` 的真实参数是 `UserMessage` 对象，不是字符串

```ts
// DSH/packages/core/agent/src/runtime-types.ts:295,304
followup(message: UserMessage): void
steer(message: UserMessage): void
// DSH/packages/llm/llm/src/message.ts:163-173,187-190
interface MessageBase { id: MessageId; content: readonly ContentBlock[]; source: MessageSource }
interface UserMessage extends MessageBase { role: 'user' }
// DSH/packages/llm/llm/src/types.ts:146-159
interface ContentBlockMap { text; reasoning; image: ImageBlock; file: FileBlock; tool-call; … }
type ContentBlock = ContentBlockMap[ContentBlockType]
```

`agent-loop/src/agent.ts:168-183`：`followup → send(input, 'next-turn', true)`、`steer → send(input, 'next-step', true)`，都只是把整个 `message` 对象 `inbox.splice` 进去，不碰 `content`。所以 `content` 里放 `image` / `file` 块是**类型允许、实现不改**的路径。

dsh-imi `src/input/delivery.ts:11-16` 自己声明的 `UserMessage { content: Array<{type:'text'; text}> }` 是**本地收窄视图**，不是 DSH 的真实类型——它目前只用到 text 块，所以写窄了；按 DSH 真实合同扩展即可。

### 3.3 Host（`DSH/packages/api/session-controller/src/commands.ts:373-420`）

1. `resolvePromptFileReceipts` 把 receipt 换成已存引用；
2. 有图时先查 `ctx.llm.resolveModelInfo(provider, model).inputModalities` 是否含 `'image'`，否则报 `MODEL_DOES_NOT_SUPPORT_IMAGES`（`:382-393`）；
3. `await ctx.attachments.admitPromptContent(admission.content)` → `AdmittedPromptContentPart[]`（`:395`）；
4. `createUserMessage({content, source})` → `agent.steer(message)` 或 `agent.followup(message)`（`:397,406-407`）。

即：**只要构造出 `UserMessage.content = [{type:'text'}, {type:'image', attachment: ImageAttachmentRef}]` 再 `steer/followup`，下游全部自动生效**——日志持久化、`/resume` 后回放、请求组装都不用改。

**多图 + 文字一次发送 = 一次调用 = 一条消息**：浏览器把所有附件和文字拼成**一个** `content` 数组发**一次** `session.prompt`（`service.ts:309-320`，附件在前、文字后；客户端 `session-controller/src/client/sessions/session.ts:260-280` 原样转发不拆分）；Host 对**整个**数组调一次 `admitPromptContent`（`attachment/src/index.ts:135-157`：先按 `maxImagesPerMessage`/`maxMessageImageBytes` 校验**整批**，再 `saveImages` 批量落盘——全部通过才写、任一失败整条 prompt 拒绝 `session/attachment-invalid`，不产生半成品对象），然后 `createUserMessage` 一次、`steer/followup` **一次**；agent-loop 领取后 `session.append('user/message', message)` **一次**（`agent-loop/src/agent.ts:450-459`）——日志里就是**一条** `user/message` 事件，`content` 里 N 个 image 块 + 1 个 text 块。`maxImagesPerMessage`（20）/ `maxMessageImageBytes`（200 MiB）这两个"per-message"限制说的正是这一条消息。

**Web 输入框不支持图文交错**：composer 固定拼成 `[...全部附件, {type:'text', text}]`——多图 + 多文件 + **一段**文字，附件全部在前、文字在最后（`service.ts:312-313`），用户不能把文字插在图片之间。DSH 的 `UserMessage.content` 类型本身允许任意交错，只是 Web 没有这个入口。

### 3.4 模型侧（LLM adapter）

- `DSH/packages/llm/llm-deepseek/src/images.ts:44-66` `prepareImages`：收集 history 里的 image ref → 每个 `attachments.readImageRequest(ref, target)` 生成按模型路由裁剪的请求版本（缓存到 `<DSH_HOME>/cache/attachments/request-images/`，`attachment-local/src/request-image.ts:160-161,213-233`）→ 随请求发送。vision 不可用直接抛 `UNSUPPORTED_CONTENT`（`images.ts:54`）。
- `packages/llm/llm-pi-ai/src/context.ts:359` 同样调 `readImageRequest`。
- 纯文本模型：`packages/llm/llm/src/content.ts:79-82` 替换成 `[image omitted because this model accepts text only; attachment sha256:…]`。
- 请求里图片旁附执行世界只读路径句柄（`content.ts:94-103`），模型可以用文件工具处理归一化副本。

## 4. 链路 B：输入文件

- **文件不内联在 prompt 里，走 receipt**：用户选中文件时浏览器立刻 `ctx.fileUpload.upload()`（base64）或 `uploadStream()`（分块）→ Host `attachments.admitEncodedFile()` / `saveFileStream()` **先落盘** → 返回 `{receiptId, file: FileAttachmentRef}` 并在该 Agent 下 stage（`DSH/packages/client/file-upload/src/index.ts:113-139`）。大图同理走 `uploadImageStream()` → `saveImages([one])` → receipt 持有 `{type:'image', attachment, encodedBytes}`（`:154-186`）。
- 发送时 `serializeAttachments`（`ui-conversation/src/client/service.ts:282-288`）：文件 → `{type:'file', receiptId}`；已上传的图 → 同样 `{type:'file', receiptId}`（receipt 里装的是 image）；未上传的小图 → `{type:'image', mediaType, data, name}` 内联 base64。
- Host `resolvePromptFileReceipts`（`session-controller/src/commands.ts:640-658`）把每个 receipt 换回 stage 的 `{type:'file', attachment}` 或 `{type:'image', attachment, encodedBytes}`（未知/外会话 receipt → `FILE_NOT_STAGED` 拒绝整条 prompt），再对**整个**数组调一次 `admitPromptContent`：file 块原样透传、image 块按整批计数/校验（`attachment/src/index.ts:135-157`）。
- **多文件 + 多图 + 文字一次发送 = 一次 `steer/followup` = 一条 `user/message`**：与 §3.3 完全同一条路，`content` 数组里按**用户选择顺序**混排 N 个 image 块 + M 个 file 块 + 1 个 text 块（测试 `session-controller/tests/session-pending-submissions.client.spec.ts:537-556`：image, file, image + text → 一条 prompt 事件，引用顺序 `[image-1, file, image-2]`）。receipt 的生命周期由 `bindPrompt` 绑定到这次 prompt 的 requestId（`file-upload/src/index.ts:206-224`），入队移除或 `user/message` 入史后 retire（`commands.ts:528-533`；`file-upload/src/index.ts:293-305`）。
- 文件 ref 不走模型原生，**无条件**投影成文本句柄：`content.ts:154-161`
  `[File "report.pdf" (1234 bytes, sha256:ab12cd34): verbatim read-only copy saved at "/…/files/ab/cd…/report.pdf". Read that path with your file tools when its contents are needed; …]`
- 执行世界映射不到路径时：`[… was uploaded, but the current execution environment cannot access a readable path …]`（`content.ts:157-158`）。
- 官方 IM 包（§7）的做法是：非图片媒体一律 `saveFile`，再把字节 `ctx.fs.writeBytes` 到工作目录 `.dsh/im/…` 下给模型一个可读路径。

## 5. 链路 C：输出图片 / 文件

### 5.1 `read_image` 工具（模型 → image block）

- 注册：`DSH/packages/fs/tool-fs/src/index.ts:101-105`，`ctx.inject(['attachments'], …)` 内注册，dsh-base 下 `standard` preset 可用。
- 执行：`packages/fs/tool-fs/src/read-image.ts`——先查路由 vision 能力（`:111-127`），读文件字节，`attachments.saveImage({data, mediaType, name})`（`:351`）**先落盘再返回**。
- 结果 content（`:196-201`）：

  ```ts
  [
    { type: 'text', text: '<path>…</path>\n<type>image</type>\n<content>\nimage/png image, 800x600 px, 12345 bytes\n</content>' },
    { type: 'image', attachment: ImageAttachmentRef },
  ]
  ```

  `tool/result` 事件的 `message.content` 就是这两块；Web 读图走 `session-controller.attachment()` → `ctx.attachments.readImage(ref)` → base64（`commands.ts:461-467`）。

### 5.2 正文 Markdown 图片

`DSH/packages/deliverables/deliverable-file-references` 注入系统提示（`src/index.ts:13`）：让模型用 `![Description](</absolute/path/to/image.png>)` 展示图片、`[Description](</abs/path>)` 引用文件。Web 端 `packages/client/ui-sidebar-documentpreview/src/client/markdown/path-images.ts:11` 把绝对路径翻译成鉴权文件路由 URL（`workspaceFiles.readBytes`）再渲染 `<img>`。

### 5.3 `present` 工具

`DSH/packages/deliverables/tool-present`：只校验路径、记录 `deliverables/presented` 事件（`src/index.ts:106`），**不复制文件**；结果文本每文件一行 `Presented <absolute path>`（`:76`）。Web 渲染为文件卡片，可预览 / 用系统应用打开。

### 5.4 其它会产出 `image` block 的地方

MCP 工具结果（`packages/mcp/mcp-client/src/tools.ts:629`）、`document` 工具（`packages/document/tool-document/src/index.ts:383`）、computer-use 截图（`packages/computer-use/cua/src/index.ts:189-196`）、ACP（`packages/acp/acp/src/content.ts:157,228-236`）。形状与 5.1 一致：`{type:'image', attachment}`。

## 6. 会话日志里的形状（= dsh 发给插件的事件对象）

插件通过 `ctx.on('session/event', …)` 收到的信封是 `{ type, seq, time, data }`（`DSH/packages/core/session/src/types.ts:499-506`）。带图片 / 文件的事件只有下面几种（`types.ts:311,342-356,362,376-386`）：

```ts
// ① 工具结果带图：read_image / MCP / document / computer-use / ACP
'tool/result': {
  turn: number; step: number
  message: { id; role: 'tool'; toolCallId; isError?; source: { callId }
             content: [ { type:'text', text: '<path>…</path>\n<type>image</type>\n<content>…' },
                        { type:'image', attachment: ImageAttachmentRef } ] }
  error?: { name; code; reason? }
  meta?: JsonValue                         // read_image: { path }
}

// ② 模型正文：只有 text / reasoning / tool-call 块；ImageBlock 类型"role-neutral"是前向兼容，
//    现役 adapter 都声明 text-only output，不会产出 assistant image 块（llm/src/types.ts:82-88）
'assistant/message': { turn; step; message: { content: ContentBlock[] }; stream; usage?; interrupted? }

// ③ present 交付声明（log-only 事件）
'deliverables/presented': { turn: number; callId: ToolCallId; files: PresentedFile[] }
//   PresentedFile = { path: string; description?: string }   （path 为绝对路径；文件不复制）
//   同时 tool/result 的 text 为每文件一行 `Presented <absolute path>`

// ④ 用户回显（/resume、/rewind 读）
'user/message': UserMessage   // content 含 image / file 块
```

**没有任何事件携带图片字节**：要么是 `ImageAttachmentRef`（要再调 `ctx.attachments.readImage(ref)` 取字节），要么是文件路径（要再读文件）。

### 6.1 Web 怎么把 ref / 路径变成 `<img>`

| 来源 | Web 取字节的路径 | 代码 |
|---|---|---|
| `tool/result` 的 image 块 | 工具卡抽出 image 块 → `renderSlot('tool.call.images', {images, loadImage})` → `MessageImages` → `loadImage(ref)` → RPC `session.readAttachment({sessionId, attachment: ref})` → `{attachment, data: Uint8Array}` → blob URL → `<img>`；卡上另列 path 与每张图尺寸 | `ui-tool/src/client/tool/components/ToolRow.tsx:212,366-385`（renderSlot 在 `:373`）；`ui-attachment/src/client/MessageImages.tsx:15-30`；`ui-conversation/src/client/contract/slots.ts:128`（`MessageImageLoader`）；`api/session-controller/src/client/contract/session.ts:108-115` |
| 正文 `![alt](/abs/path)` | `markdownImageUrl` 把绝对路径翻成鉴权文件路由 URL → `workspaceFiles.readBytes(sessionId, path)` | `ui-sidebar-documentpreview/src/client/markdown/path-images.ts:11` |
| `present` | `deliverables/presented` 事件 → 文件卡片 → 点击预览 / 系统应用打开；卡片数据来自事件，不解析正文 | `ui-deliverables`（`README.md:33`「Explicit deliveries」） |

Web 永远是**两步**：先拿到 ref / 路径，再第二次请求取字节。dsh-imi 与宿主同进程，第二步直接调 `ctx.attachments.readImage(ref)` / `fs.readFile(path)`，没有 RPC。

### 6.2 dsh-imi 现状

| 事件 | imi 现在的处理 | 结果 |
|---|---|---|
| `tool/result` image 块 | `makeToolResult` 只 `joinContent(content,'text')`（`src/output/blocks.ts:337-351`） | 图块静默丢弃，只剩 `<path>` 信封文本 |
| `read_image` | 不在 `TOOL_MODULES`（`src/output/tools/index.ts:35-53`）→ 通用渲染 | 同上 |
| 正文 `![](path)` | 原样当文本发出 | IM 里看到 markdown 源码 |
| `present` | `present.ts:38-45` 解析 `Presented <path>` 只打印 | 用户看到路径，拿不到文件 |
| `deliverables/presented` | `machine.ts:405` 落 `default` 忽略 | — |

## 7. 官方 `experimental/im` 包的做法（可直接借鉴）

DSH 自带的 IM 宿主 `DSH/packages/experimental/im`（README 写得很全）已经把 IM ↔ attachment 打通了：

- **入站**（`src/media.ts:95-113,256-271,384-437`）：遍历消息元素树里的 `img/file/audio/video`（`mediaRefs` `:95-104`），按 `media.maxBytes`（默认 10 MiB，`config.ts:54`）/ `maxItems`（9，`:55`）下载；图片用魔数嗅探 `sniffImageMediaType`（`:215-221`）后 `attachments.saveImages([...])` 得 `image` block（`:408-413`），其它一律 `attachments.saveFile` 得 `file` block（`:426`）；失败不抛，记 `skipped`（`:384-399`）。
- **拼装**（`src/format.ts:170-186`）：`content = [{type:'text', text: '<im-message …>正文 [图片 #12.1]</im-message>'}, ...imageBlocks, ...fileBlocks]`；skipped 项追加到文本块尾 `[图片 #12.1]: skipped (too-large)`。
- **投递**（`src/sessions.ts:553-557`）：`{ id, role:'user', content, source:{kind:'im', form:'relay'} }` → `agent[mode](message)`，mode ∈ steer/followup/inject——和 imi 的 `delivery.ts` 同一个入口。
- **模型侧读图**：媒体在文本里只留稳定标签 `[图片 #12.1]` / `[文件 #12.2 report.pdf]`，模型按需 `im_read_image` / `im_read_file`；而直接投递给会话的消息 `media: true` 时图片已随消息进入 content（`README.md:122,205`）。
- **出站**（`README.md:116`）：内容里的媒体以 URL 命名，`data:`/`base64:` 自带字节；`file:` / `http(s)` 由进程在 prepare 阶段经 `ctx.http` 拉取；`im_send_file` 把会话文件系统里的路径发布为 `file:` URL（SSH 工作区则内联字节，≤ `send.maxMediaBytes` 10 MiB，`README.md:72`）。

## 8. dsh-imi 现状（2026-12-20，媒体支持实现前）

| 环节 | 现状 |
|---|---|
| backend 合同 | `input(text)` / `send(text)` 纯文本 |
| 入站 | 全部 backend 只取正文 / caption，纯附件消息直接丢弃（`backends/*/src/inbound.ts`、`backends/telegram/src/inbound.ts:159-163` 等） |
| 核心事件 | `{type:'inbound', text}`（`src/events/queue.ts:31`），`handleInput(text)`（`src/input/index.ts:117`） |
| 投递 | `makeUserMessage` 只产 `[{type:'text'}]`，本地 `UserMessage` 类型把 `content` 收窄成纯 text 块（`src/input/delivery.ts:11-16, 44-51`）；`agent.steer/followup` 真实合同接受任意 `ContentBlock[]`（§3.2） |
| `ctx.attachments` | 未在 `inject`（`src/index.ts:30-43`）；dsh-base 已含 `attachment-local` |
| 工具结果 | `makeToolResult` 只 `joinContent(content, 'text')`，`image` 块被丢弃（`src/output/blocks.ts:337-351`） |
| `read_image` | 不在 `TOOL_MODULES`（`src/output/tools/index.ts:35-53`），走通用渲染 → 只剩 `<path>…</path>` 信封文本 |
| 正文 `![](/path)` | 原样当文本发出 |
| `present` | 已解析出 `Presented <path>` 路径（`src/output/tools/present.ts:38-45`），只打印 |
| `/rewind` `/tree` | `textOfMessage` 只取 text 块（`src/session/family.ts:53`） |

DSH 侧能力全是现成服务（`ctx.attachments` + `UserMessage` 的 `image` / `file` 块 + `tool/result` 的 `image` 块），dsh-imi 零 DSH import 的架构不需要变。dsh-imi 的取舍与接口见 [设计 · 媒体](../design/media.md)，合同条款见 [backend 合同 §16](../design/backend-contract.md)。
