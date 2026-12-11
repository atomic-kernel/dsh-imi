# Slack 协议与字段摘要

> 本文记录 `backends/slack` 使用的 Slack 协议事实、字段和错误摘要。用户配置与
> 行为见 [README.md](README.md)；方案取舍见 [design.md](design.md)。
> 官方文档：
> - Socket Mode：<https://docs.slack.dev/apis/events-api/using-socket-mode/>
> - Events API：<https://docs.slack.dev/apis/events-api/>
> - `chat.postMessage`：<https://docs.slack.dev/reference/methods/chat.postMessage/>
> - `apps.connections.open`：<https://docs.slack.dev/reference/methods/apps.connections.open/>
> - `auth.test`：<https://docs.slack.dev/reference/methods/auth.test/>
> - `message.im`：<https://docs.slack.dev/reference/events/message.im/>
> - `app_mention`：<https://docs.slack.dev/reference/events/app_mention/>

## 1. 连接模型

```text
start（本地校验后立即返回）
  → 后台连接循环
      → auth.test（bot token；成功后缓存 team_id/user_id/bot_id）
      → apps.connections.open（app token）
      → WebSocket(wss URL)
      → hello（ready=true）
      → events_api envelopes（ack → 去重 → normalize → 命令截获/窗口过滤 → core）
      → close / disconnect → 退避后重连（1/3/5/10/30s）
```

- 单 bot、单 workspace、一条 Socket Mode 连接；不实现多连接、多 workspace、
  OAuth 安装、token rotation。
- `start` 只做本地 logger/config/凭据形状校验并启动连接循环；网络、超时、
  5xx、429 由循环后台重试；鉴权失败记录 error 后停止重试，不抛给插件加载。
- 断线期间不重放、不补拉；已 ack 事件丢失，未 ack 事件由 Slack 重试，
  `event_id` 内存 LRU 负责去重。

## 2. Socket Mode

### 2.1 `apps.connections.open`

```http
POST https://slack.com/api/apps.connections.open
Authorization: Bearer xapp-...
Content-Type: application/x-www-form-urlencoded;charset=utf-8
```

```json
{ "ok": true, "url": "wss://wss-primary.slack.com/link/?ticket=..." }
```

- 必须使用 **App Token**（`xapp-…`，app-level scope `connections:write`）。
- URL 是临时票据：不打印、不落盘，每次重连重新申请。
- backend 只接受 `wss:` URL；非 `wss:` 或缺少 URL 是永久错误
  （`INVALID_SOCKET_URL`），记录 error 后停止连接循环（N10）。

### 2.2 `hello`

```json
{
  "type": "hello",
  "connection_info": { "app_id": "A123" },
  "num_connections": 1,
  "debug_info": { "approximate_connection_time": 3600 }
}
```

- 收到 `hello` 才算 ready；WebSocket open 本身不算。
- `connection_info.app_id` 只记录，不用于事件过滤。
- 首次 hello 后日志 `started as <team>/<user>`；后续日志 `reconnected`。

### 2.3 envelope 与 ack

```json
{
  "envelope_id": "dbdd0ef3-...",
  "type": "events_api",
  "accepts_response_payload": false,
  "payload": {
    "type": "event_callback",
    "event_id": "Ev123",
    "event": { "...": "..." }
  }
}
```

```json
{ "envelope_id": "dbdd0ef3-..." }
```

- 每个带 `envelope_id` 的 packet 都先 ack；ack 是业务处理前唯一的同步动作，
  在 Slack 3 秒窗口内完成。
- 只处理 `type=events_api` 且 `payload.type=event_callback` 的业务事件；
  `interactive`、`slash_commands` 等也会 ack，但不实现业务。
- ack 发送失败只记 warn，继续处理已收到的事件。

### 2.4 `disconnect` 与 close

```json
{ "type": "disconnect", "reason": "warning" }
```

- `reason` 可能是 `warning`、`refresh_requested`、`link_disabled` 等。
- 非 `link_disabled`：记 info，`close(4000, reason)`，由连接循环退避重连。
- `link_disabled`（Socket Mode 被关闭/权限撤销）：记 error，停止重试，不再连。
- 连接 close（包括没有 `disconnect` packet 的情况）也会触发连接循环；若 close
  reason 含 `link_disabled`，同样停止。其它 close 日志 warn 后按退避重连。
- `stop` 主动 close 使用 code 1000，不重连。

### 2.5 重连退避

```text
RECONNECT_DELAYS_MS = [1000, 3000, 5000, 10000, 30000]
```

- 每次失败/断线后等待当前档位，封顶 30s；hello 成功后归零，下次断线从 1s 开始。
- 首次连接立即尝试；启动阶段网络失败不阻塞 `start`。
- 身份建立后重试不重复 `auth.test`；每次重连重新 `apps.connections.open`。

## 3. Web API

所有请求使用 `POST` + `Authorization: Bearer <token>`；`apiBaseUrl` 默认
`https://slack.com/api/`，只允许 HTTPS。`fetch` 使用 `redirect:'error'`。
错误消息不包含 token、请求体或完整 URL。

### 3.1 `auth.test`（Bot Token）

```http
POST https://slack.com/api/auth.test
Authorization: Bearer xoxb-...
Content-Type: application/json;charset=utf-8

{}
```

响应（成功）至少：

```json
{
  "ok": true,
  "team_id": "T123",
  "user_id": "UBOT",
  "bot_id": "B123",
  "user": "dsh_slack_bot",
  "team": "Example"
}
```

- backend 要求 `team_id` / `user_id` / `bot_id` 非空；缺失是永久身份/协议错误
  （N10），记录 error 后停止连接循环，不无限重试。
- 若响应头 `x-oauth-scopes` 可读，backend 预检 `app_mentions:read`、
  `chat:write`、`im:history`；缺失只记 warn，不阻断启动（N3）。bot scopes 缺失
  可能表现为收不到事件/发送失败；app-level `connections:write` 缺失则会在
  `apps.connections.open` 鉴权失败并停止重试。

### 3.2 `apps.connections.open`（App Token）

见 §2.1；返回 `wss:` URL。

### 3.3 `chat.postMessage`（Bot Token）

```http
POST https://slack.com/api/chat.postMessage
Authorization: Bearer xoxb-...
Content-Type: application/json;charset=utf-8
```

```json
{
  "channel": "D123",
  "text": "hello",
  "thread_ts": "1515449522.000016",
  "mrkdwn": false,
  "unfurl_links": false,
  "unfurl_media": false,
  "link_names": false
}
```

- `thread_ts` 仅在固定窗口有线程根时发送；DM 根部不发送。
- `mrkdwn:false`：纯文本，不渲染 Slack Markdown；`unfurl_*`/`link_names`
  关闭链接展开和自动 mention。
- 不发送 `blocks`、`attachments`、`reply_broadcast`、`as_user`、streaming 字段。
- 成功响应形如 `{ "ok": true, "channel": "D123", "ts": "..." }`。

### 3.4 429 与错误

- HTTP 429：优先读取 `retry-after` 头（秒；缺失/非法回退 1s），即使 body 为空
  或不是 JSON，也归类为 `RATE_LIMITED`（N2）。
- HTTP 200 + `{ "ok": false, "error": "ratelimited" }` 或 `"rate_limited"`：
  同样 `RATE_LIMITED`；`retry-after` 为空/非法时回退 1s。
- 其它错误：`{ "ok": false, "error": "not_in_channel" }` → `API_ERROR` +
  `providerCode`；常见错误码：
  `invalid_auth`、`not_authed`、`token_revoked`、`account_inactive`、
  `missing_scope`、`not_allowed_token_type`、`not_in_channel`、
  `channel_not_found`、`is_archived`、`msg_too_long`、`no_text`、
  `message_limit_exceeded`。
- backend 对 `chat.postMessage` 的 429 在 deadline 内最多重试一次；其它错误
  （网络、超时、`ok:false`）不再重试，返回 false。
- 启动连接循环对鉴权类错误（providerCode 属于 `invalid_auth`、`not_authed`、
  `token_revoked`、`account_inactive`、`invalid_token`、`token_expired`、
  `missing_scope`、`not_allowed_token_type`，或 HTTP 401/403）停止重试；
  这里的 `missing_scope` 指 `apps.connections.open`/`connections:write` 的
  app-level 失败；bot scopes 缺失只在 auth.test 后 warn。网络/超时/5xx/429/
  非 JSON 继续退避。

## 4. 入站事件

### 4.1 `event_callback`

```json
{
  "type": "event_callback",
  "event_id": "Ev123",
  "event_time": 1515449522,
  "event": {
    "type": "message",
    "channel": "D123",
    "channel_type": "im",
    "user": "U123",
    "text": "hello",
    "ts": "1515449522.000016",
    "thread_ts": "1515449500.000001"
  }
}
```

只使用：`event_id`、`event.type`、`event.channel`、`event.channel_type`、
`event.user`、`event.ts`、`event.thread_ts`、`event.text`、`event.subtype`、
`event.bot_id`、`event.app_id`。不读取 `api_app_id` / `team_id` 做额外防御。

### 4.2 有效输入

| 场景 | 事件条件 |
|---|---|
| 私聊 bot | `type=message` 且 `channel_type=im` |
| 频道/私有频道真正 @bot | `type=app_mention`（事件类型即 mention 事实） |

- 不订阅 `message.channels/groups/mpim`；普通频道消息永远不进入 core。
- `app_mention` 不再从正文二次判断“是否真的 @bot”。

### 4.3 过滤顺序

1. `type=event_callback`；`event_id`、`event.channel`、`event.user`、
   `event.ts` 非空。
2. 事件类型（上表）。
3. `subtype` 只允许 `file_share` / `thread_broadcast`；`message_changed`、
   `message_deleted`、`channel_join`、`bot_message`、`me_message` 等丢弃。
   `bot_id` / `app_id` 非空丢弃。
4. `event.user === botUserId`（大小写不敏感）丢弃。
5. `allowedUsers` 非空且 `event.user` 不在白名单丢弃。
6. 正文清洗后为空丢弃。
7. **命令截获**：归一化正文恰为 `/set-window-here` → 固定/重固定窗口到当前
   `{channel, thread_ts}` 输出点、发送固定回执、不调用 `input`（任何窗口都
   放行；`allowedUsers` 已在第 5 步过滤）。
8. **窗口过滤**：未固定 → 固定到当前输出点（bootstrap，无回执）；已固定且
   输出点不同 → 静默忽略（不调用 `input`、不回复、不提示）。
9. 调用注入的 `input(text)`。

### 4.4 正文清洗

1. HTML 实体按 `&lt;` → `<`、`&gt;` → `>`、`&amp;` → `&` 的顺序解码
   （`&amp;` 最后，避免 `&amp;lt;` 双重解码）。
2. **DM**：不剔除 mention，保留 `<@BOTID>` / `<@BOTID|name>` 原文；
   **群聊 `app_mention`**：用 `/<@BOTID(?:\|[^>]*)?>/gi` 剔除所有 bot mention。
3. `trim()`；为空丢弃。
4. 其他用户 `<@U…>` 保留；多行原样；一条气泡只调用一次 core。
5. 命令匹配作用在第 3 步得到的正文上（调用 core 之前）。Slack 事件不携带被
   引用消息快照、本 backend 也不做引用块拼装，因此没有“拼装后剥 `> ` 行”的
   处理面：用户手打 `> ` 行属于正文，不会被剥离，也不会被当成命令；thread
   上下文不阻碍识别。

### 4.5 输出点 = 固定窗口

- 固定窗口（输出点）身份 = `{ channelId, threadTs }`：

| 来源 | channelId | threadTs | 出站效果 |
|---|---|---|---|
| DM 根部 | `event.channel` | `null` | 普通 DM，不带 `thread_ts` |
| DM 线程内 | `event.channel` | `event.thread_ts` | DM 线程内回复 |
| 频道根 @ | `event.channel` | `event.ts` | 在该用户消息下开 thread |
| 频道 thread 内 @ | `event.channel` | `event.thread_ts` | 沿用 thread |

- `windowPin = { channelId, threadTs }`（或 `null`）；不持久化。
- **唯一写入点**：bootstrap（首条有效输入）或 `/set-window-here` 命令；命令可
  在任何窗口把窗口固定/重固定到该输出点。普通输入不移动输出点；其它窗口的
  普通消息静默忽略（不调用 `input`、不回复、不提示）。
- 窗口比较是聊天级（不是用户级）：同频道不同 thread 是不同窗口；频道根 @bot
  的 `threadTs` 是入口消息的 `ts`，因此同频道两条根 @bot 各自是独立窗口。
- 窗口决策发生在调用 `input(text)` 之前，保证 core 在输入处理中同步触发的
  `send` 能看到新窗口。发送本身不移动输出点；没有固定窗口时（未固定瞬态）
  `send` 返回 `false`。
- 不做引用块、没有 `outboundQuote`/出站引用锚点（Slack 事件无被引用正文）；
  命令消息不会成为任何后续 core 输出的引用对象。

#### 命令与固定回执

- 识别：剔除 bot mention（仅频道 `app_mention`）、HTML 实体解码、trim 后的
  正文精确等于 `/set-window-here`（小写、无参数、无多余文字、单行）。带参数/
  多行/大小写不同按普通输入处理；DM 不剔 mention，所以 DM 里 `<@BOTID>
  /set-window-here` 不是命令。
- 回执：固定文本 `[窗口] 已固定在此处。`，发到命令所在窗口
  （`chat.postMessage`，带该窗口的 `thread_ts`）；同窗口 no-op 重固定也回执。
  无 footer、不进 core、不产生核心事件、不分段、不 sanitize、不 429 重试；
  失败/超时只记 warn，不回滚固定。
- 回执与 `send` 走同一个出站串行点（见 §5.3），因此重固定时在途 send 完成后
  回执才投递，回执恰为新窗口第一条消息。

### 4.6 去重

- 键：`event_id`；内存 LRU 容量 1000。
- 在 ack 之后、normalize 之前；重复事件丢弃。
- 进程重启后清空；不落盘。

## 5. 出站文本

### 5.1 纯文本与转义

- `mrkdwn:false`；不转换 Markdown；代码块/加粗不会渲染。
- 分段前对完整逻辑消息执行 `sanitizeOutboundText`：
  - `<@U123>` / `<@U123|name>` → `@U123`；
  - `<!channel>` / `<!here>` / `<!everyone>`（可带 `|…`）→ `@…`。
- 不转义普通 `<`、`>`、`&`；不做 HTML/Markdown 转换。

### 5.2 分段

- 4000 UTF-16 单元（Slack 官方建议值；硬上限 40000）。
- `join('') === 清洗后的原文`；每段 ≤ 4000。
- 不拆代理对、不拆 CRLF；优先换行；最后一行（footer）放得下时整体保留；
  单行超长硬切且保证前进。
- 所有 chunk 使用同一 `threadTs`；同一逻辑消息连续发送，不与其他 `send` 交错。

### 5.3 发送语义

- core 保证串行调用 `send`；调用顺序 == 物理气泡顺序。
- 一条逻辑消息一个 deadline（`sendTimeoutMs`），含所有分段、429 等待。
- 429 在 deadline 内最多重试一次；等待超 deadline 直接 false。
- 失败/超时返回 false（可能部分已发），不抛 core；不重放。
- **内部出站串行点**：core 驱动的 `send` 与 backend 自发固定回执共享同一个
  promise 链，互斥调用 `chat.postMessage`；`send` 的串行调用合同不变（core
  仍是唯一调用方）。send item 的 deadline timer 自 `send()` 调用点起算，排队
  等待计入；deadline 在排队期先 fire 时，派发按 item 已 settled 跳过（settle
  幂等）。回执自身在 op 开始时起算独立 deadline（默认等于 `sendTimeoutMs`，
  可用 runtime 选项覆盖），带 AbortController 与 stop signal race；超时/失败
  只记 warn。
- **stop**：signal stop → settle 在途 `send` 为 false → 排队 `send` op 在派发
  前观察 `stopped` 并以 false settle、排队回执跳过 → await 串行链排空后返回。
  每个环节有限时间（deadline 或 stop race），返回后不再调用 core。

## 6. 安全与日志

- token 只从环境变量读取；不写 YAML/日志/错误/磁盘；错误只出现 env 名。
- WSS URL/ticket 视为秘密；不打印、不持久化。
- 日志前缀 `[dsh-imi:backend:slack]`；不打印消息正文。
- `/set-window-here` 同样受 `allowedUsers` 约束：过滤先于命令截获，非白名单
  用户不能抢窗口。
- 配置/凭据形状错误让 `start` 抛错；网络/连接失败后台重试；鉴权失败记录
  error 后停止重试。**插件加载成功不代表 bot 已上线**，见 README。
