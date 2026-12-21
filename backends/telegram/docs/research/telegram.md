# Telegram Bot 接入方式调研

> 调研日期：2026-12-17。本文只记录“查到的事实 + 出处”，不做方案取舍。
> 文中每条事实都带 `[S*n*]` 标注，出处见文末 [§7 引用清单](#7-引用清单)。
> 查不到或来源互相冲突的地方明确写“**未确认**”。

## 1. 来源与版本

### 1.1 本地仓库（只读克隆）

| 简称 | 路径 | commit | 用到的路径 |
|---|---|---|---|
| `dsh` | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`（下文简写 `9e7a095`；Merge PR #10732，0.3.0-rc.4，2026-12-17） | `vendor/im/README.md`（I16 条目）、`vendor/im/adapter-telegram/**`、`packages/experimental/im-telegram-store/**`、`packages/experimental/im-connector/README.zh.md`、`packages/experimental/im-bundle/README.zh.md` |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae`（下文简写 `608e46c`；2026-12-15） | `src/channels/telegram/*.mjs`（12 个文件，共 4320 行）、`src/channels/shared/send-limit.mjs` |

两个仓库走的是**两条完全不同的技术路线**，本文所有结论都分开标注：

- `dsh` 的 `adapter-telegram` **不用 Bot API**，而是直接讲 MTProto（`@mtcute/core`）[S1][S3]；它是在 DeepSeek Harness 仓库里新写的，没有上游 Satori 来源 [S1]。包名 `@deepseek-ai/cordis-plugin-im-adapter-telegram`，版本 `4.0.2` [S2]。
- `dsh-im` 走 **Bot API HTTP 长轮询**，不引入任何 Telegram SDK [S19][S23]。
- `dsh` 的 IM 组合包与 IM 连接器**都没有 Telegram 平台**：组合包只插入 `im-connector-lark`、`im-connector-qq`；Telegram 适配器需要其它插件通过 `ctx.im.sources.provide` 提供接纳规则才会被 IM 宿主接纳 [S16][S18]。

### 1.2 网页（访问日期均为 2026-12-17）

- Telegram Bot API 参考：`https://core.telegram.org/bots/api`。页面标注的最新版本是 **Bot API 10.5（2026-11-22）** [S57]。
- 整页抓取会被截断，所以各方法/类型的细节读的是同一站点的机器可读版本（页面自述 “Machine-readable version of this page: /bots/api.md”，各条目在 `/bots/api/methods/<name>.md`、`/bots/api/types/<name>.md`、`/bots/api/formatting.md`、`/bots/api/rich-messages.md`）。引用清单里给出的是**规范锚点 URL + 小节名**。
- 其它页面：Bots FAQ、Bots Features、Bots 介绍、MTProto errors、obtaining api_id、Bot API changelog。

### 1.3 本仓库调研时的旧文档（现已删除）的处理

调研时仓库里的 `backends/telegram/docs/protocol.md`、`backends/telegram/docs/README.md`、`backends/telegram/login/README.md` 只用作线索，**不作为来源**；它们声称的点凡在 §2–§6 出现，都已回到 §1.1/§1.2 的来源核实，核实不到的标“未确认”。这三份是旧实现的文档，在按新设计重写 backend 时已经删除；现在的文档是 `backends/telegram/README.md` 与 `backends/telegram/docs/design/telegram.md`。

---

## 2. 连接与收发消息

### 2.1 接入方式总览

| 方式 | 谁在用 | 要点 | 出处 |
|---|---|---|---|
| **Bot API + `getUpdates` 长轮询** | `dsh-im` | HTTP(S) 直连 `https://api.telegram.org/bot<token>/<method>`；无需公网回调 | [S19][S50] |
| **Bot API + Webhook** | 两个仓库都没用 | 官方给出的另一种收更新方式，与 `getUpdates` **互斥** | [S50][S46] |
| **MTProto（`@mtcute/core`）** | `dsh` 的 `adapter-telegram` | 一条 TCP 连接走完所有请求与更新，“中间没有 Bot API HTTP server” | [S1][S3][S13] |

**Bot API 请求形态**（官方）：必须 HTTPS，URL 形如 `https://api.telegram.org/bot<token>/METHOD_NAME`；支持 GET 与 POST；参数可用 URL query string、`application/x-www-form-urlencoded`、`application/json`（上传文件除外）、`multipart/form-data` 四种方式传递；方法名大小写不敏感；所有请求必须是 UTF-8 [S50]。响应是 JSON 对象，始终含布尔字段 `ok`，成功时结果在 `result`，失败时 `description` 说明原因，另有整数 `error_code`，部分错误附带 `parameters`（类型 `ResponseParameters`）[S50]。

**收更新的两种方式**（官方）：`getUpdates` 与 `setWebhook` 二选一；服务器暂存更新直到 bot 取走，**最多保留 24 小时** [S50]。

**长轮询细节**（官方 `getUpdates`）：`offset` 须比已收到的最大 `update_id` 大 1；`limit` 取 1–100，默认 100；`timeout` 为长轮询秒数，默认 0（短轮询，官方说只应用于测试）；`allowed_updates` 是更新类型白名单，空列表表示除 `chat_member`、`message_reaction`、`message_reaction_count` 外全部；注意两条：设了 outgoing webhook 时该方法**不可用**；每次响应后要重算 `offset` 以免重复收到 [S27]。FAQ 补充：`getUpdates` 返回最早的 100 条未确认更新；`offset = 最后处理的 update_id + 1`；`update_id` 小于等于 `offset` 的更新会被标记为已确认 [S46]。

**`dsh-im` 的长轮询实现**：`getUpdates({ offset, timeout: 25, limit: 100, allowed_updates: ['message', 'callback_query'] })`，HTTP 超时取 `max(10 s, (timeout + 10) s)`；每条更新处理后 `cursor = update.update_id + 1` 并持久化；首次启动无 cursor 时先 `getUpdates({ offset: -1, timeout: 0 })` 取最后一条，避免把历史消息灌进来 [S19][S20]。启动时调用 `getWebhookInfo`，若 `url` 非空就报 `webhook-configured` 错误并拒绝启动 [S20]。HTTP 层用 `undici` 的 `fetch` + `FormData`，`EnvHttpProxyAgent` 限 4 个连接 [S23]。

**MTProto 细节**（`dsh`）：用 `@mtcute/core` 0.32（layer 223）[S1]；传输是 TCP + intermediate packet codec [S13]；`BaseTelegramClient` 以 `updates: { catchUp: true }` 创建，`TelegramClient` 以 `messageGroupingInterval`（配置键 `messageGroupingMs`，默认 500 ms）聚合相册 [S4][S3]。收更新靠 mtcute 的事件：`onNewMessage`、`onMessageGroup`、`onCallbackQuery`、`onConnectionState`、`onError` [S4]。

### 2.2 发送文本消息

**Bot API：`sendMessage`**（官方）[S28]：

- 必填 `text`：“1-4096 characters after entities parsing”。
- 可选：`chat_id`（数字 id 或 `@username`）、`message_thread_id`（forum 话题）、`parse_mode` / `entities`、`link_preview_options`、`disable_notification`、`protect_content`、`allow_paid_broadcast`、`reply_parameters`、`reply_markup`。

`dsh-im` 的实际请求体（纯文本路径，不设 `parse_mode`）[S19]：

```json
{ "chat_id": 123, "text": "...",
  "link_preview_options": { "is_disabled": true },
  "reply_parameters": { "message_id": 789, "allow_sending_without_reply": true },
  "message_thread_id": 42 }
```

**MTProto**（`dsh`）：`sendPayload` 按载荷类型分四路——`text` 走 `client.sendText(peer, { text, entities }, {...})`，`media` 走 `client.sendMedia`，`album` 走 `client.sendMediaGroup`，`rich` 走 `client.sendRichMessage(peer, { content: { type: 'blocks', blocks } })`；公共参数是 `replyTo`（来自 `SendContext.quote`）、`threadId`（thread chat 的 `rootMessageId`）、`silent`、`abortSignal`、`randomId`、`replyMarkup`，文本与媒体默认 `disableWebPreview: !config.linkPreview` [S6]。`idempotencyKey`（加 part 序号做 SHA-256）派生每段的 `random_id`，平台据此对重试去重；相册没有调用方可指定的 random id [S6][S1]。

### 2.3 收到消息事件

**`Update` 对象**（官方）：`update_id` 为必填，其余字段**至多一个**出现，与本任务相关的有 `message`、`edited_message`、`channel_post`、`callback_query`、`message_reaction`（需 bot 是群管理员且显式列入 `allowed_updates`）、`my_chat_member`、`stopped_message_generation` [S54]。

**`Message` 对象**里和“文本 / @ 提及 / 引用回复”有关的字段（官方）[S29]：

| 字段 | 含义 |
|---|---|
| `message_id` | chat 内唯一消息 id |
| `from`（`User`：`id`、`is_bot`、`username`、`first_name`…） | 发送者；频道消息里可能为空；代表 chat 发送时是非频道 chat 里的伪用户 [S29][S53] |
| `sender_chat` | 以 chat 身份发送时的真实发送者（匿名管理员、关联频道等） |
| `chat.type` | `private` / `group` / `supergroup` / `channel`；`chat.is_forum` 表示超级群开启了话题 [S53] |
| `text` / `entities` | 文本正文与实体列表 |
| `caption` / `caption_entities` | 媒体消息的说明文字与实体 |
| `rich_message` | 该消息是富消息 |
| `message_thread_id` / `is_topic_message` | 所属话题 id / 是否发到话题（forum 超级群或 bot 私聊话题） |
| `reply_to_message` | 同 chat、同 thread 的被回复原消息（该对象内不再嵌套 `reply_to_message`） |
| `external_reply` | 被回复的消息来自**另一个 chat 或另一个话题**时的信息 |
| `quote`（`TextQuote`） | 回复时引用的局部片段：`text`、`entities`、`position`、`is_manual` [S31] |
| `edit_date` | 最后编辑时间 |

**@ 提及的元数据**——平台**不**给一个 `mentions` 数组，而是放在 `entities` 里（`MessageEntity`，`offset`/`length` 以 UTF-16 code unit 计）[S30]：

| 实体 `type` | 形态 | 识别“@了本 bot”的方法 |
|---|---|---|
| `mention` | `@username` | 取 `text.slice(offset, offset+length)`，与 `@<botUsername>` 比较（不区分大小写） |
| `text_mention` | 无用户名用户的名字，附带 `user` 字段 | 比较 `user.id === botId` |
| `bot_command` | `/start@jobs_bot` | 实体文本以 `@<botUsername>` 结尾 |

`dsh-im` 正是这样判定的：只看 `text`/`entities` 与 `caption`/`caption_entities` 里 `type` 为 `mention` 或 `bot_command` 的实体 [S20]。`dsh` 的 MTProto 适配器把入站实体映射成元素词汇：`messageEntityMention` → `<at type="user">`、`messageEntityMentionName` → `<at>`（带 userId）、`messageEntityBotCommand` 可命中本账号、`messageEntityCustomEmoji` → `<emoji>`、`messageEntityBlockquote` → `<blockquote>` 等 [S5]。

**引用/回复的出站参数**：`reply_parameters`（`ReplyParameters`）含 `message_id`、`chat_id`（跨 chat 回复）、`allow_sending_without_reply`（原消息找不到时仍发送）、`quote`（0–1024 字符，必须是原消息的精确子串，否则发送失败）、`quote_parse_mode`、`quote_entities`、`quote_position` [S32]。

### 2.4 单条消息长度上限

| 对象 | 上限 | 出处 |
|---|---|---|
| `sendMessage.text` / `editMessageText.text` | 1–4096 字符（entities 解析后） | [S28][S37] |
| 媒体 `caption` | 0–1024 字符 | [S42] |
| `sendMessageDraft.text` | 0–4096 | [S52] |
| 富消息正文 | 32768 UTF-8 字符（含 custom emoji 替代文本与公式源码）；500 个块；16 层嵌套；50 个媒体附件；表格 20 列 | [S36] |
| `callback_data` | 1–64 **字节** | [S39] |
| `answerCallbackQuery.text` | 0–200 字符 | [S40] |
| `reply_parameters.quote` | 0–1024 字符 | [S32] |

**`dsh` 适配器的客户端常量**（`modes/shared.ts`）：`TEXT_LIMIT = 4096`（UTF-16 单元）、`CAPTION_LIMIT = 1024`、`ALBUM_LIMIT = 10`、`ENTITY_LIMIT = 100`、`KEYBOARD_ROW = 8`、`KEYBOARD_ROWS = 100`、`DELETE_WINDOW_MS = 48h` [S8]。超长文本按段落 → 行 → 词的顺序找切点，实体随各段裁剪，不会切在代理对中间 [S9]。

**`dsh-im` 的客户端常量**：普通文本按 4000 UTF-16 单元切（给边界留余量，上限校验允许到 4096）；Rich Markdown 按 30000 切（上限校验允许到 32768），按代码围栏感知的方式切分 [S21]。

> **未确认**：两个仓库的 `KEYBOARD_ROW = 8` / `KEYBOARD_ROWS = 100` 在官方文档里找不到对应说明；官方只规定 `inline_keyboard` 是 `InlineKeyboardButton` 的二维数组（见 `dsh-im` 的探测脚本注释，脚本本身也注明“官方未公布按钮数量上限”）。

### 2.5 SDK 包名与版本

- `dsh`：`@deepseek-ai/cordis-plugin-im-adapter-telegram` `4.0.2`，依赖 `@mtcute/core` `^0.32.7`、`@mtcute/wasm` `^0.32.6`、`@fuman/node` `0.0.23`；**刻意不依赖 `@mtcute/node`**（其根入口静态引入 `better-sqlite3` 并安装进程退出钩子），而是自带 `runtime.ts`（`node:crypto` + `@mtcute/wasm` 的 AES-IGE + TCP transport）[S2][S13][S1]。
- `dsh` 的会话存储包：`@deepseek-ai/dsh-im-telegram-store` `0.3.0-rc.4` [S17]。
- `dsh-im`：无 SDK，`undici` 的 `fetch` / `FormData` / `EnvHttpProxyAgent` [S23]。

---

## 3. 登录与注册

### 3.1 路线 A：Bot API（`dsh-im` 的做法，也是本仓库当前 backend 的路线）

| 步骤 | 做什么 | 出处 |
|---|---|---|
| 1. 注册 bot | 在 Telegram 里找 **@BotFather**，发 `/newbot`；BotFather 会问 **name**（显示名，可改）和 **username**（5–32 字符，不区分大小写，只能用 Latin 字母、数字、下划线，**必须以 `bot` 结尾**，如 `tetris_bot` / `TetrisBot`；**创建后不可更改**） | [S47] |
| 2. 取得凭据 | BotFather 生成 **token**，形如 `110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw`；它就是调用 Bot API 的全部凭据，“任何拿到它的人都能控制这个 bot”，须妥善保管；请求 URL 里 token 前要加 `bot` 前缀 | [S47][S49] |
| 3. 验证凭据 | `dsh-im` 用正则 `^\d{5,20}:[A-Za-z0-9_-]{20,}$` 校验格式，再调 `getMe`，要求 `is_bot === true`，取 `id` / `username` / 显示名作为机器人身份；启动时还会核对 `getMe` 返回的 `id` 与已保存的 `platformId` 一致 | [S19][S20] |
| 4. 保存凭据 | `dsh-im` 把 token 存进凭据存储，键名前缀 `DSH_TELEGRAM_BOT_TOKEN`（后接由 `platformId` 派生的摘要）；botId 形如 `telegram_<摘要>` | [S24] |
| 5. 可选设置 | `/setjoingroups` 决定能否被加进群；`/setprivacy` 决定群里能收到哪些消息；`/deletebot` 删除 bot 并释放用户名 | [S47] |

- **是否扫码 / 交互式登录**：不需要。token 由 BotFather 在聊天里直接给出 [S47]。
- **凭据是否过期**：官方文档**没有**描述 token 的自动过期机制（**未确认**）；明确的只有“token 泄露或丢失时用 `/token` 生成新的” [S47]。
- **需要的“权限”**：没有 OAuth scope 之类的授权流程。平台侧的约束是：(a) bot **不能主动找用户开聊**，用户必须先给它发消息或把它拉进群 [S49]；(b) 加进群后默认处于隐私模式（见 §6.1）[S48]。
- **本地校验脚本**：`dsh` 仓库的 live test 用环境变量 `DSH_TELEGRAM_BOT_TOKEN`（以及 MTProto 用的 `DSH_TELEGRAM_API_ID` / `DSH_TELEGRAM_API_HASH`）选择账号 [S26][S1]。

### 3.2 路线 B：MTProto（`dsh` 的 `adapter-telegram`）

| 步骤 | 做什么 | 出处 |
|---|---|---|
| 1. 申请应用 | 用官方客户端注册 Telegram → 登录 `https://my.telegram.org` → “API development tools” 填表 → 得到 **`api_id`** 与 **`api_hash`**；**每个手机号只能绑定一个 `api_id`** | [S56] |
| 2. 配置 | `apiId`、`apiHash` 必填（schema 描述写明“在 my.telegram.org 申请”）；`account` 二选一：`{ type: 'bot', token }`（BotFather token，格式 `<bot id>:<secret>`，构造时用 `^(\d+):[\w-]+$` 校验，不合法直接抛错）或 `{ type: 'user', session }`（已登录客户端导出的 mtcute session string，**仅在还没有存储 grant 时读取**） | [S3][S1] |
| 3. 登录 | `connect()` 创建客户端后把登录放到后台执行，调 `client.start({ botToken })` 或 `client.start({ session })`；登录过程会**等完 flood wait**（注释说可能长达半小时）并对网络/5xx 等暂时性错误做指数退避重试（初始 1 s，上限 60 s） | [S4][S3] |
| 4. 失败处理 | 只有平台**明确拒绝**已存储授权（`AUTH_KEY_UNREGISTERED`、`AUTH_KEY_INVALID`、`AUTH_KEY_DUPLICATED`、`AUTH_KEY_PERM_EMPTY`、`SESSION_REVOKED`、`SESSION_EXPIRED`、`USER_DEACTIVATED_BAN`、`ACCESS_TOKEN_INVALID`、`ACCESS_TOKEN_EXPIRED`）才清掉存储的 grant 重建客户端重新登录；网络、存储、配置、flood wait 等错误都保留 grant | [S4][S7] |
| 5. 持久化 | 适配器 `inject = ['satori', 'http', 'telegram-store']`，**`telegram-store` 是必需服务**（没有它每次重启都要重新登录，平台会以 flood wait 回应）。grant（各数据中心的永久 auth key + `dc_main` / `dc_media` / `current_user`）由 `im-telegram-store` 存成凭据记录 `im-telegram-store/bot-<id>`（或 `user-<id>`）；更新游标、peer 缓存、回调表存进 `$DSH_HOME/storages` 下的 `im_telegram` 存储域 | [S4][S12][S16][S17] |

- **是否扫码**：适配器本身**不提供**交互式登录；`user` 类型账号的 session string 必须由**另一个已登录的客户端**导出 [S3][S4]。
- **凭据过期与续期**：`api_id`/`api_hash` 文档未提及过期（**未确认**）；auth key 被平台拒绝时按上表第 4 步重新登录；前向保密的临时密钥与 server salt 不持久化，重启后重新协商 [S16]。
- **平台风控提示**：官方说明所有通过非官方客户端登录的账号都会被“观察”，用 API 刷量/垃圾信息会被**永久封禁**；示例 `api_id` 在服务端受限，只适合测试 [S56]。

### 3.3 两条路线对照

| 维度 | Bot API（路线 A） | MTProto（路线 B） |
|---|---|---|
| 注册对象 | 一个 bot（BotFather） | 一个应用（`api_id`/`api_hash`）+ 一个账号（bot token 或 user session） |
| 凭据名 | Bot Token | `apiId` + `apiHash` + `account.token` / `account.session`；运行期还有持久化的 grant |
| 扫码/交互 | 无 | 适配器内无；user 账号需另行导出 session |
| 账号类型 | 只能是 bot | bot 或 user 账号 [S3] |
| 过期 | 文档未描述；`/token` 可轮换 | auth key 可被拒绝后重登；临时密钥每次重启重协商 |

---

## 4. 回复预算

### 4.1 官方额度（Bot API，FAQ “My bot is hitting limits, how do I avoid this?”）[S43]

| 范围 | 额度 |
|---|---|
| **单个 chat** | 避免超过 **1 条/秒**；平台允许短时突发，但最终会收到 **429** |
| **群** | bot 每分钟**不超过 20 条** |
| **批量通知（broadcast）** | 约 **30 条/秒**，除非开启 paid broadcasts |

- **主动 vs 被动**：官方**没有**“被动回复窗口”或“收到消息后 N 分钟内可回复 M 条”之类的概念；额度按 **chat** 计，不区分这条消息是回复还是主动发起 [S43]。两者的差别只在“能不能发”：私聊里 bot 不能先开口，用户必须先发过消息 [S49]。
- **私聊 vs 群聊**：文档只单独给出群聊的 20 条/分钟；“单个 chat 1 条/秒”对私聊和群都适用 [S43]。
- **按天额度**：官方文档中**没有**任何按天的上限（**未确认**是否有未公开的日额度）。
- **测试环境**：官方说明 test environment 的 flood 限制**不会放宽**，有时更严 [S48]。

### 4.2 超额后的表现

- **Bot API**：返回 **HTTP 429**，响应体 `parameters.retry_after` 给出需等待的秒数（`ResponseParameters`，官方定义：“In case of exceeding flood control, the number of seconds left to wait before the request can be repeated”）[S33]。
- `dsh-im` 的处理：从 `body.error_code` / `body.parameters.retry_after` 解析；只对**创建新消息**的调用重试（最多 1 次 + 3 次重试），累计等待超过 60 s 就放弃并抛 `channel-rate-limit`；编辑、草稿、typing、reaction、callback 应答等**不计入预算**，遇到 429 直接跳过这一帧 [S19]。
- **MTProto**：返回 `420 FLOOD` 类错误——`FLOOD_WAIT_X`（等待 X 秒）、`FLOOD_PREMIUM_WAIT_X`（等待 X 秒，用户购买 Premium 可解除）、`SLOWMODE_WAIT_%d`（chat 开启了慢速模式，等待 N 秒后才能再发）[S55]。`dsh` 适配器把这些归类为 `rate-limit`，携带 `retryAfterMs`，并标记 `published: 'no'`（平台已应答，什么都没发出去）；`FLOOD_PREMIUM_WAIT` 也在等待之列 [S7]。

### 4.3 提升额度的办法

- **Paid broadcasts**：在 @BotFather 开启后，bot 可广播到 **1000 条/秒**；超出免费额度（30 条/秒）的部分每条 **0.1 Stars**，从 bot 余额扣除；开启条件是余额至少 **100,000 Stars** 且至少 **100,000 月活用户**；只对成功广播的消息收费 [S44]。`sendMessage` / `sendRichMessage` 都有 `allow_paid_broadcast` 参数（“Pass True to allow up to 1000 messages per second, ignoring broadcasting limits for a fee of 0.1 Telegram Stars per message”）[S28][S35]。这只针对**广播**，群聊 20 条/分钟是否有付费提升方式，文档**未确认**。
- **自设节流**：`dsh-im` 在客户端按 chat 维护预算，默认 **15 条/分钟**，可配置范围 **1–30**（配置键 `sendLimitPerMinute`），窗口固定 60 s 不可配；注释说明“Telegram 按(chat)对新消息计费，所以窗口不可配置” [S19][S22]。这是客户端自保值，不是平台公布的数字。
- **`dsh` 适配器**：自身没有客户端预算；`published: 'no'` 的 `rate-limit` 错误交给 Satori 核心的 `Bot.withRetry` 重试 [S7][S1]。

---

## 5. Markdown 渲染

### 5.1 平台是否渲染 Markdown

**默认不渲染。** `sendMessage` 的 `parse_mode` 与 `entities` 都是 Optional；不传时文本就是纯文本，没有任何格式实体 [S28]。`dsh-im` 的代码注释同样写明：“The Bot API request carries no `parse_mode` field: a part is either Rich Markdown or bare text” [S20]。因此模型输出里的 `**粗体**`、`# 标题` 等会**原样显示**（这是从参数可选推出的行为，官方没有单独一句话描述“原样显示”）。

> **未确认**：`parse_mode` 设错导致解析失败时平台返回的具体 `error_code`/`description`（常见说法是 400 + “can't parse entities”），官方文档与两个仓库里都没有写明。

### 5.2 普通消息的三种 `parse_mode`（官方 “Formatting options”）[S34]

| `parse_mode` | 支持的语法 | 转义与限制 |
|---|---|---|
| `MarkdownV2` | `*bold*`、`_italic_`、`__underline__`、`~strikethrough~`、`\|\|spoiler\|\|`、`[inline URL](url)`、`[inline mention](tg://user?id=)`、`![👍](tg://emoji?id=)`、`` `code` ``、```` ```pre``` ````（可带语言）、`>` blockquote、`**>` expandable blockquote、`![22:45](tg://time?...)` | 码位 1–126 的字符都可用 `\` 转义；`_*[]()~>#+-=\|{}.!` 在普通位置**必须**转义；`pre`/`code` 内 `` ` `` 与 `\` 必须转义；链接 `(...)` 内 `)` 与 `\` 必须转义；`__` 会被贪婪当作 underline |
| `HTML` | `<b>`/`<strong>`、`<i>`/`<em>`、`<u>`/`<ins>`、`<s>`/`<strike>`/`<del>`、`<tg-spoiler>`/`<span class="tg-spoiler">`、`<a href>`、`<tg-emoji emoji-id>`、`<tg-time unix format>`、`<code>`、`<pre><code class="language-*">`、`<blockquote>`、`<blockquote expandable>` | 只支持列出的标签；不属于标签/实体的 `<` `>` `&` 必须换成 `&lt;` `&gt;` `&amp;`；命名实体只支持 `&lt;` `&gt;` `&amp;` `&quot;`；数字实体全支持 |
| `Markdown`（legacy） | 仅 `*bold*`、`_italic_`、`[..](..)`、`` `code` ``、```` ```pre``` ```` | 实体**不能嵌套**；不支持 underline/strikethrough/spoiler/blockquote/expandable_blockquote/custom_emoji/date_time；实体内部不能转义 |

实体嵌套规则：两个实体有公共字符时必须一个完全包含另一个；`bold`/`italic`/`underline`/`strikethrough`/`spoiler` 可包含也可被包含于任何实体（`pre`、`code` 除外）；`blockquote`/`expandable_blockquote` 不能嵌套；其它实体互不包含 [S34]。`tg://user?id=` 链接只在 inline link 或 inline keyboard 按钮里有效，放在正文里无效 [S34]。

也可以完全绕开 `parse_mode`，直接传 `entities`（`MessageEntity` 数组，offset/length 用 UTF-16 单元）[S28]。

### 5.3 富消息（Rich Messages，与 `parse_mode` 是两套东西）

- **Bot API 10.1（2026-06-11）** 引入 Rich Messages，新增 `sendRichMessage`、`sendRichMessageDraft`、`InputRichMessage`、`Message.rich_message`，并给 `editMessageText` 加了 `rich_message` 参数 [S57]。
- `sendRichMessage` 的必填参数 `rich_message`（`InputRichMessage`）在 `markdown`、`html`、`blocks` **三者中恰好选一个**；`markdown` / `html` 是字符串，可配合 `media` 字段用 `tg://photo?id=` 等链接引用媒体；`skip_entity_detection` 可关闭 URL、邮箱、@用户名、#话题标签、$股票代码、bot 命令、电话号码的自动识别 [S35][S36]。
- **Rich Markdown** 语法（官方示例）：`**bold**`、`__bold__`、`*italic*`、`_italic_`、`~~strikethrough~~`、`` `code` ``、`==marked==`、`||spoiler||`、`[link](url)`、`$x^2 + y^2$` 公式、`#` 到 `######` 六级标题、有序/无序/任务列表（`- [ ]` / `- [x]`）、代码围栏、脚注 `[^id]`、引用、`<details>` 折叠块等 [S36]。官方描述它“尽量遵循 GitHub Flavored Markdown，并可在同一条消息里直接混用受支持的 HTML 标签” [S48]。
- **注意语法差异**：Rich Markdown 的粗体是 `**bold**`，而 `MarkdownV2` 的粗体是 `*bold*`；两套语法不通用 [S34][S36]。
- `editMessageText` 可以把一条消息改成富消息（`rich_message` 参数；编辑 inline 消息时不支持直接上传新文件）[S37]。

### 5.4 两个仓库各自怎么用

- `dsh`（MTProto）：两种模式。`text` 模式不用 `parse_mode`，而是把元素渲染成 **entities**（`messageEntityBold` / `Italic` / `Underline` / `Strike` / `Spoiler` / `Code` / `Pre` / `TextUrl` / `MentionName` / `CustomEmoji` / `Blockquote`），标题、列表、表格、`hr`、`small` 走核心的降级；`rich` 模式用 page blocks（`pageBlockHeading1`–`6`、`pageBlockList`、`pageBlockTable`、`pageBlockBlockquoteBlocks`、`pageBlockDetails`、`pageBlockPreformatted`、`pageBlockDivider`、`pageBlockFooter`、`pageBlockButtonRow` 等）。配置键 `richMessages: 'auto' | 'on' | 'off'`，`auto` 表示**只对 bot 账号**启用；`modeOrder` 为 `['text', 'rich']`，纯文本回复走 `text`，带标题/列表/表格的内容走 `rich` [S3][S9][S10][S4]。按钮（inline keyboard）只有 bot 账号可用 [S10]。
- `dsh-im`（Bot API）：要么纯文本（不设 `parse_mode`），要么 Rich Markdown——`rich_message: { markdown }`，发送前把 `<`、`>` 用 `\` 转义（代码注释说 HTML 实体 `&lt;` 会在屏幕上原样显示），并要求代码围栏成对 [S20][S21]。

---

## 6. 其它对实现有用的事实

### 6.1 群聊里怎样判定“@ 了机器人”

1. **以 `entities` 为准**，不要在正文里搜 `@bot` 字样：`mention` 实体文本等于 `@<botUsername>`（不区分大小写），或 `text_mention` 实体的 `user.id` 等于 bot id，或 `bot_command` 实体以 `@<botUsername>` 结尾（用户从群菜单选命令时会是 `/cmd@bot` 形式）[S30][S20]。
2. **回复 bot 的消息**也算被点到：`message.reply_to_message.from.id === botId`；`dsh-im` 把“回复 bot 或 @username”合称 `tagged`，再按每个群的触发规则决定是否响应 [S20]。`dsh` 适配器的 `mentions.self` 为：私聊 **恒为 true**，或平台标记 `isMention`，或某个实体指向本账号，或被回复消息的发送者是本账号 [S5]。
3. **隐私模式**（官方）：加进群的 bot **默认**开启隐私模式，只会收到——明确指向它的命令（如 `/command@this_bot`）、它是群里最后一个发言的 bot 时用户发的通用命令（如 `/start`）、通过它发送的 inline 消息、对它消息的回复；另外**无论是否开启隐私模式**都会收到所有服务消息、所有私聊消息、它所在频道的所有消息。以**管理员**身份加群的 bot 始终收到全部消息。关闭隐私模式后需把 bot **重新加群**才生效 [S48][S45]。Bot API 10.5 起可用 `setMySettings` 的 `can_read_all_group_messages` 改隐私模式，`can_join_groups` 改能否加群 [S51][S57]。
4. **每条消息只能被一个开启隐私模式的 bot 收到**，回复优先级最高 [S45]。
5. `dsh-im` 的每群触发规则：`off` / `mention` / `mention-list` / `all` / `all-list`，没有规则的群保持“mention 或回复才响应”的旧行为 [S25]。

### 6.2 话题（forum topic）

- `chat.is_forum` 为 true 的超级群开启了话题 [S53]；消息带 `message_thread_id`（超级群与私聊）和 `is_topic_message`（forum 超级群或 bot 私聊话题）[S29]。
- 出站在 `sendMessage` / `sendRichMessage` / `sendPhoto` 等方法传 `message_thread_id`，只对 forum 超级群和**开启了话题模式的 bot 私聊**有效 [S28][S35][S42]。
- **私聊里也有话题**：需要在 @BotFather 为 bot 开启，或用 `setMySettings` 的 `has_topics_enabled`；`allows_users_to_create_topics` 控制用户能否自行建话题，`has_topic_sidebar` 控制侧栏展示（Bot API 10.5）；私聊话题与 `sendMessageDraft` 一起在 Bot API 9.3（2025-12-31）加入 [S48][S51][S57]。
- `dsh` 适配器把话题建成一等子 chat（`threadChat(parent, rootMessageId)`，`rootMessageId` 为正整数即话题 id），发送时用父群 peer + `threadId`，入站用 `replyToMessage.threadId` 还原 [S4][S6][S5]。`dsh-im` 把会话键定为 `${chatId}:${message_thread_id}`，没有 thread 时就是 `chatId` [S20]。

### 6.3 消息编辑与撤回

- **编辑**：`editMessageText` 可编辑文本、富消息、游戏消息，`text` 为 1–4096；**不是 bot 发出且不带 inline keyboard 的 business 消息**只能在发出后 48 小时内编辑 [S37]。`dsh` 适配器把 `MESSAGE_NOT_MODIFIED`（内容没变）当作成功；一个 part 不能原地改变类型（text ↔ media 等）[S6]。被编辑的入站消息会以 `edited_message` 到达 [S54]。
- **撤回**：`deleteMessage` 要求消息发出**不到 48 小时**；bot 可删除自己在私聊/群/超级群发出的消息、私聊里收到的消息；群管理员可删群里任何消息；超级群/频道需 `can_delete_messages` 权限 [S38]。`dsh` 适配器删除时 `revoke: true`（对所有人删除），相册会删掉每一条 [S6]。
- **编辑不吃发送预算**：`dsh-im` 把编辑归为“unbudgeted”，遇 429 跳过不重试 [S19]。
- **流式草稿**：`sendMessageDraft`（Bot API 9.3 引入，9.5 起向所有 bot 开放）只针对私聊，草稿是**30 秒的临时预览**，生成结束后**必须**调用 `sendMessage` 发送完整消息；`draft_id` 非零，相同 id 的更新有动画；`text` 为空显示 “Thinking…”；`can_stop` 会给用户一个停止按钮，按下后 bot 收到 `stopped_message_generation`（`MessageGenerationStopped`：`chat`、`draft_id`、可选 `message_thread_id`）[S52][S58][S57]。`dsh` 适配器只对 **bot 账号的私聊**用草稿流，群聊、user 账号和 `stream.draft: false` 时改为编辑一条已发布消息（`editIntervalMs` 默认 1000 ms，注释说“群编辑受平台限流”）[S11][S4][S3]。

### 6.4 文件与图片

- **发送**（官方 “Sending files”）：用 `file_id` 重发**无大小限制**；给 HTTP URL 让 Telegram 下载——图片 5 MB、其它 20 MB；用 `multipart/form-data` 上传——图片 10 MB、其它 50 MB [S41]。`sendPhoto` 单独说明图片最多 10 MB，宽高之和不超过 10000，宽高比不超过 20 [S42]。`file_id` **绑定单个 bot**，不能跨 bot 复用，但可持久保存 [S41][S48]。
- **下载**：`getFile` 只能取 **20 MB 以内**的文件；下载链接 `https://api.telegram.org/file/bot<token>/<file_path>` **至少 1 小时**有效，过期后重新 `getFile`；官方提醒 `getFile` 可能丢失原始文件名和 MIME 类型，应在收到 `File` 对象时保存 [S41]。
- **自建 Bot API server**：下载无大小限制、上传可到 2000 MB [S50]。
- **入站媒体**：`Message` 用 `photo`（`PhotoSize[]`）、`document`、`video`、`audio`、`voice`、`sticker` 等字段表示，文字在 `caption` / `caption_entities` [S29]。`dsh` 适配器把它们变成 `img` / `video` / `audio` / `file` 元素，`src` 是 `satori:telegram/<self>/file/<file_id>` 形式的内部 URL；下载时按文件所在数据中心取，`FILE_REFERENCE_*` 过期错误通过重读消息刷新 `file_id` 后重试；上传走 `messages.uploadMedia`，得到的 Bot API 兼容 `file_id` 属于账号而非 chat，一次上传可供所有 chat 复用 [S5][S4][S15]。

### 6.5 内联按钮与回调

- `InlineKeyboardButton.callback_data` 为 1–64 字节 [S39]。`dsh` 适配器对放不下的按钮 id 用 `~<22 位 base64url SHA-256>` 代替，并在发消息**之前**把映射持久化到 `callbacks` 表 [S14][S6]。
- `answerCallbackQuery`：`text` 0–200 字符，`show_alert` 决定弹窗还是顶部通知，`cache_time` 为客户端缓存秒数 [S40]。**官方没有公布应答时限**；`dsh` 适配器的注释写“平台大约等 15 秒”，配置键 `callbackAnswerMs` 默认 1500 ms、上限 14000 ms，超时自动空应答 [S4][S3]（时限本身**未确认**）。

### 6.6 已知的坑

| 坑 | 说明 | 出处 |
|---|---|---|
| bot 看不到其它 bot 的消息 | 无论什么模式都收不到，防止 bot 互刷 | [S45] |
| bot 不能主动开聊 | 用户必须先发消息或把 bot 拉进群 | [S49] |
| 更新只存 24 小时 | 离线超过 24 小时的更新会丢 | [S50] |
| bot 云存储有限 | “旧消息可能在处理后被服务器很快移除”，别指望事后翻历史 | [S49] |
| 隐私模式默认开 | 群里收不到没 @ 它的普通消息；管理员 bot 例外 | [S48] |
| 长轮询与 webhook 互斥 | 设了 webhook 后 `getUpdates` 不可用；`dsh-im` 用 `getWebhookInfo` 提前检测 | [S27][S20] |
| 长轮询 offset 不重算会重复 | 每次响应后必须重算 `offset` | [S27][S46] |
| 同一 token 多个消费者 | 官方只说 webhook 存在时 `getUpdates` 不可用；**两个 `getUpdates` 同时跑的具体错误码（常见说法 409）在官方文档和两个仓库里都找不到——未确认** | [S27] |
| `allowed_updates` 有滞后 | 该参数不影响调用前已产生的更新，短时间内可能仍收到不想要的类型 | [S27] |
| token 在 URL 里 | 请求 URL 含 token，日志必须脱敏 | [S50] |
| `from` 可能是伪用户 | 频道消息 `from` 可能为空；代表 chat 发送时 `from` 是伪用户，做白名单要结合 `sender_chat` | [S29] |
| MTProto 无持久化会频繁触发 flood wait | 每次重启都重新登录会被平台 flood wait；`telegram-store` 是必需服务 | [S12][S16][S4] |
| MTProto 单账号单进程 | 两个进程共用同一账号会并发推进同一组游标与授权 | [S16] |
| MarkdownV2 转义严格 | `_*[]()~>#+-=\|{}.!` 都要转义，模型输出直接套用极易出错 | [S34] |
| Rich Markdown 里的 HTML 实体会原样显示 | `dsh-im` 实测 `&lt;dsh_say&gt;` 被原样显示，改用 `\<` 转义 | [S21] |
| MarkdownV2 与 Rich Markdown 语法不同 | 粗体分别是 `*x*` 与 `**x**` | [S34][S36] |
| 测试环境不放宽限流 | 官方建议实现重试策略、不要依赖硬编码的限额 | [S48] |

---

## 7. 引用清单

仓库来源格式：`仓库短名 @ commit:路径:行号`。网页来源访问日期均为 **2026-12-17**。

### 仓库来源

- **[S1]** `dsh @ 9e7a095:vendor/im/README.md:14`（manifest 行：无上游、`@mtcute/core`）、`:16`（第三方依赖留在 npm）、`:34`（I7：`Bot.withRetry` 只重试 `published === 'no'` 或幂等发送的 `rate-limit`/`retryable` 错误）、`:52`（I16：`adapter-telegram` 完整说明——MTProto、`@mtcute/core` 0.32 layer 223、配置键、两种模式、流式驱动、登录与 flood wait、live test 环境变量）
- **[S2]** `dsh @ 9e7a095:vendor/im/adapter-telegram/package.json:2-4`（包名与版本）、`:47-52`（依赖版本）
- **[S3]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/config.ts:1-9`（MTProto 一条连接、无 Bot API HTTP server）、`:13-27`（`BotAccount` / `UserAccount`）、`:45-70`（`TelegramConfig` 字段注释）、`:89-100`（schema：`apiId`/`apiHash` 描述、`richMessages`、`callbackAnswerMs` 上限 14 000、`messageGroupingMs` 默认 500、`linkPreview`）、`:109-117`（`accountId` 的 token 正则）、`:125-128`（`richEnabled`）
- **[S4]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/bot.ts:1-17`（模块说明：bot id、chat id 形态）、`:111-115`（`inject` 必需 `telegram-store`、flood wait 注释）、`:137-150`（文件下载路由）、`:160-172`（`modeOrder`）、`:220-227`（`streamDriver`：bot 私聊走草稿）、`:241-245`（`threadChat`）、`:274-286`（reaction）、`:311-351`（下载与 `FILE_REFERENCE_` 刷新）、`:356-374`（`connect`：后台登录、flood wait 可达半小时）、`:418-430`（`createClient`：`catchUp: true`、`messageGroupingInterval`）、`:436-458`（`loginPatiently` 退避 1 s–60 s；常量在 `:57-58`）、`:465-485`（`login`：`start({ botToken })` / `({ session })`、`isAuthRejected` 才重置）、`:499-505`（mtcute 事件订阅）、`:526-570`（callback 应答：`callbackAnswerMs`、“平台大约等 15 s”）
- **[S5]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/decode.ts:1-16`（入站解码说明、`mentions.self` 规则）、`:63-97`（实体 → 元素映射）、`:180-202`（`namesSelf`、`mentionedUser`）、`:211-244`（`decodeMessages`：`quote`、`threadId`、`mentions`）、`:253-266`（`receiveOutgoing`）
- **[S6]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/send.ts:1-16`（模块说明：四路发送、`random_id`、`MESSAGE_NOT_MODIFIED`）、`:69-108`（`peerOf` / `threadOf`）、`:110-114`（`randomIdOf`）、`:189-244`（`sendPayload`）、`:262-314`（`editPayload`）、`:323-325`（`deletePart`，`revoke: true`）
- **[S7]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/errors.ts:1-9`（`tl.RpcError` 形态）、`:14-32`（LIMIT / PERMISSION / NOT_FOUND 错误名集合）、`:39-46`（`AUTH_REJECTED`、`FATAL`）、`:82-94`（`waitOf`：`FLOOD_WAIT_%d`、`FLOOD_PREMIUM_WAIT_%d`、`SLOWMODE_WAIT_%d`、任意 420）、`:102-129`（`classify`）
- **[S8]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/modes/shared.ts:51-65`（常量）、`:188-189`（`utf16`）
- **[S9]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/modes/text.ts:1-20`（`text` 模式说明）、`:208-282`（元素注册表与 `limits`）、`:323-353`（`splitFormatted`）、`:355-356`（`albumClass`）、`:365-427`（`assembleText`）、`:490-502`（`checkText`）
- **[S10]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/modes/rich.ts:1-14`（`rich` 模式说明）、`:303-309`（按钮仅 bot）、`:403-417`（按钮注册）、`:489-515`（`RICH_BLOCK_LIMIT = 500`、`RICH_TEXT_LIMIT = 32_768`）
- **[S11]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/stream.ts:1-21`（两种流驱动）、`:57-58`（`DRAFT_REFUSED`）、`:95-131`（`openDraft`）、`:179-247`（`createDraftDriver`）、`:255-279`（`createMessageEditDriver`）
- **[S12]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/storage.ts:1-20`（grant 与 state 的划分）、`:73-77`（`TelegramStore` 契约）、`:114-149`（`MemoryTelegramStore` / `MemoryStore`：每次重启重新登录会被 flood wait）、`:259-301`（`load`）、`:341-355`（`reset`）
- **[S13]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/runtime.ts:1-8`（替代 `@mtcute/node` 的原因）、`:81-90`（TCP transport + `IntermediatePacketCodec`）、`:103-123`（日志平台）
- **[S14]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/callback.ts:1-10`（`callback_data` 1–64 字节与哈希键）、`:14-18`、`:35-42`（`encodeCallback`）
- **[S15]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/prepare.ts:1-8`（上传即 `file_id`、账号级作用域）、`:41-62`（`uploadResource`）
- **[S16]** `dsh @ 9e7a095:packages/experimental/im-telegram-store/README.zh.md:12`（为什么要持久化：频繁登录被 flood wait）、`:28`（组合包与连接器都没有 Telegram）、`:41-48`（各表丢失后果）、`:58`（实现机制）、`:94-95`（单账号单进程、不保存临时密钥）
- **[S17]** `dsh @ 9e7a095:packages/experimental/im-telegram-store/package.json:2-4`（包名 `@deepseek-ai/dsh-im-telegram-store`、版本 `0.3.0-rc.4`）；`dsh @ 9e7a095:packages/experimental/im-telegram-store/src/store.ts:17-18`（`PLUGIN_NAME`）、`:77-90`（`im_telegram` 存储域）、`:95-106`（`grantKey`：`im-telegram-store/bot-<id>`）、`:115-146`（`createStore`）
- **[S18]** `dsh @ 9e7a095:packages/experimental/im-connector/README.zh.md:12`、`:37-53`（平台注册机制）、`:73`（`access` 接纳规则）；`dsh @ 9e7a095:packages/experimental/im-bundle/README.zh.md:2`、`:12`、`:50`（组合包只插入 `im-connector-lark`、`im-connector-qq`）
- **[S19]** `dsh-im @ 608e46c:src/channels/telegram/telegram-api.mjs:1-14`（base URL、60 s 窗口、最多 4 次尝试、最长等 60 s、“Telegram 按(chat)计新消息”）、`:53-59`（`rateLimitRetryAfter`）、`:123-124`（`CALLBACK_DATA_MAX_BYTES = 64`）、`:208-210`（token 正则）、`:288-299`（`getUpdates`）、`:349-360`（`sendMessage`）、`:394-421`（`sendRichMessage` / `sendRichMessageDraft`）、`:497-508`（只有创建新消息的调用计预算）、`:543-586`（按 chat 排队与预算）、`:588-608`（不计预算的调用遇 429 跳过）、`:614-652`（`editMessageText` / `deleteMessage` / `sendChatAction`）、`:677-724`（`#call`：URL、JSON、`error_code`、`parameters.retry_after`）、`:727-736`（`inspectTelegramToken`：`getMe` + `is_bot`）
- **[S20]** `dsh-im @ 608e46c:src/channels/telegram/telegram-runtime.mjs:101-116`（`mentionedUsername`）、`:122-139`（`withoutBotMention`）、`:408-477`（`normalizeTelegramUpdate`：`tagged`、`message_thread_id`、`reply_to_message` / `external_reply` / `quote`）、`:528-541`（无 `parse_mode` 的注释）、`:1042-1053`、`:1146`（`richMessage: { markdown }`）、`:1662-1686`（`getMe` 身份核对、`getWebhookInfo` 冲突检查）、`:1718-1723`（首次 `offset: -1`）、`:1963-2017`（`#poll` 循环）
- **[S21]** `dsh-im @ 608e46c:src/channels/telegram/telegram-rich-message.mjs:1-2`（`TELEGRAM_RICH_TEXT_LIMIT = 30_000`、`TELEGRAM_REGULAR_TEXT_LIMIT = 4_000`）、`:11-22`（HTML 实体会原样显示的注释）、`:73-85`（`escapedMarkdown`）、`:115-121`（`toTelegramRichMarkdown`）、`:123-152`（`splitTelegramRichMarkdown`）、`:154-161`（`splitTelegramRegularText`）
- **[S22]** `dsh-im @ 608e46c:src/channels/shared/send-limit.mjs:1-12`（为什么按 chat 节流）、`:14-17`（默认 15，范围 1–30）、`:31-39`（`normalizeSendLimitPerMinute`）
- **[S23]** `dsh-im @ 608e46c:src/channels/telegram/telegram-http.mjs:1-21`（`undici`、4 个连接）
- **[S24]** `dsh-im @ 608e46c:src/channels/telegram/config-store.mjs:30-33`（`tokenRefPrefix: 'DSH_TELEGRAM_BOT_TOKEN'`、`botPrefix: 'telegram'`）、`:40`（`TELEGRAM_USER_ID` 正则）、`:108-133`（身份派生与保存）；`dsh-im @ 608e46c:src/channels/shared/token-config-store.mjs:31-37`（`botId = telegram_<摘要>`、`tokenRef = DSH_TELEGRAM_BOT_TOKEN_<摘要>`）
- **[S25]** `dsh-im @ 608e46c:src/channels/telegram/group-triggers.mjs:1-17`（五种触发模式）、`:19-23`（默认 `mention`）
- **[S26]** `dsh @ 9e7a095:vendor/im/adapter-telegram/tests/live/harness.ts:14-16`（`DSH_TELEGRAM_BOT_TOKEN` / `DSH_TELEGRAM_API_ID` / `DSH_TELEGRAM_API_HASH`）、`:19-21`（`DSH_TELEGRAM_USER` / `DSH_TELEGRAM_GROUP`）

### 网页来源（访问日期 2026-12-17）

- **[S27]** https://core.telegram.org/bots/api#getupdates（访问日期 2026-12-17，小节 *getUpdates*）
- **[S28]** https://core.telegram.org/bots/api#sendmessage（访问日期 2026-12-17，小节 *sendMessage*）
- **[S29]** https://core.telegram.org/bots/api#message（访问日期 2026-12-17，小节 *Message*）
- **[S30]** https://core.telegram.org/bots/api#messageentity（访问日期 2026-12-17，小节 *MessageEntity*）
- **[S31]** https://core.telegram.org/bots/api#textquote（访问日期 2026-12-17，小节 *TextQuote*）
- **[S32]** https://core.telegram.org/bots/api#replyparameters（访问日期 2026-12-17，小节 *ReplyParameters*）
- **[S33]** https://core.telegram.org/bots/api#responseparameters（访问日期 2026-12-17，小节 *ResponseParameters*）
- **[S34]** https://core.telegram.org/bots/api#formatting-options（访问日期 2026-12-17，小节 *Formatting options*、*MarkdownV2 style*、*HTML style*、*Markdown style*）
- **[S35]** https://core.telegram.org/bots/api#inputrichmessage 与 https://core.telegram.org/bots/api#sendrichmessage（访问日期 2026-12-17，小节 *InputRichMessage*、*sendRichMessage*）
- **[S36]** https://core.telegram.org/bots/api#rich-message-formatting-options（访问日期 2026-12-17，小节 *Rich messages*、*Rich Message Limits*、*Rich Markdown style*）
- **[S37]** https://core.telegram.org/bots/api#editmessagetext（访问日期 2026-12-17，小节 *editMessageText*）
- **[S38]** https://core.telegram.org/bots/api#deletemessage（访问日期 2026-12-17，小节 *deleteMessage*）
- **[S39]** https://core.telegram.org/bots/api#inlinekeyboardbutton（访问日期 2026-12-17，小节 *InlineKeyboardButton*）
- **[S40]** https://core.telegram.org/bots/api#answercallbackquery（访问日期 2026-12-17，小节 *answerCallbackQuery*）
- **[S41]** https://core.telegram.org/bots/api#getfile 与 https://core.telegram.org/bots/api#sending-files（访问日期 2026-12-17，小节 *getFile*、*Sending files*）
- **[S42]** https://core.telegram.org/bots/api#sendphoto（访问日期 2026-12-17，小节 *sendPhoto*）
- **[S43]** https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this（访问日期 2026-12-17，小节 *My bot is hitting limits, how do I avoid this?*）
- **[S44]** https://core.telegram.org/bots/faq#how-can-i-message-all-of-my-bot-39s-subscribers-at-once（访问日期 2026-12-17，小节 *How can I message all of my bot's subscribers at once?*）
- **[S45]** https://core.telegram.org/bots/faq#what-messages-will-my-bot-get 与 https://core.telegram.org/bots/faq#why-doesn-39t-my-bot-see-messages-from-other-bots（访问日期 2026-12-17，小节 *What messages will my bot get?*、*Why doesn't my bot see messages from other bots?*）
- **[S46]** https://core.telegram.org/bots/faq#how-do-i-get-updates 与 https://core.telegram.org/bots/faq#long-polling-gives-me-the-same-updates-again-and-again（访问日期 2026-12-17，小节 *How do I get updates?*、*Long polling gives me the same updates again and again!*）
- **[S47]** https://core.telegram.org/bots/features#botfather（访问日期 2026-12-17，小节 *BotFather* → *Creating a new bot*、*Generating an authentication token*、*Edit settings*）
- **[S48]** https://core.telegram.org/bots/features（访问日期 2026-12-17，小节 *Privacy mode*、*Testing your bot*、*Rich messages*、*Regular messages*、*Streaming Replies*、*Topics in Private Chats*）
- **[S49]** https://core.telegram.org/bots#how-are-bots-different-from-users 与 https://core.telegram.org/bots#how-do-i-create-a-bot（访问日期 2026-12-17，小节 *How Are Bots Different from Users?*、*How Do I Create a Bot?*）
- **[S50]** https://core.telegram.org/bots/api#making-requests、https://core.telegram.org/bots/api#getting-updates、https://core.telegram.org/bots/api#using-a-local-bot-api-server（访问日期 2026-12-17，小节 *Making requests*、*Getting updates*、*Using a Local Bot API Server*）
- **[S51]** https://core.telegram.org/bots/api#setmysettings（访问日期 2026-12-17，小节 *setMySettings*）
- **[S52]** https://core.telegram.org/bots/api#sendmessagedraft（访问日期 2026-12-17，小节 *sendMessageDraft*）
- **[S53]** https://core.telegram.org/bots/api#chat 与 https://core.telegram.org/bots/api#user（访问日期 2026-12-17，小节 *Chat*、*User*）
- **[S54]** https://core.telegram.org/bots/api#update（访问日期 2026-12-17，小节 *Update*）
- **[S55]** https://core.telegram.org/api/errors（访问日期 2026-12-17，小节 *420 FLOOD*）
- **[S56]** https://core.telegram.org/api/obtaining_api_id（访问日期 2026-12-17，小节 *Obtaining api_id*、*Using the api_id*）
- **[S57]** https://core.telegram.org/bots/api-changelog（访问日期 2026-12-17，小节 *June 11, 2026*（Bot API 10.1，Rich Messages）、*July 14, 2026*（10.2，`blocks`）、*August 24, 2026*（10.3，`can_stop`）、*November 22, 2026*（10.5，`setMySettings`）、*December 31, 2025*（9.3，`sendMessageDraft`、私聊话题）、*March 1, 2026*（9.5，所有 bot 可用 `sendMessageDraft`））
- **[S58]** https://core.telegram.org/bots/api#messagegenerationstopped（访问日期 2026-12-17，小节 *MessageGenerationStopped*）

---

## 8. 机器人账号数量上限（2026-12-18 补查）

- **BotFather 创建的 bot（§3.1 路线 A）**：官方文档**没有**写明每个 Telegram 账号最多能创建多少个 bot，也**没有**提额途径——**未确认**。查过的页面（访问日期均为 2026-12-18）：https://core.telegram.org/bots（*How Do I Create a Bot?*）、https://core.telegram.org/bots/features（*BotFather* → *Creating a new bot* / *Transfer ownership*，以及 *Managed Bots*）、https://core.telegram.org/bots/faq（*General Questions* / *Broadcasting to Users*）、https://core.telegram.org/bots/tutorial（*Obtain Your Bot Token*）、https://core.telegram.org/bots/api-changelog（*Recent changes*，含 *April 3, 2026* 的 Managed Bots）；以上都没有“每账号 N 个 bot”的数字。
- **MTProto 应用（`api_id` / `api_hash`，§3.2 路线 B）**：官方明示 “For the moment each number can only have one api_id connected to it”——**每个手机号 1 个 `api_id`**；措辞是“目前”，页面没有提额说明。来源：https://core.telegram.org/api/obtaining_api_id（*Obtaining api_id*，访问日期 2026-12-18）。
- 相关但不是数量上限的事实：Managed Bots 允许一个“管理 bot”替用户创建并管理其它 bot（链接 `https://t.me/newbot/{manager_bot_username}/{new_username}`，`getManagedBotToken` 取 token），新 bot 归确认创建的用户所有（https://core.telegram.org/bots/features，*Managed Bots*，访问日期 2026-12-18）。

---

## 9. 媒体与引用：Bot API 事实与参考（2026-12-20 补查）

> 目的：为 [设计 §11「媒体与引用设计」](../design/telegram.md#11-媒体与引用设计2026-12-20-追加) 提供“图片 / 文件 + 引用”
> 的事实依据。本节网页访问日期除注明外均为 **2026-12-20**，读的是官方机器可读页（§1.2 的
> `/bots/api/methods/<name>.md`、`/bots/api/types/<name>.md`）。新增出处编号从 [S59] 起，清单在 §9.8。

### 9.1 新增来源

| 简称 | 路径 / 版本 |
|---|---|
| `telegram-bot-api` | `https://github.com/tdlib/telegram-bot-api` master `5df614c91dab8662cfbb24a501ec89949fdcfebb`（Bot API 服务端的开源实现；官方文档写明 “The Bot API server source code is available at telegram-bot-api”）。用到 `telegram-bot-api/Client.cpp`、`Client.h`、`HttpConnection.cpp` |
| `td` | 上表仓库的 `td/` 子模块，指向 `tdlib/td @ f10611ee1f03f91ddae8185483a1ccfd3d664668`；HTTP 请求解析在 `tdnet/td/net/HttpReader.{h,cpp}` |
| 本机实测 | Node `v24.24.0`（全局 `fetch` 即 undici），对本地 `node:http` 服务发请求并记录请求头与字节数 [S71]；只代表 Node 侧行为 |

> `api.telegram.org` 实际部署的版本是否与 `telegram-bot-api` master 一致**无法直接验证**（未确认）。下文凡引用服务端
> 源码都注明“部署版本未确认”；它是最接近权威的证据，但不是官方文档的承诺。

### 9.2 入站媒体

**`Message` 里的媒体字段** [S29]：`photo`（`PhotoSize[]`，“available sizes of the photo”）、`document`、`animation`
（**“when this field is set, the *document* field will also be set”**）、`audio`、`voice`、`video`、`video_note`、`sticker`；
`caption` / `caption_entities` 适用于 animation、audio、document、live photo、paid media、photo、video、voice、widget；
`media_group_id`：“The unique identifier inside this chat of a media message group this message belongs to”——相册里的每一条
都各是一个 `Message`（各一次 update）。

- `PhotoSize` [S62]：`file_id`、`file_unique_id`、`width`、`height`、`file_size`（Optional）。**数组是否按尺寸升序排列：官方没有写，未查到**；
  dsh-im 不依赖顺序，按 `file_size ?? width × height` 取最大（§9.6）。照片的实际编码格式官方也未明示；dsh-im 与 DSH 适配器都按
  `image/jpeg` 填。
- `Document` [S63]：`file_id`、`file_unique_id`、`thumbnail`（Optional）、`file_name`（Optional，“Original filename as defined by the
  sender”）、`mime_type`（Optional，“as defined by the sender”）、`file_size`（Optional，可超 2^31，最多 52 位有效）。
- 被回复的消息来自另一个聊天 / 话题时只有 `external_reply`（`ExternalReplyInfo`），它同样带 `photo` / `document` / `animation` /
  `audio` / … 与 `caption` [S66]；其中的 `file_id` 本 bot 能否下载——**未查到**。
- 相册的 caption 落在哪一条（或是否拆分到多条）：**未查到**。

**`getFile` 与下载** [S41][S60]：bot 只能下载 **20 MB** 以内的文件；成功返回 `File`（`file_id`、`file_unique_id`、`file_size?`、
`file_path?` [S64]），下载链接 `https://api.telegram.org/file/bot<token>/<file_path>` **至少 1 小时**有效，过期重新 `getFile`；官方提醒
“may not preserve the original file name and MIME type”，应在收到 `File` 时保存——本设计直接用 `Message` 里的 `file_name` / `mime_type`，
不依赖 `File`。`file_path` 何时会缺失：**未查到**（dsh-im 对它做了防御性校验，§9.6）。下载端点对无效 / 过期链接返回的状态码与正文：
**未查到**（实现只看 HTTP 是否 2xx）。

服务端对超限 `getFile` 的处理（`telegram-bot-api`，部署版本未确认）：按 `expected_size_` / `downloaded_size_` 推测超限即拒绝，下载
过程中发现超限也会取消下载——两处都返回 **HTTP 400，description `Bad Request: file is too big`**
（`Client.cpp:17810-17821`、`:9917-9922`；常量 `MAX_DOWNLOAD_FILE_SIZE = 20 << 20` 在 `Client.h:73`）[S67]。

**`file_id` 的规则** [S59]：重发 `file_id` **无大小限制**；不能改变类型（video 不能当 photo 发、photo 不能当 document 发）；缩略图不能重发；
重发 photo 会发出全部尺寸；**`file_id` 对单个 bot 唯一、不能跨 bot 使用**；同一文件对同一 bot 也可能有多个有效 `file_id`。
>dsh-imi 的出站文件来自本机路径（合同 §16），**用不到 `file_id` 复用**；`/pending list` 重发的图也是宿主路径，同样用不到。

### 9.3 出站媒体

| 项 | 事实 | 出处 |
|---|---|---|
| 上传方式 | 文件只能用 `multipart/form-data` 上传（`InputFile`：“Must be posted using multipart/form-data in the usual way that files are uploaded via the browser”）；`application/json` 明确 “except for uploading files” | [S50][S65] |
| 三种发送方式与上限 | ① `file_id` 重发：无限制；② HTTP URL：图片 5 MB、其它 20 MB（`sendDocument` 的 URL 方式目前只支持 .PDF / .ZIP）；③ multipart 上传：**图片 10 MB、其它 50 MB** | [S59] |
| `sendPhoto` | `photo` ≤ 10 MB；宽 + 高 ≤ 10000；宽高比 ≤ 20；`caption` 0–1024 “after entities parsing”；`parse_mode` / `caption_entities` 可选；`show_caption_above_media`、`has_spoiler`；`message_thread_id`；**`reply_parameters`** | [S42] |
| `sendDocument` | “files of any type of up to 50 MB… this limit may be changed in the future”；`caption` 0–1024；`parse_mode` / `caption_entities`；`disable_content_type_detection`（“Disables automatic server-side content type detection for files uploaded using multipart/form-data”）；`thumbnail`；`message_thread_id`；**`reply_parameters`** | [S61] |
| `ReplyParameters` | `message_id`、`chat_id?`、`allow_sending_without_reply?`（True 时原消息不存在也照常发送）、`quote?`（必须是原消息精确子串，否则发送失败）… | [S32] |
| 对象字段在 multipart 里的写法 | 对象类型的字段（`reply_parameters`）以 **JSON 字符串**作为普通表单字段的值；服务端把 query / form / JSON 三种来源的字段统一收进 `Query` 的 `args_`、文件进 `files_`，与请求体编码无关（`HttpConnection.cpp:48-50`）；dsh-im 的实际做法 `telegram-api.mjs:471-474` | [S67][S69] |
| caption 的计数单位 | 官方写 “characters”，未说明 UTF-16 还是码点（**未确认**，与 4096 同一问题，§7.1 的取舍同样适用） | [S42] |
| 上传超限 / 坏图片的错误 | 服务端把 tdlib 错误映射为 Bot API 错误；具体 `error_code` / `description` **未查到**，实现一律按“上传失败 → 占位”处理 | — |
| multipart 部件 `Content-Type` 的作用 | 官方未说明部件头对 `sendPhoto` / `sendDocument` 结果的影响（**未查到**）；`disable_content_type_detection` 的存在说明服务端会对上传文件做类型检测 | [S61] |
| 预算 | 媒体消息同样是“新消息”，受单聊天约 1 条/秒与群 20 条/分钟约束；没有专门的媒体额度说明（**未查到**） | [S43] |

### 9.4 流式上传：Node 侧与服务端的可验证事实

**Node 24 全局 `fetch`（undici）**——本机实测 [S71]：

| 行为 | 结果 |
|---|---|
| `body` 是流（Node `Readable` 或 Web `ReadableStream`）而不传 `duplex` | 抛 `TypeError: RequestInit: duplex option is required when sending a body.`；必须 `duplex: 'half'` |
| 流式 body、不设 `content-length` | 发 `transfer-encoding: chunked`，300 000 字节完整到达 |
| 流式 body、显式 `headers['content-length']` | 头被原样发送，**不**用 chunked |
| 实际字节数 ≠ `content-length`（多或少） | 抛 `fetch failed`，`cause.message = 'Request body length does not match content-length header'`——文件在上传中被改写时变成一次上传失败，而不是发出畸形请求 |
| 文件在读取时报 `ENOENT` | 抛 `fetch failed`，`cause.code = 'ENOENT'`；先 `stat` 可以不发包就发现 |
| 手工拼的 multipart 流 | `new Response(init.body, { headers: init.headers }).formData()` 能解析出 `chat_id`、文件（`name` / `size` / `type`）——测试断言不需要 multipart 解析依赖 |
| `FormData` + `Blob` | undici 自动算 `content-length`（300 259 = 字段 + 300 000），`Blob` 必须先整读；filename 以 UTF-8 写入、`"` 转义成 `%22`（与浏览器一致） |

**Bot API 服务端（`td`，部署版本未确认）** [S68]：`tdnet/td/net/HttpReader.cpp` 读完请求头后先按编码选字节流：无 `transfer-encoding`
用 `content-length`；`transfer-encoding` 等于 `chunked`（小写比较，`:590-592`）用 `HttpChunkedByteFlow` 解块；其它值返回 **501**
（`:76-92`）。编码分支在 `content-type` 分支**之前**，所以 chunked 对 `multipart/form-data` 同样有效（`:118-150` 才按 `content-type`
进入 multipart 解析）。`content-length ≥ 2^32` 返回 413（`:114-116`）；boundary ≤ 70 字节；`MAX_FILE_SIZE = 4000 MB` 是 Telegram
服务器文件上限，不是 Bot API 的 10 / 50 MB（`HttpReader.h:108-112`）。

### 9.5 流式上传三选项

| | (a) `form-data` + `node:https` | (b) `fetch` + `ReadableStream` 手工 multipart | (c) 整读 `Blob` + `FormData` |
|---|---|---|---|
| 真流式（合同 §1 / §16） | ✓ | ✓ | ✗（≤ 50 MB 整读） |
| 新依赖 | +1（`form-data`） | 0 | 0 |
| HTTP 栈 | 第二套：超时、中止、`redirect: 'error'`、token 脱敏、错误归一化都要重做 | 复用现有 `fetchImpl` seam 与 `call` 的响应处理 | 复用 |
| `Content-Length` | 库计算 | `stat` 一次，显式头部（实测被尊重）；不设则 chunked（服务端源码接受） | undici 自动 |
| 代码量（估） | ~30 行 + 重做 `call` 的 ~60 行 | `multipart.ts` ~40 行 + `api.ts` 把 `call` 拆成“发请求 / 读结果” | ~5 行 |
| 429 重试 | 重建 form | `open()` 重新打开文件流 | 重建 `FormData` |
| 测试 | 需要替代 `node:https` | `fetchImpl` 直接拿到 body 流，`Response.formData()` 断言 | 同 (b) |
| 合同 | 符合 | 符合 | 需先改措辞（“平台上限有界时允许整读”） |

**推荐 (b)**：零依赖、单一 HTTP 栈、测试缝不变、符合合同；“Telegram 是否接受 chunked”的疑问因显式 `Content-Length` 而不必依赖，
且有服务端源码佐证。(c) 是可用的退路，但要先向 lead 申请改合同措辞。

### 9.6 dsh-im 的做法（Bot API，`https://github.com/xmanrui/dsh-im` 的 `src/channels/telegram/` @ `608e46c`）

- **入站来源判定** [S69]：`telegram-runtime.mjs:169-187`——`photo` 按 `file_size ?? width × height` 取最大，`mediaType: 'image/jpeg'`，
  `name = <file_unique_id>.jpg`；`document` 经 `imageTypeForDocument`（`:150-160`：`mime_type` 在四种图片类型里，**或 `file_name` 以图片
  扩展名结尾**）判为图，否则 `:194-207` 作文件（`name = file_name ?? file_unique_id`）。两者都是**懒加载**的 `load()`，下载在消费处发生。
- **被引用消息的附件**：`:211-246` `telegramReplyAttachments` 把 `reply_to_message` 的 photo / document / audio / voice / video /
  video_note / animation / sticker 全列为附件；`:401-477` `normalizeTelegramUpdate` 的 `replyTo` 取 `message.reply_to_message ??
  message.external_reply`，正文为 `withoutBotMention(text ?? caption ?? '')`。
- **下载**：`telegram-api.mjs:301-347`——`getFile` 先校验 `file_id` 形状（`^[A-Za-z0-9_-]{1,512}$`）；`file_path` 拒绝以 `/` 开头、含
  `\ ? #`、分段 decode 后为 `.` / `..` 的值，再拼 `/file/bot<token>/<file_path>`。流式下载在 `src/channels/shared/file-download.mjs:25-64`
  （`redirect: 'manual'` 并拒绝 3xx、主机白名单、`response.body` 原样作流）；整读在 `src/channels/shared/image-prompt.mjs:54` 起
  （`maxBytes`、15 s 超时）。
- **上传**：`telegram-api.mjs:423-490`——`sendDocument` / `sendPhoto` 用 `FormData` + `new Blob([file.bytes])`，`:452` 要求
  `Buffer.isBuffer(file.bytes)`（**整读**，与 dsh-imi 合同相反）；`reply_parameters` 以 JSON 字符串字段追加（`:471-474`）；注释写明
  “A multipart body can be consumed only once, so every attempt rebuilds it”（`:456`）；上传超时 120 s（`:8`）从真正 dispatch 时起算；
  媒体调用同样进入每聊天预算并在 429 时重试（`#sendMessageCall`，`:505-536`）。
- 只取思路：dsh-im 的每聊天发送队列、多次重试、`deliveryOutcome` 分类、`deliveryEvidence` 都属可靠性功能，AGENTS.md 下不做。

### 9.7 DSH 官方适配器的做法（MTProto，`https://github.com/deepseek-ai/deepseek-harness` 的 `vendor/im/adapter-telegram/src/` @ `9e7a095`）

- **入站解码** `decode.ts:152-176` [S70]：`photo` → `<img src=fileUrl(file_id) mime=image/jpeg width height>`；`document` →
  `<file src name size>`；`sticker` → `img`；`video` / `audio` / `voice` → 对应元素；其它 → `<raw>`。元素里的 `src` 是 `satori:telegram/…`
  内部 URL，**不是字节**。
- **下载路由** `bot.ts:137-150`、`:311-320`：`/file/:fileId` 按文件所在数据中心下载（`FILE_REFERENCE_*` 过期时重读消息刷新 `file_id`，
  [S4]），`downloadAsIterable` 以流为 `Response` 的 body。
- **引用而非载荷** `packages/experimental/im/src/media.ts:19-30`：`ImMediaRef { message, chat, seq, index, kind: 'image' | 'file' | 'audio' |
  'video', src, name?, mime? }`——平台层只产出“可下载的引用”；`:50-53` 只有 `img` / `file` / `audio` / `video` 四种元素带字节；
  `:95-102` `mediaRefs` 按内容顺序编号。入库（admission）在宿主层完成。
- **出站上传** `prepare.ts:41-62`：`ctx.fetch` 取整字节 → `messages.uploadMedia` → 账号级 `file_id`（一次上传所有 chat 复用）。
- 启示：与本仓库合同同构——backend 产字节 / 暂存路径，核心做 admission；Bot API 路线下 `getFile` + 文件端点即可，不需要 MTProto 的
  数据中心路由与引用刷新。

### 9.8 新增引用清单

### 网页来源（访问日期 2026-12-20）

- **[S59]** https://core.telegram.org/bots/api#sending-files（小节 *Sending files*、*Sending by file_id*、*Sending by URL*）
- **[S60]** https://core.telegram.org/bots/api#getfile（小节 *getFile*：20 MB、链接至少 1 小时、不保留文件名 / MIME 的提醒）
- **[S61]** https://core.telegram.org/bots/api#senddocument（小节 *sendDocument*）
- **[S62]** https://core.telegram.org/bots/api#photosize（小节 *PhotoSize*）
- **[S63]** https://core.telegram.org/bots/api#document（小节 *Document*）
- **[S64]** https://core.telegram.org/bots/api#file（小节 *File*：“The maximum file size to download is 20 MB”）
- **[S65]** https://core.telegram.org/bots/api#inputfile（小节 *InputFile*）
- **[S66]** https://core.telegram.org/bots/api#externalreplyinfo（小节 *ExternalReplyInfo*）

### 仓库来源

- **[S67]** `telegram-bot-api @ 5df614c:telegram-bot-api/Client.cpp:17810-17821`（`do_get_file`：推测超限 → 400 `Bad Request: file is too big`）、`:9917-9922`（下载中超限 → 同一错误）、`:11321-11341`（`get_input_file`：multipart 文件或 `file_id` 字符串）；`telegram-bot-api/Client.h:73`（`MAX_DOWNLOAD_FILE_SIZE = 20 << 20`）；`telegram-bot-api/HttpConnection.cpp:48-50`（`args_` 与 `files_` 一并交给 `Query`）
- **[S68]** `td @ f10611e:tdnet/td/net/HttpReader.cpp:76-92`（`content-length` / `transfer-encoding: chunked` / 其它 501）、`:114-116`（413）、`:118-150`（multipart boundary 解析）、`:564-592`（请求头处理，`transfer-encoding` 转小写）；`tdnet/td/net/HttpReader.h:108-112`（`MAX_CONTENT_SIZE = 2^32-1`、`MAX_BOUNDARY_LENGTH = 70`、`MAX_FILE_SIZE = 4000 MB`）
- **[S69]** `dsh-im @ 608e46c:src/channels/telegram/telegram-runtime.mjs:150-160`（`imageTypeForDocument`）、`:169-187`（`telegramImageSource`）、`:194-207`（`telegramFileSource`）、`:211-246`（`telegramReplyAttachments` / `telegramReplyReference`）、`:401-477`（`normalizeTelegramUpdate` 的 images / files / replyTo）；`src/channels/telegram/telegram-api.mjs:8`（`DEFAULT_FILE_UPLOAD_TIMEOUT_MS = 120_000`）、`:301-347`（`getFile` 与下载 URL 校验）、`:423-490`（`sendDocument` / `sendPhoto` 的 FormData + Blob）、`:505-536`（`#sendMessageCall` 的预算与 429 重试）；`src/channels/shared/file-download.mjs:25-64`（流式下载）、`src/channels/shared/image-prompt.mjs:54`（整读下载）
- **[S70]** `dsh @ 9e7a095:vendor/im/adapter-telegram/src/decode.ts:152-176`（媒体元素）、`bot.ts:137-150`、`:311-320`（文件下载路由与流式下载）、`prepare.ts:41-62`（`uploadResource`）；`packages/experimental/im/src/media.ts:19-30`（`ImMediaRef`）、`:50-53`（`MEDIA_KINDS`）、`:95-102`（`mediaRefs`）
- **[S71]** 本机实测：Node `v24.24.0`，脚本对本地 `node:http` 服务发请求并记录请求头与字节数（2026-12-20；脚本 `/tmp/fetch-stream-probe.mjs`、`/tmp/fetch-stream-probe2.mjs`，不入库）；结论见 §9.4 的表格，只代表该 Node 版本的 undici 行为
