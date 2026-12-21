# Discord 机器人接入调研

> 目的：为 dsh-imi `backends/discord` 提供 Discord 机器人接入方式的事实依据。
> 本文只记录事实、来源与未确认项，不包含实现决策；API 名、字段名、配置键保持原文。
> 调研日期：2026-12-17。正文中的 `[S n]` 对应 §7 引用清单。

## 1. 来源与版本

### 1.1 仓库来源

| 简名 | 本地路径 | commit | 角色 |
|---|---|---|---|
| deepseek-harness | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | 首选来源 |
| dsh-im | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | 备选来源，Discord channel 参考实现 |

### 1.2 deepseek-harness 的检索结论：没有 Discord 实现

- 对整个仓库执行 `git grep -i discord`，只命中两处：`README.md:47` 是 DeepSeek Harness 社区的 Discord 邀请链接 [S3]；`vendor/im/adapter-qq/src/ws.ts:4` 的注释说 QQ 官方机器人网关是 “a Discord-like JSON protocol”，与 Discord 平台本身无关 [S2]。
- `vendor/im/README.md` 的 IM 包清单只有 `element/`、`core/`、`adapter-lark/`、`adapter-qq/`、`adapter-telegram/`、`markdown/`，没有 Discord adapter [S1]。
- 目录清单（`ls`，无行号可引）：`packages/experimental/` 下的 `im-*` 只有 `im-bundle`、`im-connector`、`im-connector-lark`、`im-connector-qq`、`im-session-commands`、`im-telegram-store`；`packages/connector/` 只有 `cli-account`、`dingtalk`、`feishu`、`linear`、`notion`、`tencent-docs`、`tencent-meeting`、`upstream-skills`、`wecom`。
- `pnpm-lock.yaml` 中 `discord` 关键字 0 次命中，即也没有引入 Discord SDK 依赖。

因此下文的 Discord 平台事实以 dsh-im 的参考实现（§1.3）和 Discord 官方文档（§1.4）为准。

### 1.3 dsh-im 参考实现

- 代码目录：`src/channels/discord/`，共 8 个文件，约 2087 行；核心是 `discord-runtime.mjs`（Gateway 状态机、入站归一化、路由）和 `discord-api.mjs`（REST 封装）。
- 相关说明：`README.md` 的渠道表与权限表 [S35][S36]、`docs/group-history.md` 的 Discord 小节 [S37]、`CHANGELOG.md` 的 Thread 变更记录 [S38]。
- 实现方式：不使用 Discord SDK，只用全局 `fetch` 与全局 `WebSocket`（`createWebSocket = (url) => new WebSocket(url)`）[S17]；`package.json` 的 `dependencies` 中没有 Discord 相关库 [S40]。

### 1.4 网页来源

- Discord 开发者文档（`docs.discord.com`，Mintlify 站点）：在页面 URL 后加 `.md` 可取得正文。访问日期均为 2026-12-17。
- Discord Help Center《Markdown Text 101》：页面直接访问返回 HTTP 403（Cloudflare 挑战），正文通过 Zendesk Help Center API `GET /api/v2/help_center/en-us/articles/210298617.json` 取得；文章 `updated_at` 为 2026-12-17T15:30:47Z [S80]。

### 1.5 本仓库调研时的旧文档（现已删除）

调研时仓库里的 `backends/discord/docs/protocol.md`、`backends/discord/docs/README.md` 只作线索，
逐条核实结果见 §6.8。这两份是旧实现的文档，在按新设计重写 backend 时已经删除；现在的文档是
`backends/discord/README.md` 与 `backends/discord/docs/design/discord.md`。

## 2. 连接与收发消息

### 2.1 接入方式概览

Discord 机器人用两条通道配合：

| 通道 | 协议与地址 | 用途 |
|---|---|---|
| Gateway | WebSocket（`wss`），示例 `wss://gateway.discord.gg/?v=10&encoding=json` | 接收事件（如 `MESSAGE_CREATE`）、维护连接 |
| REST | HTTPS，Base URL `https://discord.com/api`，版本写在路径中（如 `/v10`） | 创建、编辑、删除消息等资源操作 |

- 官方说明：大多数对 Discord 资源的 REST 操作应通过 HTTP API 完成，而不是 Gateway [S42]；Gateway 是持久的有状态 WebSocket 连接 [S71]。
- Interaction（slash command、组件点击）可以通过 Gateway 或 HTTP interactions endpoint 两种互斥的方式接收 [S77]；本次取得的官方页面中，接收 `MESSAGE_CREATE` 等消息事件的途径只有 Gateway [S42][S46]。
- API 版本：v10、v9 可用，v8、v7、v6 已弃用，更早版本已停用 [S71]。dsh-im 使用 `https://discord.com/api/v10/` [S23]。

### 2.2 Gateway 建立过程

1. **取 WSS URL**：调用 `GET /gateway`（不需要鉴权）或 `GET /gateway/bot`（需要 bot token），响应的 `url` 字段即 WSS 地址；应缓存该值，重连时复用 [S42][S50]。`GET /gateway/bot` 额外返回 `shards`（推荐 shard 数）和 `session_start_limit`（`total`、`remaining`、`reset_after`、`max_concurrency`），并且该结果不应长时间缓存 [S50]。
   dsh-im：启动时并行调用 `GET /users/@me` 与 `GET /gateway/bot` [S25]，校验 `bot.id === config.platformId` 且 `bot.bot === true` [S18]，连接就绪超时默认 20 秒 [S17]。
2. **建立连接**：连接 URL 应显式带查询参数 `v`（API 版本）与 `encoding`（`json` 或 `etf`），可选 `compress`（`zlib-stream` 或 `zstd-stream`）[S42]。dsh-im 强制 `v=10`、`encoding=json`，不启用压缩 [S5]。
3. **Hello**：连接后立即收到 Hello（op `10`），`d.heartbeat_interval` 为心跳间隔（毫秒，官方示例 45000）[S42]。
4. **心跳**：收到 Hello 后先等待 `heartbeat_interval * jitter`（`jitter` 为 0 到 1 的随机数）发送第一个 Heartbeat（op `1`），之后每隔 `heartbeat_interval` 发一次。Heartbeat 的 `d` 是最近收到的事件序列号 `s`，尚未收到任何事件时传 `null`。Discord 对每个 Heartbeat 回复 Heartbeat ACK（op `11`）；两次心跳之间没有收到 ACK，应视为“僵尸连接”，用除 `1000`、`1001` 以外的 close code 断开并重连。Discord 也可能主动发送 op `1`，此时应立即回一个 Heartbeat [S43][S53]。
   dsh-im：首跳延迟 `Math.floor(interval * random())`；未收到 ACK 时 `close(4000)` [S21]。
5. **Identify**：发送 Identify（op `2`），`d` 包含 `token`、`intents`、`properties`（`os`、`browser`、`device`），可选 `compress`、`large_threshold`、`shard`、`presence` [S53]。`properties` 字段的 `$` 前缀写法（如 `$browser`）已弃用 [S53]。dsh-im 发送 `properties: { os: process.platform, browser: 'dsh-im', device: 'dsh-im' }` [S19]。
6. **Ready**：Discord 回复 Ready 事件表示握手成功；其中 `resume_gateway_url` 与 `session_id` 需要缓存，供断线后 Resume 使用 [S44]。
7. **事件格式**：所有事件都是 `{ op, d, s, t }`；`op` 为 `0`（Dispatch）时 `t` 是事件名，`s` 是序列号 [S53]。
8. **发送限制**：应用发送的单个事件不得超过 4096 字节，否则连接被 `4002` 关闭 [S42]；每个连接每 60 秒最多发送 120 个事件（平均每秒 2 个），超限立即断开，重复违规会被撤销 API 访问 [S49]。

**Resume（恢复会话）**

- 需要 `session_id`、`resume_gateway_url`（均来自 Ready 事件）和断线前最后收到的序列号 `s`。新连接应使用 `resume_gateway_url`（带与初次连接相同的查询参数；不使用会导致更高的断线率），然后发送 Resume（op `6`），`d` 为 `{ token, session_id, seq }`，不需要再 Identify。成功后 Discord 按顺序补发遗漏的事件，最后发送 Resumed 事件 [S45][S53]。
- 应尝试 Resume 的场景：收到 Reconnect（op `7`）；收到的 close code 表示可以重连；断线但没有任何 close code；收到 Invalid Session（op `9`）且 `d` 为 `true` [S45]。
- 主动断开时：用 close code `1000` 或 `1001` 关闭会使 session 失效；直接断开 TCP 或使用其他 close code，session 会保留几分钟后超时，便于 Resume [S45]。
- dsh-im：收到 op `7` 或 op `9`、心跳未确认时都以 `close(4000)` 断开；有 `session_id` 时优先 Resume [S19]。

**Opcode 与 close code**

| op | 名称 | 方向 | 说明 |
|---|---|---|---|
| 0 | Dispatch | 收 | 事件 |
| 1 | Heartbeat | 收发 | 心跳 |
| 2 | Identify | 发 | 新会话握手 |
| 6 | Resume | 发 | 恢复会话 |
| 7 | Reconnect | 收 | 应立即重连并 Resume |
| 9 | Invalid Session | 收 | 会话失效，应重连并 Identify 或 Resume |
| 10 | Hello | 收 | 连接后立即发送，含 `heartbeat_interval` |
| 11 | Heartbeat ACK | 收 | 心跳确认 |

以上为官方 Gateway Opcodes 表中与消息收发相关的部分 [S55]。

| close code | 含义 | 官方“是否重连” |
|---|---|---|
| 4004 | Authentication failed（Identify 的 token 不正确） | 否 |
| 4013 | Invalid intent(s)（intent 位值无效） | 否 |
| 4014 | Disallowed intent(s)（传了未开启或未获批的 intent） | 否 |
| 4010 / 4011 / 4012 | Invalid shard / Sharding required / Invalid API version | 否 |
| 4007 | Invalid `seq`（Resume 的序列号无效，需新会话） | 是 |
| 4009 | Session timed out（需新会话） | 是 |
| 4008 | Rate limited（发送过快） | 是 |
| 4000 / 4001 / 4002 / 4003 / 4005 | 未知错误 / 未知 opcode / 解码错误 / 未认证 / 已认证 | 是 |

来源：官方 Gateway Close Event Codes 表 [S55]。dsh-im 把 `4004` 映射为 `discord-401`，把 `4013`、`4014` 映射为 `discord-intents`，这两种情况停止重连；其余按 `1 s → 3 s → 5 s → 10 s → 30 s` 退避重连 [S7][S6]。

**Identify 限额**

- 客户端在 24 小时内最多发起 1000 次 Identify（全局、跨所有 shard，不包括 Resume）。达到上限时，该应用所有活跃会话被终止，**bot token 会被重置**，所有者会收到邮件通知，需要更新应用的 token [S44]。
- `max_concurrency` 是每 5 秒允许的 Identify 请求数；超过时 Discord 回复 Invalid Session（op `9`）[S44][S50]。

### 2.3 Gateway Intents

Intents 是 Identify 时传入的位掩码，表示希望接收哪组事件；API v8 起必填，未指定的 intent 所对应的事件不会下发 [S46]。

与消息收发相关的 intent（官方值）[S46]：

| Intent | 值 | 关联事件 |
|---|---|---|
| `GUILDS` | `1 << 0` | `GUILD_CREATE`、`CHANNEL_CREATE`、`CHANNEL_UPDATE`、`CHANNEL_DELETE`、`THREAD_CREATE`、`THREAD_UPDATE`、`THREAD_DELETE`、`THREAD_LIST_SYNC` 等 |
| `GUILD_MESSAGES` | `1 << 9` | `MESSAGE_CREATE`、`MESSAGE_UPDATE`、`MESSAGE_DELETE`、`MESSAGE_DELETE_BULK` |
| `GUILD_MESSAGE_REACTIONS` | `1 << 10` | `MESSAGE_REACTION_ADD`、`MESSAGE_REACTION_REMOVE` 等 |
| `DIRECT_MESSAGES` | `1 << 12` | `MESSAGE_CREATE`、`MESSAGE_UPDATE`、`MESSAGE_DELETE`、`CHANNEL_PINS_UPDATE` |
| `DIRECT_MESSAGE_REACTIONS` | `1 << 13` | `MESSAGE_REACTION_ADD`、`MESSAGE_REACTION_REMOVE` 等 |
| `MESSAGE_CONTENT` | `1 << 15` | 不对应具体事件，决定消息对象中内容字段是否有值（特权 intent） |

- dsh-im 使用的掩码：`(1 << 0) \| (1 << 9) \| (1 << 12) \| (1 << 15)`，即 `GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT` = 37377 [S4]；测试中断言 `identify.d.intents === 37_377` [S39]。
- **特权 intent**：`GUILD_PRESENCES`、`GUILD_MEMBERS`、`MESSAGE_CONTENT`。使用前必须在 Developer Portal 应用设置的 **Bot** 页 “Privileged Gateway Intents” 中打开；Identify 时传入未开启（或未获批）的特权 intent，连接会被 `4014` 关闭 [S47]。
- 获取门槛：用户数少于 10,000 的应用可以直接在 Developer Portal 开启特权 intent；当应用在所有服务器中的可见用户超过 10,000 时，需要提交审核，获批后每年重新申请 [S47]。另一处说明：需要验证的应用（100 个以上 guilds 的应用必须验证）在验证后还需获批才能使用特权 intent [S46]。
- **`MESSAGE_CONTENT` 的影响范围**：`content`、`embeds`、`attachments`、`components`、`poll` 字段都属于消息内容，没有该 intent 时为空值 [S48][S60]。以下情况例外，没有该 intent 也能拿到内容：应用自己发送的消息；发给应用的 DM；@ 了应用的消息；context menu command 所作用的消息 [S48]。“对应用消息的回复”在用户开启“回复时 ping”时也可拿到内容（不适用于 slash command 的响应）[S74]。
- HTTP API 同样受特权 intent 限制，且与 Gateway Identify 时传的 `intents` 无关 [S47]。

### 2.4 发送文本消息（REST）

- **接口**：`POST /channels/{channel.id}/messages`，可向 guild 文字频道或 DM 频道发消息；成功返回 message 对象，并触发 `MESSAGE_CREATE` 事件 [S63]。
- **鉴权与请求头**：`Authorization: Bot <bot token>` [S71]；`Content-Type` 必须是 `application/json`、`application/x-www-form-urlencoded` 或 `multipart/form-data` 之一，否则返回 `50035` Invalid form body [S71]。
- **请求体**：最少只需 `content`，例如 `{"content": "Hello, World!"}`；`content`、`embeds`、`sticker_ids`、`components`、`files[n]`、`poll`、`shared_client_theme` 至少提供一项 [S63]。
- **限制**：guild 频道需要 `SEND_MESSAGES` 权限；`tts: true` 需要 `SEND_TTS_MESSAGES`；作为回复发送需要 `READ_MESSAGE_HISTORY`，且被引用消息必须存在、不能是系统消息；单个请求最大 25 MiB [S63]。
- **内容净化**：官方警告 Discord 可能剥离某些字符（非法 unicode 或会引起意外格式的字符）；传入用户生成的字符串时应先净化，并用 `allowed_mentions` 防止意外的 mention [S63]。
- **`allowed_mentions`**：`parse` 可取 `"roles"`、`"users"`、`"everyone"`；不传时普通消息默认全部解析（等价于 `["users", "roles", "everyone"]`）；`replied_user` 默认 `false`；`parse` 与 `roles`、`users` 数组互斥。完全禁止 mention 通知用 `"allowed_mentions": {"parse": []}` [S62]。
  dsh-im 的每条消息固定携带 `allowed_mentions: { parse: [], replied_user: false }` [S26]。
- **`nonce` 与 `enforce_nonce`**：`nonce`（最多 25 字符）会出现在对应的 `MESSAGE_CREATE` 事件中；`enforce_nonce: true` 时，同一作者几分钟内相同的 `nonce` 会返回原消息而不重复创建 [S63]。dsh-im 的文件消息用 `nonce` + `enforce_nonce: true` 去重 [S27]。
- **User-Agent**：必须形如 `DiscordBot ($url, $versionNumber)`，可在末尾追加信息；不规范的 User-Agent 可能被 Cloudflare 拦截 [S71]（对应错误码 `40333` [S56]）。dsh-im 使用 `DeepSeek-Harness-dsh-im (https://github.com/xmanrui/dsh-im, 1.1.0)` [S30]。
- **ID 类型**：Snowflake ID 在 HTTP API 中总是字符串（最多 64 位）[S73]。

### 2.5 收到消息事件

`MESSAGE_CREATE` 的 `d` 是 message 对象加上以下额外字段 [S54]：

| 字段 | 类型 | 说明 |
|---|---|---|
| `guild_id?` | snowflake | 消息所在 guild 的 id；ephemeral 消息不带 |
| `member?` | partial guild member | 消息作者的成员属性（如 `nick`）；ephemeral 消息和 webhook 消息不带 |
| `mentions` | user 对象数组 | 消息中 @ 的用户，可附带 partial `member` |
| `channel_type?` | integer | 消息所在频道的类型 |

message 对象中与实现相关的字段 [S60]：

- `id`、`channel_id`、`author`（user 对象，含 `id`、`username`、`global_name`、`bot?` [S79]）、`content`、`timestamp`、`edited_timestamp`
- `mentions`（被 @ 的 user 对象数组）、`mention_roles`（被 @ 的角色 id 数组）、`mention_everyone`（是否 @everyone）[S60]
- `attachments`、`embeds`、`components`、`poll`、`sticker_items`（前四项受 `MESSAGE_CONTENT` 影响）[S60][S48]
- `webhook_id?`（webhook 生成的消息）、`application_id?`（Interaction 或应用 webhook 生成的消息）[S60]
- `type`：`DEFAULT = 0`、`REPLY = 19`、`CHAT_INPUT_COMMAND = 20`、`THREAD_STARTER_MESSAGE = 21`、`CONTEXT_MENU_COMMAND = 23` 等 [S60]
- `message_reference?`、`referenced_message?`（见 §2.6）、`flags?`（消息标志位域）[S60]
- `thread?`（由该消息发起的 thread）[S60]

其他相关事件 [S54]：

- `MESSAGE_UPDATE`：消息被编辑；`d` 与 `MESSAGE_CREATE` 结构相同（`tts` 恒为 `false`）[S54]。
- `MESSAGE_DELETE`：消息被删除；`d` 只有 `id`、`channel_id`、`guild_id?` [S54]。
- ephemeral 消息直接发给用户和 bot，不经过 guild 频道，因此依赖 `DIRECT_MESSAGES` intent，并且不带 `guild_id` 与 `member` [S54]。

事件可能不送达、送达一次或送达多次，客户端应尽可能按幂等方式处理 [S73]。dsh-im 用 `state.hasSeen(messageId)` 对 `MESSAGE_CREATE` 去重 [S20]。

### 2.6 引用与回复

- **发送回复**：请求体带 `message_reference: { message_id, channel_id?, guild_id?, fail_if_not_exists?, type? }`。`fail_if_not_exists` 默认 `true`（被引用消息不存在时报错），设为 `false` 则作为普通消息发送；`channel_id` 在创建回复时可选，但接收时总会带上 [S61]。`type` 为 `0`（`DEFAULT`，普通回复）或 `1`（`FORWARD`，转发）[S61]。
- **接收回复**：`referenced_message?` 只在消息 `type` 为 `19`（REPLY）、`21`（THREAD_STARTER_MESSAGE）、`23`（CONTEXT_MENU_COMMAND）时返回。字段缺失表示后端没有去获取被引用的消息，状态未知；字段存在但为 `null` 表示被引用的消息已删除（或对请求者不可见）[S60]。
- 回复消息的 `message_reference.message_id`、`channel_id`（以及 guild 中的 `guild_id`）指向被回复的消息，且与回复消息本身的 `channel_id`、`guild_id` 相同 [S61]。
- **补取被引用消息**：`GET /channels/{channel.id}/messages/{message.id}`；guild 频道需要 `VIEW_CHANNEL` 与 `READ_MESSAGE_HISTORY` [S65]。
- **错误码**：`160002` Cannot reply without permission to read message history；`160009` Cannot reference a message without permission to read message history [S56]。
- dsh-im：`referenced_message === null` 视为“已删除”；有快照时直接读取其中的 `content`、`author`、`attachments`；字段缺失但有 `message_reference.message_id` 时调用一次 `getMessage` 补取 [S9]。发送时 `message_reference` 带 `fail_if_not_exists: false` [S26]。

### 2.7 私聊 DM 与服务器频道的区分

- DM 消息不属于任何 guild，`guild_id` 缺失；官方对 `guild_id?` 的说明是“消息所在 guild 的 id，ephemeral 消息除外” [S54]。
- `channel_type` 可用于细分频道类型：`DM = 1`、`GROUP_DM = 3`、`GUILD_TEXT = 0`、`GUILD_ANNOUNCEMENT = 5`、`ANNOUNCEMENT_THREAD = 10`、`PUBLIC_THREAD = 11`、`PRIVATE_THREAD = 12`、`GUILD_FORUM = 15`、`GUILD_MEDIA = 16` [S76]；但 `channel_type` 在 `MESSAGE_CREATE` 中是可选字段 [S54]。
- DM 频道对象包含 `recipients`（user 对象数组）[S76]。
- Bot 不能被加入、也不能加入 Group DM [S68]。
- **主动发起 DM**：`POST /users/@me/channels`，请求体 `recipient_id`；若 DM 频道已存在则直接返回。官方警告不要用它向服务器成员群发，短时间打开大量 DM 会被限速或被禁止打开新的 DM [S79]。相关错误码：`50007` Cannot send messages to this user；`50278` Cannot send messages to this user due to having no mutual guilds；`40003` You are opening direct messages too fast [S56]。
- DM 事件需要 `DIRECT_MESSAGES` intent（§2.3）；分片时，不带 `guild_id` 的事件（包括 DM）只发给第一个 shard [S52]。
- dsh-im：`direct = !message.guild_id`，`kind` 取 `direct` 或 `group`；DM 一律视为“已寻址”，guild 消息需要 @ 机器人才算寻址 [S10]。

### 2.8 单条消息的长度上限

| 对象 | 上限 | 来源 |
|---|---|---|
| `content`（创建与编辑相同） | 2000 字符 | [S63][S64] |
| `embeds` | 最多 10 个，合计 6000 字符 | [S63] |
| 附件数量 | 10 个（错误码 `30015`） | [S56] |
| 单个请求 | 25 MiB | [S63] |
| Components V2 的 Text Display | 单个组件 4000 字符；一条消息内所有 Text Display 合计 4000 字符 | [S78] |

官方只写 “up to 2000 characters”，没有说明按 UTF-16 code unit 还是 Unicode code point 计数（未确认）。dsh-im 按 1900 切分正文（前置提示文字时按 1800），审批卡片上限 1950 [S14][S15][S32]。

### 2.9 是否需要 SDK

不需要。协议是公开的 WebSocket JSON 与 REST；官方提到有社区库可以简化 Gateway 的复杂部分，自研实现则需要通读 Gateway 文档 [S42]。dsh-im 的 Discord 渠道只用全局 `fetch` 与全局 `WebSocket`，依赖清单中没有 Discord SDK [S17][S40]。运行环境需要提供全局 `WebSocket` 与 `fetch`（dsh-im 默认直接使用全局对象）[S17]。

## 3. 登录与注册

### 3.1 从零开始的步骤

1. **创建应用**：在 Developer Portal（`https://discord.com/developers/applications`，新建入口带 `?new_application=true`）填写名称并点击 Create；新建的应用默认带有 bot user [S69]。
2. **获取 Bot Token**：进入应用的 **Bot** 页，在 **Token** 下点击 “Reset Token” 生成 bot token。官方提示：token 只显示这一次，除非重新生成，否则无法再次查看 [S69]。
3. **开启 Intent**：在 **Bot** 页的 “Privileged Gateway Intents” 中打开 **Message Content Intent** [S47]。`GUILDS`、`GUILD_MESSAGES`、`DIRECT_MESSAGES` 是普通 intent，不需要在 Portal 操作，只需在 Identify 时传入 [S46]。
4. **配置安装链接**：在 **Installation** 页选择 Install Link（如 “Discord Provided Link”），在 Default Install Settings 的 Guild Install 中加入 `bot` scope（`applications.commands` 默认随 `bot` 一起授予），并在 Permissions 菜单中勾选机器人权限 [S69][S68]。
5. **邀请进服务器**：打开安装链接，选择 “Add to server”，选定服务器完成授权。服务器内安装需要由拥有 `MANAGE_GUILD` 权限的成员授权 [S69]。
6. **配置客户端**：把 bot token 填入客户端，连接 Gateway（§2.2）。

dsh-im 的用户说明与上述步骤一致：使用 Developer Portal 生成的 Bot Token；在 Bot 页的 Privileged Gateway Intents 中启用 Message Content Intent；权限需要 Send Messages、Create Public Threads、Send Messages in Threads、Read Message History，发送结果文件另需 Attach Files [S35][S36][S37]。

### 3.2 需要的 Intent 与权限

Intent 见 §2.3。相关权限位（官方值）[S67]：

| 权限 | 值 | 十进制 | 作用 |
|---|---|---|---|
| `ADD_REACTIONS` | `1 << 6` | 64 | 添加新 reaction |
| `MANAGE_MESSAGES` | `1 << 13` | 8192 | 删除他人消息 |
| `VIEW_CHANNEL` | `1 << 10` | 1024 | 查看频道（含读取文字频道消息） |
| `SEND_MESSAGES` | `1 << 11` | 2048 | 在频道发消息（**在 thread 中无效**） |
| `ATTACH_FILES` | `1 << 15` | 32768 | 上传图片和文件 |
| `READ_MESSAGE_HISTORY` | `1 << 16` | 65536 | 读取消息历史（回复、加 reaction 需要） |
| `MANAGE_THREADS` | `1 << 34` | 17179869184 | 删除、归档 thread，查看所有私有 thread |
| `CREATE_PUBLIC_THREADS` | `1 << 35` | 34359738368 | 创建 public thread 与 announcement thread |
| `CREATE_PRIVATE_THREADS` | `1 << 36` | 68719476736 | 创建私有 thread |
| `SEND_MESSAGES_IN_THREADS` | `1 << 38` | 274877906944 | 在 thread 中发消息 |

- Thread 继承父频道权限，唯一例外是 `SEND_MESSAGES`：用户（含 bot）必须拥有 `SEND_MESSAGES_IN_THREADS` 才能在 thread 中发言 [S67][S75]。
- 隐式权限：拒绝 `VIEW_CHANNEL` 会连带失去该频道的其他权限；拒绝 `SEND_MESSAGES` 会连带失去 `MENTION_EVERYONE`、`SEND_TTS_MESSAGES`、`ATTACH_FILES`、`EMBED_LINKS` [S67]。
- 频道级 permission overwrite 可以覆盖服务器级角色权限，是运行时 `403` 的常见来源 [S67]。
- 权限整数在 API v8+ 以字符串序列化，建议用 Big Integer 库处理 [S67]。

### 3.3 凭据：Bot Token

- **名称与形态**：Bot token，在应用设置的 Bot 页生成。REST 中通过 `Authorization: Bot <token>` 使用 [S71]；Gateway 的 Identify、Resume 通过 `token` 字段使用 [S53]。
- **形态参考**（来自 dsh-im 的校验正则，不是官方规范）：三段以 `.` 分隔，`/^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/` [S24]。
- **校验 token**：`GET /users/@me` 返回当前账号的 user 对象，`bot === true` 即为 bot 账号 [S79]。dsh-im 用此接口（`getCurrentUser`）确认 token 属于 bot，并取 `id` 作为 `platformId`、`username` 作为显示名 [S25][S31]。
- **dsh-im 的配置键**：`botPrefix: 'discord'`、`tokenRefPrefix: 'DSH_DISCORD_BOT_TOKEN'`，配置中保存的是 token 引用名而非明文 [S33]。
- OAuth2 bearer token（有 `expires_in`、可用 `refresh_token` 刷新）是面向用户授权的另一类凭据；bot 用户直接使用 bot token，不需要 bearer token 即可访问大多数 API 并连接 Gateway [S68]。

### 3.4 OAuth2 邀请

- 把 bot 加入服务器必须通过 OAuth2 的 bot 授权流程；bot 不能接受普通邀请 [S68]。
- **授权 URL**：`https://discord.com/oauth2/authorize?client_id=<应用 client id>&scope=bot&permissions=<权限整数>`。参数：`client_id`、`scope`（必须包含 `bot`）、`permissions`（权限位 OR 后的整数）、可选 `guild_id`（预选服务器）、`disable_guild_select`、`integration_type`。该流程不需要 `response_type` 与 `redirect_uri`，因为不需要获取用户的 access token [S68]。
- 只提供 `client_id`（可附带 `permissions`、`guild_id`、`disable_guild_select`）时，使用 Developer Portal 中配置的默认安装设置 [S68]。
- 应用设置中的 “Public Bot” 未勾选时，只有应用所有者能把 bot 加入服务器 [S68]。
- **权限整数示例**（按官方位值计算）：
  - `VIEW_CHANNEL | SEND_MESSAGES | READ_MESSAGE_HISTORY` = 1024 + 2048 + 65536 = **68608**；
  - 再加 `ATTACH_FILES` 为 **101376**；
  - 若由 bot 创建 thread 并在其中发言，再加 `CREATE_PUBLIC_THREADS`（34359738368）与 `SEND_MESSAGES_IN_THREADS`（274877906944），合计 **309237746688**。
- 邀请完成后，bot 与 guild 的关系可以通过 `GET /users/@me/guilds` 查看（返回 bot 所在的 guild 列表，默认最多 200 个）[S79]。

### 3.5 凭据失效与重置

- 官方文档没有说明 bot token 有自动有效期（未确认）。已确认的失效或无效情形：
  - 在 Bot 页 “Reset Token” 会生成新 token，旧 token 不再可用（官方：除非重新生成，否则无法再次查看 token）[S69]。
  - 24 小时内 Identify 超过 1000 次时，Discord 会重置 bot token 并邮件通知所有者，需要更新应用中的 token [S44]。
- **无效 token 的表现**：Gateway 以 `4004` 关闭，官方标记为不应重连 [S55]；REST 返回 `401`，JSON code 为 `50014` Invalid authentication token provided 或 `40001` Unauthorized [S56]。
- **恢复方式**：更新 token 后重新连接。官方建议 token 失效后停止后续请求，因为 `401` 计入无效请求限额（§4.2）[S59]。
- dsh-im 遇到 `4004` 时不再自动重连，连接状态记为 `failed` [S7][S19]。

## 4. 回复预算

### 4.1 速率限制规则

- **按路由计算**：限速针对单个端点，可区分 HTTP 方法；相似端点可能通过 `X-RateLimit-Bucket` 共享额度 [S57]。
- **按顶层资源区分**：计算时按路径中的顶层资源分别计数，顶层资源目前是 `channel_id`、`guild_id`、`webhook_id`。官方例子：`/channels/1234` 超限后仍可正常调用 `/channels/9876`。即**发消息的额度按频道分别计算** [S57]。
- **全局限速**：每个 bot 每秒最多 50 个请求（与路由限速独立）；未提供 Authorization 时按 IP 计算 [S59]。Interaction 相关端点不受全局限速约束 [S59]。
- **官方要求**：限速数值取决于多种因素且可能变化，**不应写死在应用中**，应解析响应头来预防超限并在超限后正确应对 [S57]。
- **响应头**：`X-RateLimit-Limit`（额度）、`X-RateLimit-Remaining`（剩余）、`X-RateLimit-Reset`（重置时刻，epoch 秒）、`X-RateLimit-Reset-After`（多少秒后重置）、`X-RateLimit-Bucket`（限速桶标识）；仅在 `429` 响应中出现 `X-RateLimit-Global`（是否全局）与 `X-RateLimit-Scope`（`user`、`global` 或 `shared`）[S57]。
- **具体数值**：官方文档没有公布 `POST /channels/{channel.id}/messages` 每个频道每秒或每分钟允许多少条，也没有公布编辑消息（`PATCH`）的数值（未确认）。实际额度以响应中的 `X-RateLimit-*` 头为准 [S57]。

### 4.2 超限后的表现

- 返回 HTTP `429 Too Many Requests`，JSON 体为 `{ message, retry_after, global, code? }`：`retry_after` 是等待秒数（浮点），`global` 表示是否全局限速；响应同时带 `Retry-After` 头和 `X-RateLimit-*` 头。应用应依据 `Retry-After` 头或 `retry_after` 字段决定何时重试 [S58]。
- `X-RateLimit-Scope` 的取值：`user`（按 bot 或用户限速）、`shared`（按资源限速，官方示例消息为 “The resource is being rate limited.”）、`global`（bot 或用户的全局限速）[S58][S57]。
- 相关 JSON 错误码：`20028` 频道写操作达到写限速；`20029` 服务器写操作达到写限速；`20016` slowmode 限速 [S56]。
- **无效请求限额**：IP 在 10 分钟内产生 10,000 次无效请求（`401`、`403`、`429`）会被 Cloudflare 临时封禁；`X-RateLimit-Scope: shared` 的 `429` 不计入 [S59]。
- 经常触发且无视限速的 API 用户会被吊销 API key 并被封禁 [S71]。
- Gateway 侧：发送事件超过每 60 秒 120 个会被断开；重复违规会被撤销 API 访问 [S49]。

### 4.3 应对办法与“提升”途径

- **官方途径**：解析 `X-RateLimit-*` 头，额度耗尽时等到重置后再发；避免产生 `429` [S57]。在正常运行中反复被 Cloudflare 封禁的，可以通过 `https://dis.gd/rate-limit` 联系支持，确认是否符合提高全局限额的条件 [S59]。官方文档没有提供提高单路由（按频道）限额的方法（未确认是否存在）。
- **减少请求数的做法**（依据官方接口与上限推出，不是官方建议）：先发送一条消息，再用 `PATCH` 编辑来更新内容，而不是连续发送多条 [S64]；把多条短消息合并到 2000 字符以内 [S63]。
- **dsh-im 的做法**：收到 `429` 时读取 `retry_after`，等待时间限制在 50 ms 到 10 s 之间，**只重试一次**，再失败则抛错 [S30]；长回答用“创建一条消息 → 编辑”流式更新，超过单条上限时才续发新消息 [S15]。

## 5. Markdown 渲染

- **渲染**：Discord 客户端使用 **Markdown 的一个子集** 渲染消息 `content`，并增加了自定义语法（mention、自定义 emoji、时间戳等）[S70]。
- **官方 Help Center 列出的语法**（文章 2026-12-17 更新）[S80]：

| 类型 | 语法 |
|---|---|
| 斜体 | `*italics*` 或 `_italics_` |
| 粗体 | `**bold**` |
| 粗斜体 | `***bold italics***` |
| 下划线 | `__underline__`（可与粗体、斜体叠加） |
| 删除线 | `~~Strikethrough~~` |
| 标题 | 行首 `#`、`##`、`###`（`#` 后需空格） |
| 小字（subtext） | 行首 `-# `（`#` 后需空格） |
| 链接 | `[文字](URL)` |
| 无序列表 | 行首 `-` 或 `*`（后需空格）；行首加 2 个空格缩进 |
| 行内代码 | 用反引号包裹 |
| 多行代码块 | 用三个反引号包裹 |
| 引用 | 行首 `> `；多行引用以 `>>>` 开头 |
| 剧透 | `\|\|文字\|\|`（代码块内不生效） |

- **平台自定义格式**（开发者文档）[S70]：用户 `<@USER_ID>`（`<@!USER_ID>` 已弃用，应与普通 mention 同样处理）、频道 `<#CHANNEL_ID>`、角色 `<@&ROLE_ID>`、自定义 emoji `<:NAME:ID>`、动态 emoji `<a:NAME:ID>`、时间戳 `<t:TIMESTAMP>` 与 `<t:TIMESTAMP:STYLE>`、slash command `</NAME:COMMAND_ID>`。
- **表格**：官方语法列表中没有表格语法。dsh-im 据此把管道表格渲染为等宽代码块（源码注释：“Discord has no table syntax”）[S14]。官方没有明文写“不支持表格”，此处为一致性推断。
- **是否渲染标题与列表——来源矛盾**：开发者文档 Threads 页写“thread-only 频道中 thread 的首条消息和频道 topic 可以包含无序列表和标题的 markdown（**与文字频道不同**）”[S75]；而 Help Center 文章把标题和列表作为通用聊天格式介绍 [S80]，Components 参考页的 Text Display 示例也使用 `#` 与 `-` 并注明 “All the regular markdown rules apply” [S78]。普通文字频道 `content` 中的 `#`、`-` 是否渲染，本次没有实测（未确认）。
- **开启与关闭**：没有开关。创建消息时 `flags` 只能设置 `SUPPRESS_EMBEDS`、`SUPPRESS_NOTIFICATIONS`、`IS_VOICE_MESSAGE`、`IS_COMPONENTS_V2`，没有“关闭 Markdown”的标志位 [S63][S60]。
- **纯文本发送方式**：官方没有提供禁用 Markdown 的参数。可行的替代做法是把文本放进代码块（官方说明剧透语法在代码块内不生效，可见代码块内不解析格式）[S80]；反斜杠转义规则在本次取得的官方页面中没有找到明文（未确认）。官方对用户生成内容的建议是“净化数据”并配合 `allowed_mentions` [S63]。
- **mention 风险**：内容中出现 `<@...>`、`@everyone` 等时，用 `allowed_mentions` 控制是否触发通知（§2.4）[S62]。
- Components V2（`flags` 带 `IS_COMPONENTS_V2`，即 `1 << 15`）的消息不能用 `content`，改用 Text Display 组件承载 Markdown 文本 [S78]。

## 6. 其它对实现有用的事实

### 6.1 群聊中判定“@ 了机器人”

- **判定依据**：`message.mentions` 数组中是否存在 `id` 等于机器人 id 的 user 对象 [S60]。dsh-im：`addressed = direct || message.mentions?.some(m => String(m.id) === String(botId))` [S10]。
- **机器人自身 id 的来源**：Ready 事件的 `user` 字段（user 对象）[S53]（调研时旧文档 protocol.md 记录的做法，该文档已删除），或 `GET /users/@me` 返回的 `id`（dsh-im 的做法）[S18][S31]。
- **是否需要 Intent**：`mentions` 不在受 `MESSAGE_CONTENT` 影响的字段列表（`content`、`embeds`、`attachments`、`components`、`poll`）中，并且 @ 了应用的消息本身属于“内容可见”的例外 [S48][S74]。因此只响应 @ 的 bot 理论上可以不申请 `MESSAGE_CONTENT`（官方观点：能用例外就不应申请）[S74]；代价是没有 @ 机器人的消息（包括其引用快照与附件）内容为空。调研时的旧文档 README.md（已删除）写“不打开 MESSAGE_CONTENT 时 Gateway 会以 4014 关闭”，这只在 Identify 时传入了该 intent 位的前提下成立 [S47]。
- **正文中的 mention 文本**：@ 用户在 `content` 中是 `<@USER_ID>`（或已弃用的 `<@!USER_ID>`），需要剔除后才是用户实际输入 [S70]。dsh-im 的 `stripBotMention` 同时剔除两种写法 [S8]。
- `@everyone`、`@here` 对应 `mention_everyone` 布尔字段，角色对应 `mention_roles` [S60]。
- **过滤自身与其他 bot**：user 对象的 `bot` 字段表示该用户属于某个 OAuth2 应用 [S79]；dsh-im 用 `author.bot === true` 标记 `senderIsBot` [S10]。

### 6.2 Thread（话题 / 线程）

- Thread 是频道内的临时子频道，API v9 起可用；API v8 及以下的 bot 收不到 thread 内的 `MESSAGE_CREATE` 等事件 [S75]。
- **类型**：`ANNOUNCEMENT_THREAD = 10`、`PUBLIC_THREAD = 11`、`PRIVATE_THREAD = 12` [S76]。Public thread 必须基于已有消息创建；`GUILD_TEXT` 上创建的是 `PUBLIC_THREAD`，`GUILD_ANNOUNCEMENT` 上创建的是 `ANNOUNCEMENT_THREAD` [S75]。
- **从消息创建**：`POST /channels/{channel.id}/messages/{message.id}/threads`，参数 `name`（1 到 100 字符）、可选 `auto_archive_duration`（60、1440、4320、10080 分钟）、`rate_limit_per_user`。**创建的 thread 的 id 与源消息的 id 相同**，一条消息只能创建一个 thread（错误码 `160004` A thread has already been created for this message）；触发 `THREAD_CREATE` 与 `MESSAGE_UPDATE` 事件 [S76][S56]。不适用于 `GUILD_FORUM`、`GUILD_MEDIA` 频道 [S76]。
- **Thread 对象字段**：复用 channel 对象的 `id`、`guild_id`、`type`、`name`、`rate_limit_per_user`；`owner_id` 表示发起 thread 的用户，`parent_id` 表示父频道；`thread_metadata` 含 `archived`、`auto_archive_duration`、`archive_timestamp`、`locked` [S75]。
- **归档**：归档的 thread 内不能编辑消息、添加 reaction、使用应用命令，但可以删除消息；**发送消息会自动取消归档** [S75]。guild 有活跃 thread 数量上限（错误码 `160006`）[S56]。
- **Gateway 事件**：`GUILD_CREATE` 的 `threads` 字段包含当前可见的活跃 thread；`THREAD_CREATE`、`THREAD_UPDATE`、`THREAD_DELETE`、`THREAD_LIST_SYNC` 都在 `GUILDS` intent 下 [S46][S75]。
- **Forum 与 Media 频道**（`GUILD_FORUM = 15`、`GUILD_MEDIA = 16`）只能包含 thread，不能直接发消息 [S75]。
- thread 内的消息与其他消息一样通过 `MESSAGE_CREATE` 送达；thread 本身是 channel 对象 [S75]，因此 thread 内消息的 `channel_id` 即 thread 的 id（据 message 对象 `channel_id` 的定义推断 [S60]）。
- **dsh-im 的用法**：在服务器文字频道或公告频道中首次 @ 机器人时，基于该消息创建 thread（名称取正文前 100 个字符，接口封装校验 1 到 100 字符 [S41]），之后的回复都发到该 thread；创建失败时回退为在原频道回复 [S12]；由 bot 自己创建（`owner_id === botId`）的 thread 内，后续消息不再要求 @ [S13]。本仓库 backend 不创建 thread，只在已有 thread 中收发（设计取舍，不是平台限制）。

### 6.3 消息编辑与撤回

- **编辑**：`PATCH /channels/{channel.id}/messages/{message.id}`，字段 `content`、`embeds`、`flags`、`allowed_mentions`、`components`、`attachments` 均可选且可为空。只有消息原作者能编辑 `content`、`embeds`、`flags`、`components`；其他用户只能编辑 `flags` 且需要 `MANAGE_MESSAGES`。编辑 `content` 后，`mentions`、`mention_roles`、`mention_everyone` 会按新内容重建；**编辑请求若不带 `allowed_mentions`，会按默认规则解析 mention**（即可能触发通知）。成功返回 message 对象并触发 `MESSAGE_UPDATE` 事件 [S64]。
- 编辑相关错误码：`50005` Cannot edit a message authored by another user；`30046` Maximum number of edits to messages older than 1 hour reached；`50083` 对已归档 thread 的操作 [S56]。
- **删除**：`DELETE /channels/{channel.id}/messages/{message.id}`；删除自己发送的消息不需要额外权限，删除他人消息需要 `MANAGE_MESSAGES`；成功返回 `204`，触发 `MESSAGE_DELETE` 事件 [S65]。
- **感知他人撤回**：通过 `MESSAGE_DELETE` 事件（只含 `id`、`channel_id`、`guild_id?`）[S54]。对已删除的消息发请求返回 `10008` Unknown message [S56]。
- **dsh-im 的用法**：流式输出用 `createMessage` 创建后再 `editMessage`（`PATCH`，只传需要修改的字段）更新 [S15][S28]；流式预览消息被删除时错误码为 `10008` [S15]。

### 6.4 文件与图片

- **上传方式**：使用 `multipart/form-data` 请求体。文件字段名为 `files[0]`、`files[1]` 等，必须带含 `filename` 的 `Content-Disposition`；非文件参数可以逐个作为表单字段，或整体作为 JSON 放在 `payload_json` 字段；`attachments` 数组中的 `id` 对应 `files[n]` 的下标 [S72][S63]。
- **大小限制**：单文件默认上限 20 MiB（Nitro 用户或服务器 Boost 等级可提高）；单个请求最大 25 MiB [S72][S63]。超限错误码：`40005` Request entity too large；`50045` File uploaded exceeds the maximum size [S56]。
- **权限**：需要 `ATTACH_FILES` [S67]。
- **Embed 中引用附件**：使用 `attachment://filename`，仅支持 `.jpg`、`.jpeg`、`.png`、`.webp`、`.gif` [S72]。
- **附件 URL**：CDN 上的附件 URL 是带过期时间的签名 URL（查询参数 `ex`、`is`、`hm`），收到载荷时有效 [S72]。图片 CDN 的 Base URL 为 `https://cdn.discordapp.com/` [S72]。附件对象含 `content_type`、`filename`、`size`、`url`（dsh-im 读取这些字段）[S22]。
- **dsh-im 的用法**：`createFileMessage` 用 FormData 放 `payload_json` 与 `files[0]`，上传超时默认 120 秒，带 `nonce` 与 `enforce_nonce: true` [S27]；dsh-im 的实测记录称图片附件会在客户端内联显示 [S81]（官方文档中没有关于内联显示的明文，未在官方来源确认）。
- **slowmode**：频道的 `rate_limit_per_user`（0 到 21600 秒）对 bot 不生效 [S76]。

### 6.5 Typing、Reaction 与按钮（可选能力）

- **Typing 指示器**：`POST /channels/{channel.id}/typing`，指示器 10 秒后过期，返回 `204`。官方说明一般不建议 bot 使用，只在处理需要数秒时调用 [S76]。dsh-im 封装了 `sendTyping` 调用该接口 [S29]。
- **Reaction**：`PUT /channels/{channel.id}/messages/{message.id}/reactions/{emoji}/@me`；`emoji` 必须 URL 编码，自定义 emoji 格式为 `name:id`。需要 `READ_MESSAGE_HISTORY`；若没有其他人用同一 emoji 反应过，还需要 `ADD_REACTIONS`。删除自己的 reaction 用同一路径的 `DELETE` [S66]。dsh-im 用 👀、✅、❌ 分别表示处理中、成功、失败 [S34]。接收他人的 reaction 事件需要 `GUILD_MESSAGE_REACTIONS` 或 `DIRECT_MESSAGE_REACTIONS` intent [S46]。
- **按钮（Components）**：消息的 `components` 字段可放 Action Row（每行最多 5 个 Button），交互式组件必须有 `custom_id`（1 到 100 字符）[S78]。用户点击后，Gateway 收到 `INTERACTION_CREATE`，`type` 为 `3`（MESSAGE_COMPONENT）；guild 内用户信息在 `member.user`，DM 内在 `user` [S77][S11]。
- **Interaction 应答**：必须在收到事件后 **3 秒**内通过 `POST /interactions/{interaction.id}/{interaction.token}/callback` 发出首次响应，超时 token 失效；token 有效期 15 分钟。通过 Gateway 收到的 Interaction 必须用 HTTP 应答，不能通过 Gateway 发送 [S77]。响应类型：`4` CHANNEL_MESSAGE_WITH_SOURCE（带消息）、`6` DEFERRED_UPDATE_MESSAGE（确认并稍后编辑原消息）、`7` UPDATE_MESSAGE（直接编辑原消息）[S77]。
- **dsh-im 的用法**：用按钮做审批卡片；无提示文字时发 type `6`，有提示文字时发 type `4` 并带 `flags: 64`（ephemeral）[S16][S32]。

### 6.6 其它协议细节

- **压缩**：JSON 编码下可选 payload 压缩（Identify 时 `compress: true`，按包 zlib 压缩）或 transport 压缩（`zlib-stream`、`zstd-stream`），两者互斥 [S51]。dsh-im 与本仓库均不启用压缩。
- **ID 序列化**：传给 Discord 的 `id` 若不是 bigint 级别的值，返回时可能被序列化为整数；Discord 自己生成的 ID 总是字符串 [S73]。
- **DM 与 shard**：不带 `guild_id` 的事件只发给第一个 shard [S52]。
- **频道对象**：`GUILD_CREATE` 等事件可能缺少 `guild_id` 字段 [S76]。
- **Thread 创建的 slowmode**：`rate_limit_per_user` 同样作用于 thread 的创建 [S76]。

### 6.7 已知的坑

1. Identify 时传入未在 Portal 开启的 `MESSAGE_CONTENT`，连接被 `4014` 关闭；intents 位值无效时被 `4013` 关闭；两者都不应重连 [S55]。
2. 24 小时 1000 次 Identify 的上限意味着重连风暴会直接导致 **bot token 被重置**；应优先 Resume 并做退避 [S44][S45]。
3. 两次心跳之间没有收到 ACK 时要主动断开重连，否则连接会“僵尸化” [S43]。
4. 事件可能重复、丢失或乱序，需按 `message.id` 去重并保持幂等 [S73]。
5. ephemeral 消息不带 `guild_id` 与 `member`，用 `guild_id` 判断 DM 时要先过滤掉 bot 自己发送的消息 [S54][S10]。
6. 编辑消息不带 `allowed_mentions` 时按默认规则解析 mention，可能意外通知用户 [S64]。
7. `referenced_message` 缺失与 `null` 的含义不同（未获取与已删除）[S60]。
8. 附件 URL 带过期时间，需要及时下载 [S72]。
9. `401`、`403`、`429` 都计入 10 分钟 10,000 次的无效请求限额；token 失效后继续请求会导致 IP 被 Cloudflare 封禁 [S59]。
10. `SEND_MESSAGES` 在 thread 内无效，必须另有 `SEND_MESSAGES_IN_THREADS` [S67]。
11. 缺少 `READ_MESSAGE_HISTORY` 时带 `message_reference` 的回复会失败（`160002`、`160009`）；`fail_if_not_exists: false` 只能规避被引用消息不存在的情况，不能规避缺少权限 [S56][S61]。
12. User-Agent 不规范可能被 Cloudflare 拦截（`40333`）[S71][S56]。
13. Discord 可能剥离消息内容中的某些字符，用户生成的内容应先净化 [S63]。
14. 没有特权 intent 时，`GET` 消息等 HTTP 接口返回的内容字段同样为空，与 Gateway 的 `intents` 参数无关 [S47]。

### 6.8 调研时旧文档线索的核实（protocol.md、README.md 均已删除）

| 线索（调研时的 protocol.md / README.md，现已删除） | 核实结果 |
|---|---|
| Gateway URL `wss://gateway.discord.gg/?v=10&encoding=json` | 与官方示例一致 [S42] |
| intents `37377` = `GUILDS \| GUILD_MESSAGES \| DIRECT_MESSAGES \| MESSAGE_CONTENT` | 各位值与官方一致，求和正确 [S46][S4] |
| `content` 上限 2000，按 1900 分段 | 上限与官方一致；计数单位官方未说明 [S63] |
| `4004` 认证失败、`4013` intent 无效、`4014` intent 不允许，均不重连 | 与官方 close code 表一致 [S55] |
| `429` 时读取 `retry_after` 或 `Retry-After` | 与官方一致 [S58] |
| 推荐权限 `68608` = `VIEW_CHANNEL + SEND_MESSAGES + READ_MESSAGE_HISTORY` | 按官方位值计算一致 [S67] |
| `SEND_MESSAGES_IN_THREADS = 1 << 38 = 274877906944` | 与官方一致 [S67] |
| “不打开 MESSAGE_CONTENT 时 Gateway 会以 4014 关闭” | 仅当 Identify 传入了该 intent 位时成立；不传该位不会 `4014`，只是内容字段为空（@ 机器人的消息与 DM 除外）[S47][S48] |
| `channel_type` 缺失时无法区分 Group DM | 官方确认该字段可选；官方另说明 bot 不能被加入 Group DM [S54][S68] |
| 回复需要 `READ_MESSAGE_HISTORY` | 与官方一致 [S63] |
| 不创建 Thread、不编辑消息 | 本仓库的设计取舍；官方接口支持创建 Thread（§6.2）与编辑消息（§6.3）[S76][S64] |
| Node 需要全局 `fetch` / `WebSocket` | dsh-im 同样依赖全局对象 [S17]；具体 Node 版本要求不在本次来源范围内（未核实） |

### 6.9 未确认项与来源矛盾

| 事项 | 状态 | 说明 |
|---|---|---|
| `POST /channels/{channel.id}/messages` 与 `PATCH` 编辑的具体限速数值 | 未确认 | 官方明确不公布固定数值，要求按 `X-RateLimit-*` 头动态处理 [S57] |
| bot token 是否自动过期 | 未确认 | 官方文档没有说明有效期；只说明了 Reset Token 与 Identify 超限导致的重置 [S69][S44] |
| 2000 字符的计数单位（UTF-16 code unit 还是 code point） | 未确认 | 官方只写 “up to 2000 characters” [S63] |
| 普通文字频道 `content` 是否渲染标题与列表 | 来源矛盾 | 开发者文档 Threads 页称与 thread-only 频道不同 [S75]；Help Center 与 Components 参考页将其作为通用格式 [S80][S78]；需实测 |
| 是否存在提高单路由限速的办法 | 未确认 | 官方只提供申请提高全局限速的渠道 [S59] |
| 反斜杠转义 Markdown 的规则 | 未确认 | 本次取得的官方页面中没有明文 [S80][S70] |
| “不支持表格” | 推断 | 官方语法列表中没有表格 [S80]；与 dsh-im 的处理一致 [S14] |
| 不申请 `MESSAGE_CONTENT` 时 @ 消息的内容是否完整 | 未实测 | 官方例外说明 @ 消息可见内容 [S48][S74]，但引用快照、附件是否完整未实测 |
| thread 内消息的 `channel_id` 是否等于 thread id | 推断 | 依据 message 对象 `channel_id` 定义与 thread 即 channel 对象 [S60][S75] |
| 特权 intent 的审核门槛 | 两种表述 | 一处为“用户超过 10,000 需审核” [S47]，另一处为“需验证的应用（100+ guilds）验证后需获批” [S46]；两者可能分别对应用户数与 guild 数，关系未确认 |

## 7. 引用清单

### 仓库来源

- [S1] deepseek-harness @ 9e7a095:vendor/im/README.md:9-14 —— IM 包清单（无 Discord adapter）
- [S2] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/ws.ts:4 —— QQ 网关 “Discord-like JSON protocol” 注释
- [S3] deepseek-harness @ 9e7a095:README.md:47 —— Discord 社区邀请链接
- [S4] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:15 —— `DISCORD_GATEWAY_INTENTS`
- [S5] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:34-40 —— `socketUrl`（`v=10`、`encoding=json`）
- [S6] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:17 —— `RECONNECT_DELAYS_MS`
- [S7] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:56-70 —— `gatewayCloseError`（4004、4013、4014）
- [S8] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:72-78 —— `stripBotMention`
- [S9] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:255-300 —— `discordReplyReference`
- [S10] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:302-344 —— `normalizeDiscordMessage`
- [S11] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:352-379 —— `normalizeDiscordComponentInteraction`
- [S12] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:381-458 —— `resolveDiscordMessageRoute`（首次 @ 创建 Thread）
- [S13] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:101-129 —— `withConversationRoute`（受管 Thread 免 @）
- [S14] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:479-499 —— `#sendText`（1900 切分、表格转代码块）
- [S15] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:532-596 —— `openStream`（创建后编辑的流式输出）
- [S16] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:643-660 —— `answerInteractionCallback`（type 4 / 6）
- [S17] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:724-727 —— 默认 `connectTimeoutMs`、`createApi`、`createWebSocket`（全局 `WebSocket`）
- [S18] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:817-825 —— 启动时调用 `users/@me` 与 `gateway/bot` 并校验身份
- [S19] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:860-1010 —— `#openSocket`（Gateway 状态机）
- [S20] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:1017-1076 —— `#acceptMessage`（`hasSeen` 去重）
- [S21] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:1083-1129 —— 心跳与重连调度
- [S22] dsh-im @ 608e46c:src/channels/discord/discord-runtime.mjs:18-32,168-215 —— 频道类型常量、`cdn.discordapp.com`、附件字段读取
- [S23] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:4 —— `DEFAULT_BASE_URL`
- [S24] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:98-101 —— `validDiscordToken`
- [S25] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:123-133 —— `getCurrentUser`、`getCurrentApplication`、`getGatewayBot`
- [S26] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:165-182 —— `createMessage`
- [S27] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:184-230 —— `createFileMessage`
- [S28] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:232-247 —— `editMessage`
- [S29] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:274-309 —— `sendTyping`、`addOwnReaction`、`removeOwnReaction`
- [S30] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:311-373 —— `#request`（鉴权头、User-Agent、429 处理）
- [S31] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:376-413 —— `inspectDiscordToken`、`inspectDiscordOwner`
- [S32] dsh-im @ 608e46c:src/channels/discord/approval-card.mjs:14-19,36-37 —— 3 秒应答说明、2000 字符上限
- [S33] dsh-im @ 608e46c:src/channels/discord/config-store.mjs:8-11 —— `botPrefix`、`tokenRefPrefix`
- [S34] dsh-im @ 608e46c:src/channels/discord/discord-bridge.mjs:4-9 —— `DISCORD_DESCRIPTOR`（reaction 表情）
- [S35] dsh-im @ 608e46c:README.md:118 —— Discord 渠道接入说明
- [S36] dsh-im @ 608e46c:README.md:178 —— Discord 权限与 Intent 要求
- [S37] dsh-im @ 608e46c:docs/group-history.md:80-87 —— 启用 Message Content Intent 的步骤
- [S38] dsh-im @ 608e46c:CHANGELOG.md:2193-2194 —— Thread 迁移与所需 Intent、权限
- [S39] dsh-im @ 608e46c:test/channels/discord/discord.test.mjs:1889 —— 断言 `intents === 37_377`
- [S40] dsh-im @ 608e46c:package.json:117-128 —— `dependencies`（无 Discord SDK）
- [S41] dsh-im @ 608e46c:src/channels/discord/discord-api.mjs:149-163 —— `startThreadFromMessage`（名称 1 到 100 字符）
- [S81] dsh-im @ 608e46c:docs/方案/出站图片原生呈现落地方案.md:234,348 —— 图片附件内联显示的方案说明与实测记录

### 网页来源（访问日期均为 2026-12-17）

- [S42] https://docs.discord.com/developers/events/gateway（2026-12-17，开头说明；Sending Events；Connection Lifecycle；Connecting；Gateway URL Query String Params；Hello Event）
- [S43] https://docs.discord.com/developers/events/gateway（2026-12-17，Sending Heartbeats：Heartbeat Interval；Heartbeat Requests）
- [S44] https://docs.discord.com/developers/events/gateway（2026-12-17，Identifying；Ready event）
- [S45] https://docs.discord.com/developers/events/gateway（2026-12-17，Disconnecting：Handling a Disconnect；Initiating a Disconnect；Resuming）
- [S46] https://docs.discord.com/developers/events/gateway（2026-12-17，Gateway Intents；List of Intents）
- [S47] https://docs.discord.com/developers/events/gateway（2026-12-17，Privileged Intents；Enabling Privileged Intents；Privileged Intent Access Review；Gateway Restrictions；HTTP Restrictions）
- [S48] https://docs.discord.com/developers/events/gateway（2026-12-17，Message Content Intent）
- [S49] https://docs.discord.com/developers/events/gateway（2026-12-17，Rate Limiting）
- [S50] https://docs.discord.com/developers/events/gateway（2026-12-17，Get Gateway；Get Gateway Bot；Session Start Limit Object）
- [S51] https://docs.discord.com/developers/events/gateway（2026-12-17，Encoding and Compression）
- [S52] https://docs.discord.com/developers/events/gateway（2026-12-17，Sharding 中关于不带 `guild_id` 事件的说明）
- [S53] https://docs.discord.com/developers/events/gateway-events（2026-12-17，Payload Structure；Identify；Identify Connection Properties；Resume；Heartbeat；Ready）
- [S54] https://docs.discord.com/developers/events/gateway-events（2026-12-17，Messages：Message Create；Message Update；Message Delete）
- [S55] https://docs.discord.com/developers/topics/opcodes-and-status-codes（2026-12-17，Gateway Opcodes；Gateway Close Event Codes）
- [S56] https://docs.discord.com/developers/topics/opcodes-and-status-codes（2026-12-17，HTTP Response Codes；JSON Error Codes）
- [S57] https://docs.discord.com/developers/topics/rate-limits（2026-12-17，开头说明；Header Format）
- [S58] https://docs.discord.com/developers/topics/rate-limits（2026-12-17，Exceeding A Rate Limit）
- [S59] https://docs.discord.com/developers/topics/rate-limits（2026-12-17，Global Rate Limit；Invalid Request Limit aka Cloudflare bans）
- [S60] https://docs.discord.com/developers/resources/message（2026-12-17，Message Structure；Message Types；Message Flags）
- [S61] https://docs.discord.com/developers/resources/message（2026-12-17，Message Reference Structure；Message Reference Types；Message Reference Content Attribution）
- [S62] https://docs.discord.com/developers/resources/message（2026-12-17，Allowed Mentions Object）
- [S63] https://docs.discord.com/developers/resources/message（2026-12-17，Create Message）
- [S64] https://docs.discord.com/developers/resources/message（2026-12-17，Edit Message）
- [S65] https://docs.discord.com/developers/resources/message（2026-12-17，Delete Message；Get Channel Message）
- [S66] https://docs.discord.com/developers/resources/message（2026-12-17，Create Reaction；Delete Own Reaction）
- [S67] https://docs.discord.com/developers/topics/permissions（2026-12-17，开头说明；Bitwise Permission Flags；Implicit Permissions；Inherited Permissions (Threads)；Permission Overwrites）
- [S68] https://docs.discord.com/developers/topics/oauth2（2026-12-17，Bot Users；Bot vs User Accounts；Bot Authorization Flow；OAuth2 Scopes；Authorization Code Grant）
- [S69] https://docs.discord.com/developers/quick-start/getting-started（2026-12-17，Step 1: Creating an app：Fetching your credentials；Configuring your bot；Setting up an install link；Adding scopes and bot permissions；Installing your app）
- [S70] https://docs.discord.com/developers/reference（2026-12-17，Message Formatting）
- [S71] https://docs.discord.com/developers/reference（2026-12-17，API Versioning；Authentication；HTTP API：User Agent；Content Type；Rate Limiting；Gateway (WebSocket) API）
- [S72] https://docs.discord.com/developers/reference（2026-12-17，Image Formatting；Signed Attachment CDN URLs；Uploading Files）
- [S73] https://docs.discord.com/developers/reference（2026-12-17，Snowflakes；ID Serialization；Consistency）
- [S74] https://docs.discord.com/developers/gateway/you-might-not-need-a-privileged-intent（2026-12-17，Message Content Intent）
- [S75] https://docs.discord.com/developers/topics/threads（2026-12-17，Backwards Compatibility；Thread Fields；Public & Private Threads；Permissions；Active & Archived Threads；Gateway Events；Forums；Forum and Media Channel Formatting）
- [S76] https://docs.discord.com/developers/resources/channel（2026-12-17，Channel Structure；Channel Types；Start Thread from Message；Trigger Typing Indicator）
- [S77] https://docs.discord.com/developers/interactions/receiving-and-responding（2026-12-17，Interaction Structure；Interaction Type；Receiving an Interaction；Interaction Callback；Interaction Callback Type）
- [S78] https://docs.discord.com/developers/components/reference（2026-12-17，Component Types；Action Row；Button；Text Display）
- [S79] https://docs.discord.com/developers/resources/user（2026-12-17，User Structure；Get Current User Guilds；Create DM）
- [S80] https://support.discord.com/hc/en-us/articles/210298617-Markdown-Text-101-Chat-Formatting-Bold-Italic-Underline（2026-12-17，Text Formatting；Organizational Text Formatting）

## 8. 机器人账号数量上限（2026-12-18 补查）

- **应用（app）及其 bot 用户，按团队计**：官方明示 “Teams can have a maximum of 75 apps.”，即**每个开发者团队最多 75 个应用**。创建应用时在 *Team* 下拉框里选团队，应用归团队所有；选 `Personal` 则“keep the app under your own account's ownership”。来源：https://docs.discord.com/developers/topics/teams（*Managing Your Developer Team* → *Adding Apps to a Team* → *Creating an App*，访问日期 2026-12-18）。
- **按用户个人计（`Personal` 归属）**：同一页只说归个人所有，**没有**给个人账号的应用数上限——**未确认**。查过的页面（访问日期均为 2026-12-18）：https://docs.discord.com/developers/quick-start/overview-of-apps（*Overview of Apps*）、https://docs.discord.com/developers/quick-start/getting-started（*Step 1: Creating an app*）、https://docs.discord.com/developers/platform/bots（*Discord Bots*）、https://docs.discord.com/developers/resources/application（*Application Object* / *Application Flags*）、https://docs.discord.com/developers/topics/teams（全文）以及站点索引 https://docs.discord.com/llms.txt；都没有个人上限的数字。
- **能否提升**：文档**没有**提额、认证或付费提升的说明；https://docs.discord.com/developers/policies/developer-policy（*Developer Policy*）会跳转到 support-dev.discord.com，本次访问返回 403，**未能核对**其中是否有相关条款。

## 9. 媒体与引用：开放平台事实与参考（2026-12-20 补查）

> 目的：为「图片 / 文件 + 引用」的设计（[设计 §11](../design/discord.md#11-媒体与引用设计2026-12-20-追加)）核实平台事实。
> 官方三页于 2026-12-20 重新抓取并逐段核对（[S82] 消息资源、[S83] API 参考、[S84] 贴纸资源；[S85] 变更日志），
> 下文用「小节名」指页内标题。dsh-im 事实来自仓库 `https://github.com/xmanrui/dsh-im`（commit 与 §1.1 相同，`608e46c`）。
> 新增出处编号从 [S82] 起，清单在 §9.9。本文只记事实与来源；实现决策在设计 §11。

### 9.1 入站：`attachments[]` 的字段形状

Message Structure 把 `attachments` 定义为 "any attached files that are not referenced in embeds or components"
——被 embed / component 引用的文件不出现在这个数组里 [S82]。它受 `MESSAGE_CONTENT` 影响（没有该 intent 时为空值，
§2.3 的例外仍适用）[S82]。

Attachment Structure [S82]：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | snowflake | 附件 id |
| `filename` | string | 文件名（必填） |
| `title?` / `description?` | string | 标题 / alt 文本（description ≤ 1024 字符） |
| `content_type?` | string | 媒体类型（**可选**）；官方只写 "the attachment's media type"，没有列取值 |
| `size` | integer | 文件字节数（必填） |
| `url` | string | 源 URL（必填），即 §9.2 的签名 CDN URL |
| `proxy_url` | string | 代理 URL；只支持图片 / 视频 / 音频，其它类型返回 `415 Unsupported Media Type` |
| `height?` / `width?` | ?integer | 图片或视频的尺寸 |
| `placeholder?` / `placeholder_version?` | — | thumbhash 缩略占位（图片或视频） |
| `ephemeral?` | boolean | 临时附件（interaction 的跟随消息） |
| `duration_secs?` | float | 音频或视频时长 |
| `waveform?` | string | 语音消息的采样波形（base64） |
| `flags?` | integer | 附件标志位：`IS_CLIP`、`IS_THUMBNAIL`、`IS_REMIX`（弃用）、`IS_SPOILER`、`CONTAINS_EXPLICIT_CONTENT` 等 |

- **图片 / 视频 / 音频 / 语音都是 `attachments[]` 里的普通附件**，靠 `content_type` 区分，官方没有另设字段。
  语音消息 = 消息级 `flags & IS_VOICE_MESSAGE (1 << 13)` + 唯一一个 `content_type` 以 `audio/` 开头的附件
  （带 `duration_secs` / `waveform`），"No content, stickers, etc..."；客户端上传的是 OGG 容器里的 Opus 流（2023-04-14 起）
  [S82 Voice Messages / Message Flags]。`content_type` 的具体取值（`image/png`、`video/mp4`、语音的 `audio/ogg` 之类）官方**未列**。
  dsh-im 按前缀 `image/` / `audio/` / `video/` 分类（`discord-runtime.mjs:217-227`），正文侧另以文件扩展名兜底判图（`:168-177`）[S87]。
- **sticker**：`sticker_items?` 是"渲染贴纸所需的最少数据" `{ id, name, format_type }`，`format_type` 为 PNG 1 / APNG 2 / LOTTIE 3 / GIF 4 [S84]；
  完整的 `stickers?` 数组已弃用 [S82]。贴纸图片在 `https://cdn.discordapp.com/stickers/<id>.png`，GIF 走 `https://media.discordapp.net/stickers/<id>.gif`
  [S83 Image Formatting]；本 backend 不取。
- **embed**：`embeds[]`（链接预览、rich embed 等）[S82]；与附件一样受 `MESSAGE_CONTENT` 影响。
- **数量**：一条消息最多 10 个附件（错误码 `30015`，§2.8 [S56]）。
- **入站大小上限**：就是发送方的上传上限（§9.5）；官方没有单独的下载上限说明（**未查到**）。

### 9.2 下载：签名 CDN URL

- **URL 形态**：`https://cdn.discordapp.com/attachments/<channel_id>/<message_id>/<filename>?ex=…&is=…&hm=…`（官方示例）；
  Image Base URL 是 `https://cdn.discordapp.com/` [S83 Signed Attachment CDN URLs / Image Formatting]。
- **有效期**：官方原文 "Attachments uploaded to Discord's CDN … have signed URLs with a preset expiry time. Discord automatically
  refreshes attachment CDN URLs that appear within the client, so when your app receives a payload with a signed URL (like when you
  fetch a message), it will be valid." [S83]。**时长没有写明**：示例 URL 的 `ex − is` = `0x65d903de − 0x65c68ede` = 1 209 600 s
  （恰为 14 天），但这只是示例，不是承诺（**未确认**）。参数含义：`ex` 过期时刻（十六进制时间戳）、`is` 签发时刻、`hm` 到过期前一直有效的签名 [S83]。
  标准 CDN 端点（头像、图标等）不签名、不过期 [S83]。
- **鉴权 / 重定向 / 并发 / 大小限制官方都没有写**（**未查到**）。dsh-im 的做法：裸 `GET` 不带任何请求头
  （`file-download.mjs:37-42`、`image-prompt.mjs:72-77`），只认 `https:`，主机白名单 `['cdn.discordapp.com']`
  （`discord-runtime.mjs:32`、`:190-193`、`:209-213`），`redirect: 'manual'` 并把 3xx 当错误（`file-download.mjs:41-48`）；
  图片整读上限 5 MiB（`image-prompt.mjs:3`，按 `Content-Length` 与累计字节双重判断 `:94-120`）、超时 15 s（`:59`）；
  文件流式，故意不设大小 / 时间限制（`file-download.mjs:20-24` 的注释）[S87]。
- **`proxy_url` 不用**：它是代理地址，非图片 / 视频 / 音频类型返回 415 [S82]；源 `url` 对所有类型可用。

### 9.3 引用：`message_reference` 与 `referenced_message`

- **`message_reference`** [S82 Message Reference Structure]：`type?`（0 `DEFAULT` / 1 `FORWARD`，未设按 0）、`message_id?`、
  `channel_id?`（创建回复时可选，**接收时总会有**；forward 必填）、`guild_id?`、`fail_if_not_exists?`（发送侧，默认 true）。
  回复消息（type 19）的 `message_id` / `channel_id` / `guild_id` 指向被回复的消息，且 `channel_id` / `guild_id` 与回复消息本身相同
  （Replies 小节）[S82]。
- **`referenced_message?`**（类型 `?message`）[S82]：**只在消息 `type` 为 19（REPLY）、21（THREAD_STARTER_MESSAGE）、23（CONTEXT_MENU_COMMAND）
  时返回**。三种状态：
  1. 字段是 message 对象 → 被引用消息的快照，与普通消息同形（`content`、`attachments[]`、`sticker_items`、`author`、`member`…）；
  2. 字段**缺失** → "the backend did not attempt to fetch the message that was being replied to, so its state is unknown"
     （这里的 backend 指 Discord 服务端）；
  3. 字段为 **`null`** → 被引用消息已删除，或（type 21）对请求者不可见。
- **官方没有「客户端会缓存 `referenced_message`」之类的说明**（**未查到**）。Gateway 的 `MESSAGE_CREATE` 载荷就是 message 对象加几个额外字段
  （§2.5 [S54]），`referenced_message` 随载荷附带，不需要客户端缓存。
- **补取**：`GET /channels/{channel.id}/messages/{message.id}` 返回 message 对象；guild 频道需要 `VIEW_CHANNEL` 与 `READ_MESSAGE_HISTORY`
  （语音频道另需 `CONNECT`）[S82 Get Channel Message]。本 backend 现在的最小权限是 View Channel + Send Messages（README §3 第 4 步，3072），
  不含 `READ_MESSAGE_HISTORY`。
- **转发（FORWARD）**：`message_reference.type = 1` 的消息（本身 type 0）带 `message_snapshots?[]`——被转发消息的最小字段副本
  （不含 `author`，创建时冻结、不可变）[S82 Message Reference Types / Forwards]。它不是回复，`referenced_message` 不会附带。
- **dsh-im 的做法**（`discord-runtime.mjs:255-300` `discordReplyReference`）[S87]：`message_reference.channel_id` 与本条不同 → `not-found`；
  `referenced_message` 为 `null` → `deleted`；快照的 `id` / `channel_id` 与引用不符 → `not-found`；字段缺失但有 `message_reference.message_id`
  → 返回带 `load()` 的引用，由 `loadReply` 调一次 `getMessage`（`:287-299`、`:390-391`）；没有 `loadReply` 则 `not-delivered`。
  **被引用消息的附件不下载**：`discordReplySnapshot`（`:229-253`）只产出 `attachments: [{ kind: 'image' | 'audio' | 'video' | 'file', name? }]`
  （`sticker_items` 记为 image），没有 `load`；`reply-reference.mjs:111-112` 只下载带 `load` 的 `files` / `images`，所以 Discord 的引用附件
  只以「kind + 文件名」列进引用说明（`:49-67`、`:107-129`）。
- **出站引用**：dsh-im 发送时 `message_reference` 带 `fail_if_not_exists: false`（`discord-api.mjs:173-179`、`:199-205`），
  权限要求见 §6.7 第 11 条；本 backend 仍不做出站引用（设计 §3.5）。

### 9.4 出站：multipart 形状

- **请求体**：`multipart/form-data`；非文件参数 "can be sent as individual form fields or collectively as JSON in the `payload_json`
  form field"；文件字段名 `files[n]`（本设计只用 `files[0]`），"All `files[n]` parameters must include a valid `Content-Disposition`
  subpart header with a `filename` and unique `name` parameter"；`payload_json.attachments[].id` 对应 `files[n]` 的下标 `n` [S83 Uploading Files]。
- **官方示例**（`payload_json` + 两个文件，略去 embed 细节）[S83]：

  ```text
  --boundary
  Content-Disposition: form-data; name="payload_json"
  Content-Type: application/json

  { "content": "Hello, World!", "embeds": [...], "message_reference": { "message_id": "…" },
    "attachments": [ { "id": 0, "description": "Image of a cute little cat", "filename": "myfilename.png" },
                     { "id": 1, "description": "Rickroll gif", "filename": "mygif.gif" } ] }
  --boundary
  Content-Disposition: form-data; name="files[0]"; filename="myfilename.png"
  Content-Type: image/png

  [image bytes]
  --boundary
  Content-Disposition: form-data; name="files[1]"; filename="mygif.gif"
  Content-Type: image/gif

  [image bytes]
  --boundary--
  ```

- **Attachment Request Structure**（`payload_json.attachments[]` 的每一项，Create / Edit 共用）[S82]：`id`（snowflake 或 number；新附件必须等于
  `files[n]` 的 `n`）、`filename?`、`title?`、`description?`（≤ 1024）、`duration_secs?` / `waveform?`（语音消息必填）、`is_spoiler?`
  （2026-06-24 新增 [S85]）。`filename` 可选，但官方示例与 dsh-im 都带（`discord-api.mjs:197`）；本设计带，并与 `files[0]` 的
  `Content-Disposition` 文件名相同（两者是否必须一致——**未查到**）。
- **`payload_json` 子部件的 `Content-Type: application/json`**：官方示例带；RFC 7578 对文本部件的 content-type 是可选的。dsh-im 用
  `FormData.append('payload_json', <string>)`，undici 不给字符串字段加 content-type（telegram 研究 §9.4 的实测表格）。两种写法都在用；
  shared `multipartBody` 不加（`backends/shared/src/multipart.ts:41`）。
- **请求头**：`Content-Type: multipart/form-data; boundary=…`（boundary 由客户端自定，"client libraries will set their own form boundaries"）[S83]；
  `Content-Type` 只能是 `application/json` / `application/x-www-form-urlencoded` / `multipart/form-data`，否则 `50035` [S83 Content Type]。
  鉴权仍是 `Authorization: Bot <token>`。
- **权限**：guild 频道需要 `SEND_MESSAGES`；上传文件需要 `ATTACH_FILES`（§3.2 [S67]）。作为回复发送另需 `READ_MESSAGE_HISTORY`——本设计不作回复发送。
- **错误码**：`40005` Request entity too large；`50045` File uploaded exceeds the maximum size（§6.4 [S56]）。
- **dsh-im**：`createFileMessage`（`discord-api.mjs:184-230`）[S87]——`FormData` 里放 `payload_json`（`allowed_mentions: { parse: [], replied_user: false }`、
  `attachments: [{ id: 0, filename }]`、可选 `nonce` + `enforce_nonce: true`、可选 `message_reference`）和 `files[0]` =
  `new Blob([file.bytes], { type: file.mediaType ?? 'application/octet-stream' }, fileName)`。**Blob 整读**（与合同 §1 的流式要求相反，只取思路）；
  上传超时 120 s（`:5`、`:214-219`）；429 只重试一次（`:351-357`）。图片与文件走同一个方法——Discord 渠道没有 `sendImage`
  （`discord-runtime.mjs:505-512` 只有 `sendFile`；`text-harness-bridge.mjs:1100-1105` 的 `sendImage` 对 Discord 为 `undefined`）。

### 9.5 大小上限

| 项 | 值 | 来源 |
|---|---|---|
| 单文件默认上限 | **20 MiB**，"The default limit is `20 MiB` for all users"；Nitro 用户或服务器的 Boost Tier 可以更高 | [S83 Uploading Files] |
| 对 bot 的默认上限 | **20 MiB**——变更日志 2026-09-03："The default file upload limit has been increased from 10 MiB to 20 MiB for users, bots, webhooks, and interaction responses!" | [S85] |
| 单个请求上限 | **25 MiB** | [S82 Create Message → Limitations] |
| 附件数 | 10 个 / 消息（`30015`） | §2.8 [S56] |

- **Nitro 对 bot 不适用**（Nitro 是用户订阅）；bot 在加成服务器里的上限随该服务器的 Boost Tier 提高，但 REST 发消息仍受"单个请求 25 MiB"约束 [S82]。
  Interaction 载荷里有精确的 `attachment_size_limit`（"calculated as the maximum of these values" [S83]），REST 发消息没有对应字段——
  **bot 在某频道实际能传多大，官方没有给出查询办法**（**未查到**）。
- 官方写的是 MiB（1024²），不是 MB：20 MiB = 20 971 520 字节。
- 入站附件的上限就是发送方的上限：普通服务器 / 私聊里最多 20 MiB，加成服务器里可以更大（各 Tier 的具体数值本节未逐一核对——**未查到**）。

### 9.6 速率限制

- 规则见 §4.1（按路由、按顶层资源 `channel_id` 分别计、`X-RateLimit-Bucket` 标识共享桶、数值不公布也不许写死）[S57]；429 的 `retry_after` 与
  `Retry-After` 见 §4.2 [S58]。
- **附件是否另计一个 `attachments` bucket：未查到**。查过的来源（均为 2026-12-20）：rate-limits 页全文 [S57][S58][S59]；change log 全文
  （`rate.?limit|ratelimit|429` 零命中）[S85]；discord-api-docs 仓库 issue 的词法搜索（`attachments ratelimit bucket`、
  `attachments separate ratelimit`、`attachments bucket in:title` 等多组关键词，没有命中相关条目）。唯一的官方表态是 Discord 员工 2026-01-30
  在 issue #8073 下确认修复了「分开跟踪的消息端点返回相同 bucket id」的 bug [S86]——说明消息端点内部有多个桶、以响应头为准，
  但没有说附件是其中之一。
- 对本设计的影响：**没有**。本 backend 不预设、不解析 `X-RateLimit-*` 做预防（设计 §4.3）；带附件的消息与文字消息走同一条路由
  `POST /channels/{id}/messages`，遇 429 一律按 `retry_after` 等待重发。附件若有独立桶，只表现为"文字没被限而媒体被限"，处理路径相同。

### 9.7 chunked 与 `Content-Length`

- **官方是否接受 `Transfer-Encoding: chunked` 的 multipart 请求：未查到**（reference.md 与 message.md 没有提请求体的传输编码；
  discord-api-docs 仓库按 `chunked` / `content-length` 搜标题零命中）。issue #5250 里有人用 chunked 向 interaction callback 端点发
  160 KB 失败、150 KB 成功，那是 interaction 应答的场景，与 `/channels/{id}/messages` 无关。
- **dsh-im 不依赖 chunked**：`FormData` + `Blob` 由 undici 自动算 `Content-Length`（telegram 研究 §9.4 实测表格末行）。
- **Node 侧可验证事实**（telegram 研究 §9.4，Node 24 undici 实测）：流式 body 必须 `duplex: 'half'`；不设 `content-length` 则 chunked；
  显式 `content-length` 被原样发送、不用 chunked；实际字节数 ≠ `content-length` 时抛 `fetch failed`
  （`Request body length does not match content-length header`）。shared `multipartBody` 返回精确的 `length`
  （`backends/shared/src/multipart.ts:71-75`），本设计据此发显式 `Content-Length`，**不依赖 Discord 是否接受 chunked**。

### 9.8 dsh-im 的 discord 媒体与引用做法要点

- **入站分类**（`discord-runtime.mjs:302-344` `normalizeDiscordMessage`）[S87]：`images` = `attachments` 里 `content_type` ∈ {jpeg, png, webp, gif}
  **或** `filename` 以 `.jpg/.jpeg/.png/.webp/.gif` 结尾的（`:168-177` `attachmentMediaType`）；`files` = 其余有 `url` 的（`:198-215`）——
  所以音频 / 视频附件在 dsh-im 里是当作文件下载的；两者都是懒加载的 `load()`；`plainText` = 无附件、无贴纸、无投票（`:323-325`）。
- **下载**：图片整读（5 MiB 上限、15 s、按 `Content-Length` 预判）；文件流式无上限；都经 `fetchFileStream` / `fetchImageBuffer`：
  `https:` + 主机白名单 + `redirect: 'manual'`（§9.2）。
- **引用**：快照优先，字段缺失时 `getMessage` 补取一次（§9.3）；**引用附件只列 kind + 文件名，不下载**。
- **出站**：`createFileMessage`（FormData + Blob 整读，§9.4）；图片也当文件发（没有 `sendImage`）。dsh-im 的实测记录称图片附件会在客户端内联显示 [S81]
  （官方文档对"哪些附件会内联显示"没有明文——**未查到**）。
- 只取思路：Blob 整读、`nonce` 去重、一次性 429 重试、引用附件的 `getMessage` 补取与 kind 描述，都不照搬（见设计 §11.9 / §11.10）。

### 9.9 本节新增来源

| 编号 | 来源 |
|---|---|
| S82 | https://docs.discord.com/developers/resources/message（2026-12-20：Message Structure；Message Flags；Voice Messages；Attachment Structure；Attachment Request Structure；Attachment Flags；Message Reference Structure；Message Reference Types；Message Reference Content Attribution；Get Channel Message；Create Message → Limitations / JSON/Form Params） |
| S83 | https://docs.discord.com/developers/reference（2026-12-20：HTTP API → Content Type；Image Formatting → Image Base URL / CDN Endpoints；Signed Attachment CDN URLs；Uploading Files） |
| S84 | https://docs.discord.com/developers/resources/sticker（2026-12-20：Sticker Structure；Sticker Format Types；Sticker Item Structure） |
| S85 | https://docs.discord.com/developers/change-log（2026-12-20：September 3, 2026 "Default File Upload Limit Increase"；June 24, 2026 "Attachment Editing and `is_spoiler` Param"；全文无 rate limit 相关条目） |
| S86 | https://github.com/discord/discord-api-docs/issues/8073（2026-01-30 Discord 员工 advaith1 的评论：修复「分开跟踪的消息端点返回相同 bucket id」） |
| S87 | dsh-im @ 608e46c：`src/channels/discord/discord-runtime.mjs:168-215`（`attachmentMediaType` / `discordImageSource` / `discordFileSource`）、`:217-253`（`discordReplyAttachment` / `discordReplySnapshot`）、`:255-300`（`discordReplyReference`）、`:302-344`（`normalizeDiscordMessage`）、`:390-391`（`loadReply`）、`:505-512`（`sendFile`）；`discord-api.mjs:5`、`:173-179`、`:184-230`（`createFileMessage`）、`:351-357`；`src/channels/shared/file-download.mjs:20-64`；`image-prompt.mjs:3`、`:54-132`；`semantic/reply-reference.mjs:49-67`、`:107-129`；`text-harness-bridge.mjs:1093-1105` |
