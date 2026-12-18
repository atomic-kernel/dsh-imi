# Slack 接入调研：Socket Mode 长连接 + Web API

> 调研日期：2026-12-17。范围：Slack 应用（bot）的接入方式——收发消息、从零注册、速率限制、
> Markdown 渲染，以及对实现有用的其它事实。
> 规则：每条事实后标注来源 `[Sn]`，逐条清单见 §7。查不到、或来源互相冲突的地方明确写
> "未确认"并说明冲突，不做猜测。API 名、字段名、配置键保持原文。

## 1. 来源与版本

### 1.1 仓库来源

| 短名 | 本地克隆 | commit | 用到的路径 |
|---|---|---|---|
| `deepseek-harness` | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | `packages/client/ui-secret-mask/`、`packages/experimental/client-ui-im-connector/` |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | `src/channels/slack/*`、`docs/group-history.md`、`README.md`、`plugin-src/host/channels/slack/rpc.mjs`、`package.json` |

两个克隆的 `HEAD` 都已用 `git rev-parse HEAD` 核对，与任务给定值一致。

**`deepseek-harness` 的覆盖情况：没有 Slack 接入实现。**

- 全库按 `(?i)slack` 搜索的命中里，绝大多数只是英文单词 "slack"（余量）或一个与 Slack 无关
  的图片文件名，分布在无关的测试、样式与文档里。
- 与 Slack 平台有关的只剩两类间接痕迹：
  - 凭据脱敏规则把 `xoxa-`、`xoxb-`、`xoxp-`、`xoxr-`、`xoxs-` 列为需要遮罩的凭据前缀 [S1]；
  - IM 连接器的设置界面只认识 `lark` 与 `qq` 两个平台，其它 id 原样显示；测试里把
    `'slack'` 当作"未知平台"的例子 [S2][S3][S4]。
- IM 相关目录里没有 Slack 适配器：`packages/experimental/` 下只有 `im`、`im-bundle`、
  `im-connector`、`im-connector-lark`、`im-connector-qq`、`im-telegram-store`、
  `im-session-commands`、`client-ui-im-connector`；`vendor/im/` 下只有 `adapter-lark`、
  `adapter-qq`、`adapter-telegram`、`core`、`element`、`markdown`；`packages/connector/` 下只有
  `dingtalk`、`feishu`、`wecom` 等，均无 `slack`（目录清单观察）。

结论：Slack 的协议事实无法从 `deepseek-harness` 得到，下文以 `dsh-im` 的 Slack 实现和 Slack
官方文档为准。

**`dsh-im` 的覆盖情况：** `src/channels/slack/` 共 2230 行，包含 app manifest [S5]、Web API
封装 [S6][S7][S8][S9][S10][S11]、Socket Mode 运行时 [S12]–[S18]、凭据绑定 [S19] 以及面向
用户的接入说明 [S21][S22]。它不依赖任何 Slack SDK：`package.json` 里没有 `@slack/*` 依赖
（grep 观察），网络层直接用全局 `fetch` 和全局 `WebSocket` [S11][S16]。

### 1.2 网页来源

官方文档全部来自 `docs.slack.dev`，访问日期均为 2026-12-17；另用 npm registry 查了两个官方
SDK 包的当前版本。URL 与小节名见 §7 的 [S23]–[S40]。

### 1.3 调研时旧文档（现已删除）的使用方式

调研时仓库里的 `backends/slack/docs/protocol.md` 与 `backends/slack/docs/README.md` 只作为
"待核实线索"，不作为来源。下文凡涉及它们的结论都重新回到 §7 的来源核实；核不到的写
"未确认"。这两份是调研时的旧文档（旧实现的文档），在按新设计重写 backend 时现已删除；
现行的文档是同一 backend 目录下的 `backends/slack/README.md`（面向用户）以及
`backends/slack/docs/design/` 下的设计文档（`slack.md`）。

### 1.4 未确认与冲突速览

| 编号 | 事项 | 状态 |
|---|---|---|
| U1 | `apps.connections.open` 是否需要 `connections:write`：方法页写 "No scopes required"，scope 页写带该 scope 的 app-level token 才能调用 [S26][S27] | 来源冲突；实现按"需要"处理（见 §2.1） |
| U2 | Socket Mode 的 ack 是否也受"3 秒"窗口约束：3 秒只写在 Events API 对 HTTP 的说明里 [S23][S25] | 未确认 |
| U3 | `mrkdwn:false` 是否同时让 `<@U…>`、`<!channel>` 等控制序列失效 | 未确认 |
| U4 | `parse` 参数与 `mrkdwn` 的关系：官方原文自相矛盾（见 §5.3） | 来源表述冲突 |
| U5 | "Install to Workspace" / "Reinstall to Workspace" 这两个按钮名称 | 官方页未直接核到；仅 `dsh-im` 文档使用后者 [S21] |
| U6 | 工作区能否强制开启 token 轮换 | 未确认 |
| U7 | 速率限制是否有申请提升的渠道 | 官方页只建议改用日志类服务 [S29] |
| U8 | 任务中提到的 `conversation.usage` | 官方速率限制页与 `chat.postMessage` 页均无此名字 [S28][S29] |
| U9 | `msg_too_long` 是否会由 `chat.postMessage` 返回：该方法页的错误表里没有，`chat.update` 页有 [S28][S36] | 来源不一致 |
| U10 | 入站文本解码顺序（`&amp;` 先解还是后解）：`dsh-im` 先解 `&amp;` [S13]，调研时旧文档 `protocol.md`（已删除）后解 `&amp;` | 协议层面未确认 |
| U11 | `message.channels` / `message.groups` 的 scope、文件上传三步接口的官方页 | 本次未抓取，只引用 `dsh-im` [S5][S10][S21] |
| U12 | `chat.startStream` 等流式接口的 scope 与速率档位 | 未确认 |

## 2. 连接与收发消息

### 2.1 接入方式：Socket Mode 的建立过程

Socket Mode 让应用在不暴露公网 HTTP Request URL 的情况下使用 Events API：Slack 通过一条
WebSocket 连接投递事件，而不是向公网端点发 HTTP 请求 [S23]。

建立过程（官方）[S23]：

1. **调用 `apps.connections.open` 拿 WebSocket URL。** 用 app-level token 调用，token 必须放在
   `Authorization` 请求头里，不能当参数传 [S23][S26]：

   ```http
   POST https://slack.com/api/apps.connections.open
   Authorization: Bearer xapp-...
   Content-type: application/x-www-form-urlencoded
   ```

   成功响应形如 `{"ok": true, "url": "wss://wss.slack.com/link/?ticket=..."}` [S23][S26]。
   这个 URL 是运行时生成的临时票据，会定期刷新，不是固定地址 [S23]。
2. **连接 WebSocket。** 连上后 Slack 先发一条 `hello`：

   ```json
   { "type": "hello", "connection_info": { "app_id": "A1234" }, "num_connections": 1,
     "debug_info": { "approximate_connection_time": 3600 } }
   ```

   `approximate_connection_time`（秒）可用来估计这条连接能撑多久 [S23]。
3. **接收事件。** 事件经 Socket Mode 投递时，在普通 Events API 载荷外多包一层元数据：
   `{ "payload": <事件载荷>, "envelope_id": <唯一串>, "type": <类型>, "accepts_response_payload": <布尔> }`
   [S23]。`payload` 内部就是普通的 Events API 包装对象（`type: "event_callback"` 等）
   [S23][S25]。
4. **逐条确认（ack）。** 每个事件都必须确认，Slack 据此决定是否重试。把收到的 `envelope_id`
   原样发回即可：`{ "envelope_id": "<收到的值>" }` [S23]。
5. **处理断开。** 连接每隔几小时会刷新一次，必须处理 `disconnect` 消息；`reason` 有三种：
   `link_disabled`（应用设置里关掉了 Socket Mode）、`warning`（断开前约 10 秒的预告）、
   `refresh_requested` [S23]。重连时要重新调用 `apps.connections.open` 取新 URL [S23]。

其它官方事实：

- 一个应用最多同时保持 10 条 WebSocket 连接；多连接时每条事件只会投给其中任意一条 [S23][S24]。
- 打开 Socket Mode 后，事件与交互载荷**只**走 WebSocket，不再走 HTTP；应用设置里不再需要、
  也不允许填 Request URL [S23]。
- `apps.connections.open` 的速率档位是 Tier 3（每分钟 50 次以上），支持
  `application/x-www-form-urlencoded` 与 `application/json` [S26]；典型错误有 `invalid_auth`
  （app-level token 无效）、`missing_args`（没给 app-level token）、`not_allowed_token_type` [S26]。
- 调试时可在 WebSocket URL 后加 `&debug_reconnects=true`，把连接时长缩短到 360 秒 [S23]。
- 官方建议用 Bolt 框架或 SDK 处理这些细节，但也完整给出了不用 SDK 自己实现的步骤，只要求
  有支持 WebSocket 的库 [S23]。

`dsh-im` 的实现顺序与此一致：`auth.test`（bot token）→ `apps.connections.open`（app token）
→ `new WebSocket(url)`，只接受 `wss:` 地址 → 收到 `hello` 才算就绪，并从
`connection_info.app_id` 记下应用 id [S16][S17]。收到带 `envelope_id` 的包先回 ack，再处理；
只处理 `type === 'events_api'` 且 `payload.type === 'event_callback'` 的包；收到 `disconnect`
以 code 4000 关闭后重连 [S17]。重连退避为 1、3、5、10、30 秒，封顶 30 秒，`hello` 成功后归零
[S12][S17]。

关于 U1：`connections:write` 的 scope 页写明它"授予生成 WebSocket URI 并连接 Socket Mode 的
权限"，仅支持 app-level token，对应的方法就是 `apps.connections.open` [S27]；而方法页的
Scopes 栏写 "No scopes required" [S26]。两者的差别可以理解为方法页只列 bot/user scope，
app-level scope 单独成页，但这是本文的解读。`dsh-im` 在两处都要求 app-level token 带
`connections:write` [S6][S21]，实现时应按"需要"处理。

**事件订阅（Event Subscriptions）：** 在应用设置的 Event Subscriptions 里开启，然后选择要订阅
的事件；分为 Workspace Events（需要对应 OAuth scope，以安装者视角）和 Bot Events（代表 bot
用户订阅）两类 [S25]。事件能否收到取决于安装时授予的 OAuth scope [S25]。`dsh-im` 的
manifest 订阅 `app_mention`、`message.channels`、`message.groups`、`message.im` 四个
bot events [S5]。

**能否用 Events API 的 Webhook 代替 Socket Mode：可以。** Events API 有两种投递方式——
Socket Mode 或公网 HTTP endpoint，二者可随时在应用设置里切换 [S23][S25]。切到 HTTP 后：

- 需要一个 Slack 能访问的公网 Request URL，Slack 对每个事件发一次 `POST`（`application/json`）
  [S25]；
- 必须在 3 秒内回 HTTP 2xx，否则这次投递算失败，Slack 会重试 3 次（指数退避）；每 60 分钟的
  应答成功率要保持在 5% 以上，否则会被自动停用 [S25]；
- 官方的取舍建议：本地开发和内网环境用 Socket Mode；部署到团队使用时推荐 HTTP，因为
  WebSocket 有状态、不易水平扩展，且服务端会定期回收连接容器 [S24]。要上架 Slack
  Marketplace 必须用 HTTP [S24]。

对 dsh-imi 这种跑在用户本机、没有公网入口的进程，Socket Mode 是更合适的默认方式（这是基于
上述事实的推断，不是来源原话）。

### 2.2 发送文本消息：`chat.postMessage`

- 请求：`POST https://slack.com/api/chat.postMessage`，bot token 需要 scope `chat:write`；
  请求体可以是 `application/x-www-form-urlencoded` 或 `application/json` [S28]。
- token 放在 `Authorization: Bearer <token>` 请求头；用 `application/json` 调写方法时必须
  这样传 [S35]。`dsh-im` 即用 JSON 体 + Bearer 头 [S11]。
- 必填参数只有 `channel`：频道、私有频道或 IM 的 ID（也可用频道名，但官方建议始终用 ID）
  [S28]。给 DM 发消息时，把用户 ID（`U…`）当 `channel` 会自动打开会话，也可以直接用 DM
  的 ID（`D…`）[S28]。
- `text` 是消息正文，默认按 mrkdwn 解析 [S28]（详见 §5）。
- 线程：`thread_ts` 填另一条消息的 `ts` 即成为该消息的回复；官方提醒不要填"回复的 ts"，要填
  父消息的 ts [S28]。`reply_broadcast` 设为 `true` 可把线程回复同时广播到频道（默认
  `false`）[S28]。
- 成功响应：`{ "ok": true, "channel": "C123", "ts": "1503435956.000247", "message": {...} }`；
  调用方应始终检查 `ok`。返回的 `message` 是服务器解析后的对象，可能与提交的内容不同
  （"Your message may mutate"）[S28]。
- 频道成员资格：新建的应用默认**不能**在所有公开频道发言；要么把 bot 邀请进频道，要么申请
  `chat:write.public` [S28]。bot 不在频道时的错误码是 `not_in_channel` / `no_permission` [S28]。

`dsh-im` 发送纯文本时的请求体字段：`channel`、`text`、`mrkdwn`、`thread_ts`（仅线程内有值）、
`link_names: false`、`unfurl_links: false`、`unfurl_media: false`；发 Markdown 时改为
`blocks: [{ type: 'markdown', text }]` 或单独的 `markdown_text` 字段 [S7]。`markdown_text`
不能与 `text` 或 `blocks` 同时出现，否则返回 `markdown_text_conflict` [S7][S28]。

### 2.3 收到消息事件

**事件包装对象。** 不论 Socket Mode 还是 HTTP，业务事件都在 `payload` 里，形如
`{ "type": "event_callback", "team_id": ..., "api_app_id": ..., "event": {...}, "event_id": ...,
"event_time": ..., "authorizations": [...] }` [S25]。其中 `event_id` 在所有工作区内全局唯一
[S25]，适合做去重键；`api_app_id` 标明事件是发给哪个应用的 [S25]。`dsh-im` 用
`payload.event_id` 作为消息 id，并校验 `payload.api_app_id` 与 `hello` 里的 `app_id` 一致
[S14][S17]。

**频道里 @ 应用：`app_mention` 事件。**

- 需要 bot scope `app_mentions:read`；应用必须配置并安装了 bot user [S31]。
- 事件示例 [S31]：

  ```json
  "event": { "type": "app_mention", "user": "U061F7AUR",
             "text": "<@U0LAN0Z89> is it everything a river should be?",
             "ts": "1515449522.000016", "channel": "C123ABC456", "event_ts": "1515449522000016" }
  ```

- `text` 里保留了指向 bot 的 `<@U…>` 原文，需要自己剔除 [S31]。`dsh-im` 用 `event.type ===
  'app_mention'` 作为"被 @" 的事实，并从正文里删除 `<@BOTID>` [S13][S14]。
- 应用不在该会话里时不会收到 `app_mention`；用户可以选择把应用邀请进会话，这时会收到一条
  作为邀请的 `app_mention` [S31]。
- DM 里的消息**不会**以 `app_mention` 投递，无论是否 @ 了 bot；要收 DM 必须订阅
  `message.im` [S31]。
- 官方示例里 `app_mention` 没有 `channel_type` 字段，也没有 `mentions` 数组 [S31]；判定"是否
  @ 了应用"靠事件类型本身（见 §6.1）。

**私聊：`message.im` 事件。** 需要 bot scope `im:history` [S32]。示例：

```json
"event": { "type": "message", "channel": "D024BE91L", "user": "U2147483697",
           "text": "Hello hello can you hear me?", "ts": "1355517523.000005",
           "event_ts": "1355517523.000005", "channel_type": "im" }
```

官方明确：用 `event.channel_type === "im"` 把 DM 与其它 `message.*` 事件区分开 [S32]。

**DM 与频道的区分。** `message.*` 事件靠 `channel_type` 区分：`im` 为私聊，`channel` 为公开
频道，`group` 为私有频道 [S14][S32]。`dsh-im` 的判定是：`type === 'message' &&
channel_type === 'im'` 为私聊；`type === 'app_mention'` 为频道内被 @；`type === 'message'`
且 `channel_type` 为 `channel`/`group` 为频道普通消息 [S14]。

**订阅范围与 scopes 汇总**（bot scope，无 user scope）[S5][S21][S28][S31][S32]：

| 用途 | 事件 / 方法 | scope |
|---|---|---|
| 频道被 @ | `app_mention` | `app_mentions:read` |
| 私聊消息 | `message.im` | `im:history` |
| 公开频道普通消息 | `message.channels` | `channels:history` |
| 私有频道普通消息 | `message.groups` | `groups:history` |
| 发消息 / 编辑 / 删除 | `chat.postMessage` / `chat.update` / `chat.delete` | `chat:write` |
| 读文件 / 传文件 | 文件下载 / 上传 | `files:read` / `files:write` |
| 表情回应 | `reactions.add` / `reactions.remove` | `reactions:write` |
| 打开 Socket Mode | `apps.connections.open` | app-level：`connections:write` |

`dsh-im` 的 manifest 还列了 `im:read` 与 `mpim:history`（后者对应多人私信 `message.mpim`）
[S5]；调研时旧文档 `protocol.md`（已删除）只订阅 `app_mention` 与 `message.im`，属于更小的集合。

**文本内容。**

- 正文在 `event.text`；用户间的提及以 `<@U…>` 出现 [S31]。
- Slack 把 `&`、`<`、`>` 当作控制字符，文本里的这三个字符会以 HTML 实体 `&amp;`、`&lt;`、
  `&gt;` 出现，显示时才解码 [S30]。收到后应解码；`dsh-im` 解码这三个实体 [S13]。
- 解码顺序见 U10：`dsh-im` 先把 `&amp;` 还原成 `&`，再还原 `&lt;`、`&gt;` [S13]；调研时
  旧文档 `protocol.md`（已删除）要求相反顺序（`&amp;` 最后）以避免 `&amp;lt;` 被二次解码。
  官方只说明三个字符需要转义，没有说明是否会双重编码 [S30]，哪种顺序正确未确认。

**线程与引用相关字段。**

- 消息是线程回复时带 `event.thread_ts`（父消息 ts）；`event.ts` 是本条消息的 ts [S14][S25]。
- `dsh-im` 的处理：有 `thread_ts` 时把它作为输出线程；否则用本条消息的 `ts` 作为线程根
  [S14]。要引用的父消息正文不在事件里，`dsh-im` 用 `conversations.history`
  （`oldest` = `latest` = 父 ts，`inclusive: true`，`limit: 1`）按需拉取 [S6]。
- 事件里没有"被引用消息快照"字段（见 `app_mention`、`message.im` 示例）[S31][S32]。

**发送者与机器人消息。**

- 用户 ID 在 `event.user`（通常 `U…` / `W…`）[S14][S31]。
- 其它 bot 或应用发的消息带 `bot_id` / `app_id`，或 `subtype === 'bot_message'` [S14]。
  `dsh-im` 默认丢弃所有 bot/应用消息，需要按"频道 + 发送者"两个白名单同时命中才放行 [S14][S20]。
- `subtype` 不是 `file_share` 的消息会被 `dsh-im` 丢弃；文件分享事件按普通文本处理 [S14]。

**文件与图片。** 文件消息带 `event.files[]`，每项有 `url_private_download` / `url_private`、
`mimetype`、`name`、`title`、`size` [S13][S14]。下载地址在 `files.slack.com` 的 `/files-pri/`
路径下，需要用 bot token 的 `Authorization: Bearer` 头才能取到，并需要 `files:read` [S10][S22]。

### 2.4 单条消息的长度上限

| 字段 / 场景 | 上限 | 超出后的表现 |
|---|---|---|
| `chat.postMessage` 的 `text` | 建议 4000 字符 | 更长的文本可能被 Slack 拆成多条、每条约 4000 字符，响应带 `split_message_timestamps`；超过 40000 字符会被截断并带 `message_truncated` 警告 [S28] |
| `blocks` | 由具体 block 类型决定 | 见各 block 的参考页 [S28] |
| `markdown_text` | 12000 字符 | 官方要求限制在此长度内 [S28][S36] |
| `chat.update` 的 `text` | 4000 字符 | 返回 `msg_too_long` [S36] |

上表字符数的计量单位（字节 / Unicode 码点 / UTF-16 单元）官方页没有写明，未确认；调研时
旧文档 `protocol.md`（已删除）按 UTF-16 单元分段是一种实现选择。

`dsh-im` 的做法：纯文本按 38000 字符预分段，Markdown 按 11000 字符分段，以留出余量 [S12]；
`markdown_text` 超过 12000 字符直接在本地报错 [S8]。

### 2.5 是否需要 SDK

**不需要。** 官方文档完整给出了不用 Bolt / SDK 自己实现 Socket Mode 的步骤，唯一要求是有一
个支持 WebSocket 协议的库 [S23]；Events API 的两种方式也"可以在不使用 SDK 的情况下配置" [S24]。
Web API 就是对 `https://slack.com/api/<method>` 的 `POST`，用 `Authorization: Bearer` 头带
token、JSON 体传参即可 [S28][S35]。`dsh-im` 正是这样做的，没有任何 Slack SDK 依赖 [S11][S16]。

**可选的官方 SDK 及当前版本**（npm registry，访问日期 2026-12-17）：

| 包 | 版本 | 要求 |
|---|---|---|
| `@slack/socket-mode` | `3.2.0` | Node `>=20`；依赖 `@slack/web-api ^8.3.0`，peer 依赖 `undici ^7.0.0 \|\| ^8.0.0` [S39] |
| `@slack/web-api` | `8.9.0` | Node `>=20` [S40] |

Bolt for JavaScript 从 `@slack/bolt@3.5` 起支持 token 轮换 [S34]。引入 SDK 的收益主要是连接
维护、重连与速率限制处理由 SDK 代劳（这是根据 SDK 包描述的推断，未逐一核实）；代价是多
一组依赖。

## 3. 登录与注册：从零开始

Slack 侧没有"注册账号"的步骤，只需要一个 Slack 工作区（可在其下创建应用）和一个在该工作
区有权限创建应用的用户。完整步骤如下。

1. **创建应用。** 打开 <https://api.slack.com/apps?new_app=1>，点 **Create New App** →
   **Pick features** → 填 App Name 并选择开发用的工作区 [S23][S34]。也可以用 manifest 创建，
   manifest 里把 `settings.socket_mode_enabled` 设为 `true` 即同时打开 Socket Mode [S23]；
   `dsh-im` 自带一份完整 manifest（bot scopes、事件订阅、`socket_mode_enabled: true`、
   `token_rotation_enabled: false`）[S5]。
2. **添加 Bot User。** 即 manifest 的 `features.bot_user` [S5][S23]；`app_mention` 要求应用
   配置并安装了 bot user [S31]。
3. **打开 Socket Mode。** 在应用设置的 Socket Mode 页打开 **Enable Socket Mode**；打开后事件
   只走 WebSocket [S23]。
4. **生成 App-Level Token。** 在 **Basic Information** 页底部的 **App-level tokens** 处生成，
   scope 选 `connections:write`，得到以 `xapp-` 开头的 token [S23][S27][S33]。打开 Socket Mode
   时应用设置会引导创建它 [S23]。
5. **配置 Bot Token Scopes**（**OAuth & Permissions** 页）。最小集合是 `app_mentions:read`、
   `chat:write`、`im:history` [S28][S31][S32]；要读频道普通消息再加 `channels:history`、
   `groups:history`，要读写文件再加 `files:read`、`files:write`，要发表情回应加
   `reactions:write` [S5][S21][S22]。以上全部是 bot scope，另有一个 app-level scope
   `connections:write`；不需要任何 user scope [S5][S27][S28][S31][S32]。
6. **订阅事件**（**Event Subscriptions** 页，Subscribe to bot events）：至少 `app_mention` 与
   `message.im`；需要频道普通消息时加 `message.channels`、`message.groups` [S5][S21]。
7. **安装到工作区。** 安装走 OAuth 流程：用户在授权页同意所请求的 scope，Slack 随后签发
   bot token，响应里 `access_token` 以 `xoxb-` 开头、`token_type` 为 `bot` [S35]。未分发的应用
   只能安装在创建它的那个工作区，装到别处会报 `invalid_team_for_non_distributed_app` [S35]。
   使用 Slack CLI 时，`slack run` 里选择 "Create a new app" 会把应用安装到所选团队 [S38]。
   `dsh-im` 文档的说法是：新增 scope 后需要 **Reinstall to Workspace** 重新授权并重连 [S21][S22]；
   scope 只增不减，要去掉 scope 只能撤销整个 token [S35]。界面上按钮的确切名称见 U5。
8. **把 bot 邀请进目标频道。** 应用不在会话里就收不到 `app_mention` [S31]，也不能在该频道
   发言 [S28]；`dsh-im` 文档写的是在频道里用 `/invite @机器人` [S21]。私聊不需要邀请：在
   Slack 的 Apps 里打开应用的 Messages 标签即可，`dsh-im` 的 manifest 开启了
   `app_home.messages_tab_enabled` [S5]；用 `chat.postMessage` 把用户 ID 当 `channel` 也能主动
   打开 DM [S28]。
9. **把两个 token 填进应用配置。** Bot Token（`xoxb-`）与 App-Level Token（`xapp-`）各一
   [S33]。`dsh-im` 用正则 `^xoxb-[A-Za-z0-9-]{16,}$` 与 `^xapp-[A-Za-z0-9-]{16,}$` 校验形状
   [S6]；本仓库的约定是从环境变量 `DSH_IMI_SLACK_BOT_TOKEN`、`DSH_IMI_SLACK_APP_TOKEN`
   读取（这是本仓库的配置约定，不是 Slack 的事实）。
10. **验证凭据。** 用 bot token 调 `auth.test`，应返回 `team_id`、`user_id`、`bot_id`；再用
    app token 调 `apps.connections.open`，应返回 `wss:` 地址，否则说明 Socket Mode 未开启或缺
    `connections:write` [S6]。

**凭据会不会过期、如何轮换：**

- **默认都不过期。** 不开轮换时 bot token 永不过期 [S34][S35]；app-level token 默认也不过期
  [S33]。
- **bot token 轮换**是可选开关，在应用的 **OAuth & Permissions** 页或 manifest 的
  `settings.token_rotation_enabled: true` 打开；开启后 access token 每 12 小时过期，字符串前缀
  变为 `xoxe.xoxb-`；用 `oauth.v2.access`（`grant_type=refresh_token`，并带 `client_id`、
  `client_secret`）换新 token，refresh token 一次性使用，同时最多 2 个有效 access token
   [S34]。轮换一旦打开就不能再关闭 [S33][S34]。
- **app-level token 轮换**也是可选，在 App-Level Tokens 设置区或 manifest 的
  `settings.app_level_token_rotation_enabled: true` 打开；前缀变为 `xoxe.xapp-`，同样 12 小时
   过期；轮换后的 token 可照常用于 `apps.connections.open`；开启前创建的 token 不受影响
  [S33]。
- **实现提醒：** 开了轮换的 token 前缀是 `xoxe.xoxb-` / `xoxe.xapp-`，不匹配 `dsh-im` 和本仓库
  使用的 `^xoxb-` / `^xapp-` 正则 [S6]（推论）。首版不实现轮换时，应在文档里说明不要打开
  这两个开关；`dsh-im` 的 manifest 明确写了 `token_rotation_enabled: false` [S5]。
- **何时失效：** 工作区卸载应用、用户移除其配置、或最初安装应用的用户账号被停用时，token
  会被撤销；可用 `auth.revoke` 主动撤销单个 token，`apps.uninstall` 会撤销该安装的全部
  token [S34][S35]。
- 工作区能否强制应用使用轮换：未确认（U6）。

## 4. 回复预算：速率限制

**规则：按"每个方法 × 每个工作区 × 每个应用"计，窗口为每分钟** [S29]。每个 Web API 方法
属于一个档位 [S29]：

| 档位 | 限额 | 说明 |
|---|---|---|
| Tier 1 | 每分钟 1 次以上 | 允许少量突发 [S29] |
| Tier 2 | 每分钟 20 次以上 | 多数方法至少 20 次/分钟 [S29] |
| Tier 3 | 每分钟 50 次以上 | `apps.connections.open`、`chat.update`、`chat.delete` 属于此档 [S26][S36][S37] |
| Tier 4 | 每分钟 100 次以上 | [S29] |
| Special | 因方法而异 | `chat.postMessage`：每个频道约每秒 1 条，另有工作区级上限 [S28][S29] |

**发消息的限额：**

- 每个频道每秒 1 条消息，不论通过 `chat.postMessage`、incoming webhook 还是其它途径 [S29]。
  允许短时突发，但不保证突发部分的消息一定被保存或显示 [S29]。
- 工作区级上限：整个工作区每分钟"数百条"，并给予较宽松的突发额度（官方未给精确数字）
  [S28]。
- Events API：每个工作区每个应用每 60 分钟 30000 次投递，超出时会收到 `app_rate_limited`
  事件 [S29]。
- 所有 Slack 付费方案使用相同的档位 [S29]。

**未上架应用的限制（对本项目很重要）：** 未在 Slack Marketplace 上架且未通过审核的应用
按 Tier 1 限额处理，并且 `conversations.history`、`conversations.replies` 每次请求最多返回
15 条消息；内部应用（internal apps）与已上架应用不受影响 [S29]。自建应用属于哪一类，官方页
只说"unlisted apps"受此限制，未给出"internal apps"的判定标准，未确认。

**超出后的表现：**

- 返回 `HTTP 429 Too Many Requests`，并带 `Retry-After` 响应头，值是等待的秒数，例如
  `Retry-After: 30` [S29]。限制只作用于"同一方法、同一工作区"；其它方法、其它工作区不受
  影响 [S29]。
- `chat.postMessage` 的错误表里还有 `ratelimited`（"Refer to the Retry-After header"）与
  `rate_limited` 两个错误码 [S28]；它们对应 HTTP 429 还是 HTTP 200 + `ok: false`，官方页没有
  写明，未确认。稳妥的做法是两种情况都按限流处理。
- 短时间超过每秒 1 条时，用户端会看到"应用的某些消息未显示"的错误提示 [S29]。
- 官方建议按"每个方法每秒 1 次请求"设计，突发由 Slack 适度容忍 [S29]。

**`dsh-im` 的处理：** 遇到 HTTP 429 读取 `retry-after` 头（秒），等待时间限制在 100 毫秒到
10 秒之间，只重试一次 [S11]；表情回应与文件上传完成步骤不重试 [S9][S10]。

**有没有提升办法：** 官方速率限制页没有提供申请提高额度的途径，只建议需要更高吞吐的场景
改用 Papertrail、Splunk 等日志聚合服务 [S29]（U7）。可行的做法都是应用侧节流：同一频道
两次发送间隔不少于 1 秒、把一轮回答合并成更少的消息。

**关于 `conversation.usage`：** 官方速率限制页与 `chat.postMessage` 页都没有名为
`conversation.usage` 的字段或接口 [S28][S29]（U8）。可观测的相关信息只有 429 响应的
`Retry-After` 头 [S29]、Events API 的 `app_rate_limited` 事件 [S29]，以及 Web API 响应里表示
token 当前 scope 的 `x-oauth-scopes` 头 [S35]。

## 5. Markdown 渲染

### 5.1 Slack 是否渲染 Markdown

渲染，但用的是 Slack 自己的 `mrkdwn` 语法：它受 Markdown 启发，规则不同 [S30]。
`chat.postMessage` 的 `text` 字段默认就按 `mrkdwn` 解析 [S28][S30]。

### 5.2 支持的语法（`mrkdwn`）[S30]

| 效果 | 写法 |
|---|---|
| 粗体 | `*粗体*` |
| 斜体 | `_斜体_` |
| 删除线 | `~删除线~` |
| 行内代码 | `` `行内代码` ``（内部不再解析其它格式） |
| 多行代码块 | 三个反引号包住 |
| 引用块 | 行首加 `>`，可连续多行 |
| 换行 | 文本中的 `\n` |
| 链接 | 直接写 URL 自动成链；或 `<https://…\|显示文字>`；邮件 `<mailto:…\|文字>` |
| 列表 | 没有专门的列表语法，只能用普通文字加换行模拟（如每行以 `- ` 开头） |
| 表情 | `:tada:` 冒号写法；直接写 Unicode 表情会被转换成冒号写法 |
| 提及用户 | `<@U012AB3CD>` |
| 链接到频道 | `<#C123ABC456>` |
| 特殊提及 | `<!here>`、`<!channel>`、`<!everyone>` |
| 日期 | `<!date^时间戳^格式\|兜底文字>` |

标题、表格、有序列表、脚注等在这页里没有列出，应视为不受支持（未确认，官方只是未提及）。
字面量中的 `&`、`<`、`>` 必须转义成 `&amp;`、`&lt;`、`&gt;`，否则会被当作控制字符 [S30]。

### 5.3 怎样开启或关闭

- **关闭：** `chat.postMessage` 传 `mrkdwn: false`，官方说明是"Disable Slack markup parsing by
  setting to `false`. Enabled by default." [S28]。这是发送纯文本的正规方式。
- **自动解析：** 顶层 `text` 默认不做 `@here`、`#频道` 这类自动解析，除非传 `link_names`；
  URL 默认仍会自动成链，传 `parse: none` 可关闭 [S30]。官方建议关闭自动解析，避免把用户
  输入里的 `@everyone` 变成全工作区通知 [S30]。
- **`parse` 与 `mrkdwn` 的关系（U4）：** `chat.postMessage` 页原文是 "By default, or when `parse`
  is set to `none`, `mrkdwn` formatting is implemented. To ignore `mrkdwn` formatting, set `parse`
  to `full`." [S28]。这段话字面上与"默认启用 mrkdwn"及 `parse: none` 关闭链接的说明相互矛盾，
  不建议依赖；要禁用格式一律用 `mrkdwn: false`。
- **`mrkdwn: false` 的边界（U3）：** 官方没有说明它是否也让 `<@U…>`、`<!channel>` 等控制序列
  失效，未确认。`dsh-im` 的做法是不管格式如何，发送前都把正文里的 `<@ID>` 和
  `<!channel>` / `<!here>` / `<!everyone>` 改写成普通文字，避免误 ping [S8]。

### 5.4 更丰富的渲染方式

- **Block Kit 的 section block：** `blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }]`，
  语法同上 [S30]。`dsh-im` 发 Markdown 时用 `{ type: 'markdown', text }` 的 block [S7]。
- **`markdown_text` 字段：** 接受标准 Markdown 写法的文本，上限 12000 字符，不能与 `text` 或
  `blocks` 同用 [S28][S36]；官方定位是配合 `chat.startStream` 等流式接口 [S30]。
- **降级链：** `dsh-im` 先发 markdown block，被拒（`invalid_blocks`、`invalid_blocks_format`、
  `invalid_markdown`）时改发 `markdown_text`，再被拒则以纯文本重发 [S12][S15]。
- **纯文本 block：** Block Kit 的文本对象可以选 `type: 'plain_text'` [S28][S30]。

## 6. 其它对实现有用的事实

### 6.1 怎样判定一条消息 @ 了应用

- 收到 `app_mention` 事件本身就表示被 @；正文 `text` 里还保留着 `<@UBOTID>` 原文，需要剔除
  [S31]。官方示例没有单独的 `mentions` 数组 [S31]。
- bot 的 user ID 可在启动时用 `auth.test` 取到（响应的 `user_id`）[S6]；`dsh-im` 用它来剔除
  正文里的自我提及 [S13][S14]。
- 正文里出现 `@机器人名` 这样的普通文字不等于提及；只有真正的提及才触发 `app_mention`
  （这是从"只有直接提及 bot 的消息才投递 `app_mention`"推出的结论）[S31]。

### 6.2 线程（thread）

- 发送：`thread_ts` 填父消息的 `ts`；不要填某条回复的 `ts` [S28]。`reply_broadcast` 可把回复
  同时广播到频道 [S28]。
- 接收：线程内的消息带 `event.thread_ts` [S14]。频道根部的 @ 消息没有 `thread_ts`，以它为根
  开新线程回复即可（`dsh-im` 的做法）[S14]。
- 频道可被管理员设为"只能发线程回复""禁止线程回复"或锁定某条线程，对应错误
  `restricted_action_thread_only_channel`、`restricted_action_thread_locked`、
  `restricted_action_non_threadable_channel` [S28]。

### 6.3 消息编辑与撤回

- **编辑：`chat.update`**，scope `chat:write`，Tier 3；必填 `channel` 与 `ts`；只能编辑自己发
  的消息（bot 可以编辑自己发的），否则返回 `cant_update_message` [S36]。`text` 超过 4000
  字符返回 `msg_too_long`，`markdown_text` 上限 12000 字符 [S36]。bot 发的消息编辑后不显示
  "(edited)" 标记 [S36]。工作区的消息编辑设置可能关闭编辑窗口，此时返回
  `edit_window_closed` [S36]。正在流式输出的消息不能编辑（`streaming_state_conflict`）[S36]。
  官方还提到用 bot token 编辑自己发的消息时要传 `as_user: true` [S36]。`dsh-im` 用
  `chat.update` + `markdown_text` 作为流式收尾的兜底 [S7][S15]。
- **撤回：`chat.delete`**，scope `chat:write`，Tier 3；必填 `channel` 与 `ts`；用 bot token 时
  只能删除该 bot 自己发的消息，否则返回 `cant_delete_message` [S37]。`dsh-im` 当前未使用
  `chat.delete`（其 API 封装里没有这个方法）[S6]–[S11]。

### 6.4 文件与图片

- **上传（`dsh-im` 的三步）[S10]：** ① `files.getUploadURLExternal`（传 `filename`、`length`）
  得到 `file_id` 与 `upload_url`；② 用 `POST` 把文件字节直接传到 `upload_url`；③
  `files.completeUploadExternal`（`files: [{ id, title }]`、`channel_id`、可选 `thread_ts`）
  完成并分享到会话。需要 `files:write` [S5][S22]。
- **下载：** 文件地址在 `files.slack.com/files-pri/…`，请求时带 bot token 的 Bearer 头，需要
  `files:read` [S10][S22]。缺少权限时会被重定向到工作区登录页 [S10]。
- **入站：** 文件消息的 `event.files[]` 里，图片按 `mimetype` 为 `image/jpeg`、`image/png`、
  `image/webp`、`image/gif` 识别 [S12][S14]。
- 文件大小上限由工作区策略决定 [S22]；官方文件接口参考页本次未抓取（U11）。

### 6.5 表情回应与流式消息

- `reactions.add` / `reactions.remove`，参数 `channel`、`timestamp`、`name`，需要
  `reactions:write`；`dsh-im` 用 `eyes`、`white_check_mark`、`x` 表示处理中 / 成功 / 失败
  [S5][S9]。
- `chat.startStream`、`chat.appendStream`、`chat.stopStream` 三个流式方法在官方方法列表中
  存在 [S28]，`dsh-im` 已在使用：`chat.startStream` 建立流式消息并返回 `ts`，之后分块
  `appendStream`，最后 `stopStream` [S9]。它们的 scope 与速率档位未确认（U12）。

### 6.6 已知的坑

1. **Socket Mode URL 是临时的**，每隔几小时连接会被刷新；必须处理 `disconnect` 并重新取
   URL [S23]。
2. **每个事件都要 ack**，否则 Slack 会重试 [S23]；重试会带来重复事件，应按 `event_id` 去重
   [S25]。
3. **DM 里收不到 `app_mention`**，私聊必须另外订阅 `message.im` [S31]。
4. **bot 不在频道里**既收不到 `app_mention`，也不能发言；新应用默认不能在所有公开频道发言，
   需要 `chat:write.public` 或逐个邀请 [S28][S31]。
5. **入站文本里的 `&`、`<`、`>` 是 HTML 实体**，不解码会把 `<@U…>` 之外的符号弄错 [S30]。
6. **出站文本里的 `&`、`<`、`>` 是控制字符**，原样发送用户输入可能触发提及或链接，应转义
   或改写 [S30]。
7. **长消息会被 Slack 自行拆分或截断**（4000 / 40000），应用最好先自行分段以便控制顺序
   [S28]。
8. **未上架应用按 Tier 1 限额**，且 `conversations.history` 每次最多 15 条 [S29]。
9. **使用 Socket Mode 的应用不能上架 Slack Marketplace** [S23][S24]。
10. **token 轮换不可关闭**，且轮换后的 token 前缀会变 [S33][S34]。
11. **`apps.connections.open` 的 token 必须放请求头**，当参数传会出错 [S26]。
12. **官方文档自身的不一致**：U1（scope）、U4（`parse`）、U9（`msg_too_long`）。
13. **服务器可能改写消息内容**（链接、附件等），不要假设读回的 `message.text` 与发送时完全
    相同 [S28]。

## 7. 引用清单

仓库来源的格式为 `仓库短名 @ commit:路径:行号`；网页来源的格式为 `URL（访问日期，小节名）`。

### 仓库来源

- [S1] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/client/ui-secret-mask/src/client/credential-formats.ts:88-93`
- [S2] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/experimental/client-ui-im-connector/src/client/copy.ts:26-32,52-58`
- [S3] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/experimental/client-ui-im-connector/tests/copy.client.spec.ts:10,48`
- [S4] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/experimental/client-ui-im-connector/tests/page.client.spec.tsx:335`
- [S5] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/manifest.mjs:1-40`
- [S6] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-api.mjs:5,196-204,236-283,578-612`
- [S7] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-api.mjs:285-320`
- [S8] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-api.mjs:159-176`
- [S9] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-api.mjs:322-388`
- [S10] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-api.mjs:390-519`
- [S11] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-api.mjs:521-575`
- [S12] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:16-21`
- [S13] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:46-64`
- [S14] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:169-251`
- [S15] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:425-481`
- [S16] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:564-722`
- [S17] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:40-44,724-837`
- [S18] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-runtime.mjs:839-865`
- [S19] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/slack-controller.mjs:100-159`
- [S20] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/slack/bot-message-access.mjs:1-7`
- [S21] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:docs/group-history.md:91-107`
- [S22] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:README.md:116,176`

### 网页来源（访问日期均为 2026-12-17）

- [S23] <https://docs.slack.dev/apis/events-api/using-socket-mode/>（访问日期 2026-12-17，小节：Setting up an app for Socket Mode；Implementing Socket Mode without Bolt — 1. Call the `apps.connections.open` endpoint；2. Connect to the WebSocket；Using multiple connections；3. Handle disconnects gracefully；4. Receive events；5. Acknowledge events）
- [S24] <https://docs.slack.dev/apis/events-api/comparing-http-socket-mode/>（访问日期 2026-12-17，小节：What is a web protocol?；WebSocket；Which to use when；Implementation）
- [S25] <https://docs.slack.dev/apis/events-api/>（访问日期 2026-12-17，小节：Preparing your app to use the Events API — Permission model；Choosing event subscriptions；Receiving events — Events dispatched as JSON；Callback field overview；Event type structure；Responding to events）
- [S26] <https://docs.slack.dev/reference/methods/apps.connections.open/>（访问日期 2026-12-17，小节：Facts；Usage info；Response；Errors）
- [S27] <https://docs.slack.dev/reference/scopes/connections.write/>（访问日期 2026-12-17，小节：Facts；Usage info）
- [S28] <https://docs.slack.dev/reference/methods/chat.postMessage/>（访问日期 2026-12-17，小节：Facts；Arguments；Usage info — The `text`, `blocks` and `attachments` fields；Formatting messages；Truncating content；Threads and replies；Channels；Rate limiting；Channel membership；Response；Errors；Warnings）
- [S29] <https://docs.slack.dev/apis/web-api/rate-limits/>（访问日期 2026-12-17，小节：Overview；Burst limiting；Web API rate limiting — Apps outside the Slack Marketplace；Responding to rate limiting conditions；Limits when posting messages；Events API）
- [S30] <https://docs.slack.dev/messaging/formatting-message-text/>（访问日期 2026-12-17，小节：Formatting with markdown — Basic visual styles；Line breaks；Block quotes；Code blocks；Lists；Links；Emoji；Escaping text；Advanced formatting — Mentioning users；Special mentions；Automatic parsing — Disabling automatic parsing）
- [S31] <https://docs.slack.dev/reference/events/app_mention/>（访问日期 2026-12-17，小节：Facts；Usage info；Example event payloads）
- [S32] <https://docs.slack.dev/reference/events/message.im/>（访问日期 2026-12-17，小节：Facts；Usage info）
- [S33] <https://docs.slack.dev/authentication/tokens/>（访问日期 2026-12-17，小节：Bot tokens；App-level tokens — Rotating app-level tokens；Enabling token rotation）
- [S34] <https://docs.slack.dev/authentication/using-token-rotation/>（访问日期 2026-12-17，小节：Overview；Turn on token rotation；Exchange the long-lived access token；Refresh a token；App manifests and token rotation；Uninstalling apps）
- [S35] <https://docs.slack.dev/authentication/installing-with-oauth/>（访问日期 2026-12-17，小节：Obtaining access tokens with OAuth；Appending scopes；More about tokens — Using tokens；Revoking tokens；Errors）
- [S36] <https://docs.slack.dev/reference/methods/chat.update/>（访问日期 2026-12-17，小节：Facts；Arguments；Usage info；Valid message types；Response；Errors；Warnings）
- [S37] <https://docs.slack.dev/reference/methods/chat.delete/>（访问日期 2026-12-17，小节：Facts；Arguments；Usage info；Response；Errors）
- [S38] <https://docs.slack.dev/quickstart/>（访问日期 2026-12-17，小节：Running the app）
- [S39] <https://registry.npmjs.org/@slack/socket-mode/latest>（访问日期 2026-12-17，字段：`version`、`engines`、`dependencies`、`peerDependencies`）
- [S40] <https://registry.npmjs.org/@slack/web-api/latest>（访问日期 2026-12-17，字段：`version`、`engines`）

### 本次未抓取、因此只引用 `dsh-im` 的官方页面

- `message.channels`、`message.groups` 事件页（scope 见 [S21]）。
- `auth.test` 方法页（响应字段见 [S6]）。
- `files.getUploadURLExternal`、`files.completeUploadExternal` 方法页（流程见 [S10]）。
- `chat.startStream`、`chat.appendStream`、`chat.stopStream` 方法页（用法见 [S9]）。
- `conversations.history` 方法页（用法见 [S6]）。

## 8. 机器人账号数量上限（2026-12-18 补查）

- **上限数字**：免费版工作区最多安装 **10 个**应用，原文 "You can add up to 10 third-party or custom apps"，第三方应用与自建应用都计入。计数单位是**工作区**（workspace）；Slack 的"机器人"就是应用的 bot user，manifest 里 `features.bot_user` 是单个对象（Socket Mode 页 "Creating an app with a manifest" 的示例），所以 10 个应用即 10 个 bot。
- **能否提升**：能。同一页的 Tip 写明 "Upgrading to a paid plan will remove message, file, and app limits"；两页都没有给付费版的工作区级应用数上限。
- **未确认**：付费版是否仍有未公布的上限、单个用户最多能"创建"多少个应用，以下页面都没有数字：https://docs.slack.dev/app-management/（Overview，2026-12-18）、https://docs.slack.dev/apis/events-api/using-socket-mode/（小节 Setting up an app for Socket Mode；Using multiple connections，2026-12-18）、https://slack.com/help/articles/360000281563-Manage-apps-in-an-Enterprise-organization（小节 How it works；Install an app at the org level，2026-12-18）、Slack 帮助中心检索 "app limit workspace number of apps"（https://slack.com/help/search，2026-12-18）。
- **来源**：https://slack.com/help/articles/115002422943-Usage-limits-for-free-workspaces（2026-12-18，小节 Usage limits › App installation limit；Tip）；https://slack.com/help/articles/27204752526611-Feature-limitations-on-the-free-version-of-Slack（2026-12-18，小节 Apps and integrations）。两页说法一致，无冲突。
