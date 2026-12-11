# Discord backend 协议与字段

> 本文记录 `backends/discord` 实际使用的 Discord Gateway v10 与 REST v10
> 字段/错误摘要。取舍与模块设计见 [design.md](design.md)；用户配置见
> [README.md](README.md)。
>
> 平台文档：
> [Gateway](https://docs.discord.com/developers/events/gateway)、
> [Gateway Events](https://docs.discord.com/developers/events/gateway-events)、
> [Opcodes/Status Codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes)、
> [Message](https://docs.discord.com/developers/resources/message)、
> [Rate Limits](https://docs.discord.com/developers/topics/rate-limits)、
> [Permissions](https://docs.discord.com/developers/topics/permissions)。

## 1. 双平面

| 平面 | 端点 | 用途 |
|---|---|---|
| Gateway | `wss://gateway.discord.gg/?v=10&encoding=json` | 收 `MESSAGE_CREATE`、READY/RESUMED、心跳/重连 |
| REST | `https://discord.com/api/v10/` | `POST /channels/{channel_id}/messages` 发文本 |

- 单 shard、单 WebSocket、单 bot；不做分片、不做 zlib 压缩。
- 启动不调 `GET /gateway/bot`，也不调 `/users/@me`；bot id 来自
  `READY.d.user.id`。
- `gatewayUrl`/`apiBaseUrl` 可配置但属于可信边界：Bot Token 会发往该主机。
- 唯一由 backend 实现的命令是 `/set-window-here`（窗口固定，见 §3.4/§4.3）；
  其余命令语义归 core。

## 2. Gateway v10

### 2.1 帧格式

```json
{ "op": 0, "t": "MESSAGE_CREATE", "s": 42, "d": { } }
```

- `op`：opcode；`t`：dispatch 事件名；`s`：序列号；`d`：数据。
- 解析失败的 JSON/非对象帧记录 warn 后忽略；不关闭连接。
- 未知/非整数 `op` 忽略。

### 2.2 opcode

| op | 名称 | 本 backend 的处理 |
|---|---|---|
| 0 | Dispatch | 保存整数 `s`；处理 `READY`/`RESUMED`/`MESSAGE_CREATE` |
| 1 | Heartbeat | 立即发 `{op:1,d:seq}`，并置 `heartbeatAcked=false` |
| 2 | Identify | HELLO 后无可用 session 时发送 |
| 6 | Resume | HELLO 后 `session_id` 存在且 `seq !== null` 时发送 |
| 7 | Reconnect | close(4000)，保留 session，重连 |
| 9 | Invalid Session | `d===true` 保留 session；否则清 session/seq/resume URL；重连 |
| 10 | Hello | 校验 `heartbeat_interval >= 1000`，启动心跳，然后 IDENTIFY/RESUME |
| 11 | Heartbeat ACK | `heartbeatAcked=true` |
| 其他 | — | 忽略 |

### 2.3 IDENTIFY

```json
{
  "op": 2,
  "d": {
    "token": "<bot token>",
    "intents": 37377,
    "properties": {
      "os": "linux",
      "browser": "dsh-imi",
      "device": "dsh-imi"
    }
  }
}
```

- intents：`GUILDS(1) | GUILD_MESSAGES(512) | DIRECT_MESSAGES(4096) |
  MESSAGE_CONTENT(32768) = 37377`。
- `MESSAGE_CONTENT` 是特权 intent，必须在 Developer Portal 开启，否则 4014。

### 2.4 心跳

- 首跳延迟 `floor(interval * random())`，之后每 `interval` 一次。
- 任何心跳发送（定时或响应服务器 `op 1`）都置 `heartbeatAcked=false`；
  收到 op 11 才置回 true。
- 下个 tick 仍未 ACK：close(4000) 并重连（zombie connection）。
- 定时器在 close/stop/重新 HELLO 时清理。

### 2.5 READY / RESUME

- `READY`：保存 `d.session_id`、`d.resume_gateway_url`；从
  `d.user.id`/`d.user.username` 设置 bot 身份并交给 runtime。
- `RESUMED`：重置重连退避，不重新设置 bot id。
- 重连时若 `session_id` 与 `seq !== null`，优先连接
  `resume_gateway_url`（缺失回退配置 URL），发送：

```json
{
  "op": 6,
  "d": { "token": "<bot token>", "session_id": "...", "seq": 42 }
}
```

- RESUME 会补发断线期间的 dispatch；重复 `MESSAGE_CREATE` 由 runtime 的
  message id LRU（1000）消除。
- 首版不持久化 session/seq；进程重启即新 session。

### 2.6 重连与 close code

退避阶梯：`1000, 3000, 5000, 10000, 30000` ms，上限 30s；
READY/RESUMED 后重置。只调度一个重连 timer。

| code | 行为 |
|---|---|
| 1000 | stop 主动关闭则忽略；否则按普通断线重连 |
| 4000 | 重连 |
| 4002 | 重连（decode error） |
| 4004 | 致命：认证失败；停止重连，记录 token rejected（不打印 token） |
| 4007 / 4009 | 清 session/seq/resume URL，重连后 IDENTIFY |
| 4010/4011/4012 | 致命：shard/v10 错误 |
| 4013 | 致命：invalid intent(s) |
| 4014 | 致命：disallowed intent(s)，检查 MESSAGE_CONTENT |
| 其他 | 重连 |

致命 close 不自动退出进程；`send` 仍可尝试 REST。修正 token/intent 后需重启。

## 3. 入站 `MESSAGE_CREATE`

### 3.1 使用字段

| 字段 | 用途 |
|---|---|
| `id` | 去重、出站引用锚点 `messageId` |
| `channel_id` | 固定窗口 key、出站 `channelId`、引用锚点 `channelId` |
| `guild_id?` | 缺失 = DM；存在 = guild/Thread |
| `channel_type?` | 可选；无 guild_id 时 1=DM、3=Group DM；缺失按 DM |
| `author.id` | allowedUsers、self 过滤 |
| `author.bot` | bot 过滤 |
| `webhook_id?` | webhook 消息过滤 |
| `content` | 唯一正文来源 |
| `type` | 只接受 0（DEFAULT）/19（REPLY）；21 等忽略 |
| `mentions` | guild 是否真正 @bot 的唯一依据 |
| `referenced_message?` | 引用快照；`null`=删除/不可用；缺失=未下发 |
| `attachments`/`embeds`/`sticker_items`/`poll` | 不读取；用于理解“纯附件”但本 backend 只看 content |

### 3.2 过滤顺序

1. `id`/`channel_id`/`author.id` 非空字符串；
2. `message.type` 为 0 或 19；
3. 已收到 `READY`（botId 已设置；防御检查）；
4. `author.bot !== true` 且 `author.id !== botId`；
5. `webhook_id` 为空；
6. 有 `guild_id` → guild；否则 DM（`channel_type` 缺失或 1 = DM；3/其他非 1 丢弃）；
7. guild 必须 `mentions.some(m => String(m.id) === botId)`；
8. `allowedUsers` 非空时 `author.id` 必须命中；
9. `content` 为字符串；guild 剔除所有 `<@botId>`/`<@!botId>`、DM 原样，
   trim 后非空 = **body**；
10. **命令截获**：body 恰为 `/set-window-here` → 固定/重固定窗口到当前
    `channel_id`、发送固定回执、不调用 `input`（任何聊天都放行）；
11. **窗口过滤**：未固定 → 固定到当前 `channel_id`（bootstrap，无回执）；
    已固定且 `channel_id` 不同 → 静默忽略（不调用 `input`、不回复、不提示）；
12. 更新出站引用锚点为本条消息，拼引用（如果 `referenced_message` 可用），
    调用注入的 `input`。

### 3.3 正文与引用

- guild 删除所有 `<@botId>` 和 `<@!botId>`；DM 不删。
- `<@&roleId>`/`<#channelId>` 不受影响。
- 引用只用 `referenced_message.content`：
  - 缺失/null/空/纯空白/跨频道 → 省略；
  - `\r\n?` → `\n`；每行前缀 `> `（空行 `> `）；去末尾空行；
  - 原文最多 1000 UTF-16 单元，代理对不拆，末尾加 `…`；
  - 不递归、不 REST 补拉；引用里的 `@bot` 不剔除。
- 引用块后直接正文，不加额外空行。
- 命令匹配发生在引用拼装**之前**（用 body）：引用块不阻碍
  `/set-window-here` 识别；用户手打 `> ` 行属于正文，不会被剥离。

### 3.4 输出点 = 固定窗口

- `windowPin` = 固定窗口的 `channel_id` 字符串（DM channel / guild channel /
  已有 Thread 的 channel）；不持久化。
- 唯一写入点：bootstrap（首条有效输入）或 `/set-window-here` 命令；命令可在
  任何聊天把窗口固定/重固定到该聊天。
- 普通输入不移动输出点；其它聊天的普通消息静默忽略（不调用 `input`、不回复）。
- 发送本身不移动输出点；没有固定窗口时（未固定瞬态）`send` 返回 false。
- `anchor = { channelId, messageId }`：出站引用锚点**只跟随进入 `input()` 的
  消息**更新；命令消息不更新 anchor，仅可作固定回执自身的引用对象（D5）。
- 已有 Thread 的 `channel_id` 就是 Thread id；backend 不创建 Thread。

## 4. 出站 REST v10

### 4.1 请求

```http
POST {apiBaseUrl}channels/{channel_id}/messages
Authorization: Bot <token>
Content-Type: application/json
Accept: application/json
User-Agent: dsh-imi-discord/0.1
```

Body：

```json
{
  "content": "hello",
  "allowed_mentions": { "parse": [], "replied_user": false }
}
```

带引用（`outboundQuote: last-input`，仅每条逻辑消息第一条物理气泡）：

```json
{
  "content": "hello",
  "allowed_mentions": { "parse": [], "replied_user": false },
  "message_reference": {
    "message_id": "<last input() message id in the pinned window>",
    "channel_id": "<output channel id>",
    "fail_if_not_exists": false
  }
}
```

- `last-input` 的锚点**只跟随进入 `input()` 的消息**更新；`/set-window-here`
  命令消息不更新锚点，只能作为固定回执自身的引用对象。重固定到新频道后，
  旧频道的锚点不会再出现在新窗口的出站消息上（D5）。
- `channel_id` 保持字符串 snowflake，不转 Number。
- `redirect: 'error'`；不设置 `tts`/`embeds`/`components`/`files`/
  `flags`/`poll`/`nonce`。
- 每个分片都带 `allowed_mentions`，避免模型输出触发 mention 通知。
- `content` 平台上限 2000 字符；本 backend 按 1900 UTF-16 单元无损分段，
  `join('') === 原文`。

### 4.2 错误分类

| 情况 | 行为 |
|---|---|
| 429 | 每个分片最多重试一次；`retry_after`（秒×1000）→ `Retry-After` → 1s；原始等待超过剩余 deadline 则失败；实际等待截到 10s；重试前 abort 可中断 |
| 401 | 记录 send unauthorized，返回 false；不关闭 Gateway |
| 403 | 记录 HTTP 403 + Discord code（如 50001/50013），false |
| 404 | 记录 Unknown Channel，false |
| 400 | 记录 HTTP 400 + Discord code（如 50035），false（通常为分段/body bug） |
| 5xx/网络/超时 | 不重发（避免重复消息），记录后 false |
| 部分送达 | 前几段成功、后续失败 → 整条逻辑消息 false；不撤回/不重发 |

- 单请求 timeout = `min(connectTimeoutMs, deadline - now())`；`deadline` 从
  send 调用起算。
- API 错误对象含 `code/status/providerCode/retryAfterMs`，不含 token、
  Authorization、请求/响应 body。

### 4.3 固定回执（backend 自发输出）

`/set-window-here` 成功后向命令所在频道发送固定文本 `[窗口] 已固定在此处。`：

- 单条短消息：无 footer、不进 core、不产生 `Sent` 事件、不算一次 flush；
- 与 `imi_backend_send` 共享 backend 内部串行链（同一 promise 链），不与在途
  send 并发调用 REST；重固定时在途 send 完成后回执才投递，回执恰为新窗口
  第一条消息；
- 回执自持 deadline（`sendTimeoutMs`）+ AbortController，单次
  `POST /channels/{channel_id}/messages`，`timeoutMs = min(connectTimeoutMs,
  remaining)`；`stopped` 信号或本地 deadline 可提前放弃（任何非 ok 都 abort）；
- 超时/失败只记日志，不重试、不递归、不回滚固定；
- `outboundQuote: last-input` 时回执可引用命令消息本身（同频道），该引用不改变
  后续 core 输出的锚点。

## 5. 平台限制与权限

- 单条 `content` 上限 2000 字符；本 backend 1900 分段。
- 推荐邀请权限 `68608` = `VIEW_CHANNEL(1024) + SEND_MESSAGES(2048) +
  READ_MESSAGE_HISTORY(65536)`。
- 已有 Thread 收发另需 `SEND_MESSAGES_IN_THREADS(1<<38 = 274877906944)`。
- 不创建 Thread、不编辑消息、不发附件/Components/Reactions/typing/presence。
- `MESSAGE_CONTENT` 开启后 bot 能看到可见频道的所有消息正文（隐私代价）；
  README 建议专用频道。
- `channel_type` 在 `MESSAGE_CREATE` 中是否总是存在由平台决定；缺失时本
  backend 按 DM 处理，无法区分 Group DM。
- Node 需要全局 `fetch`/`WebSocket`；建议 Node >=22.4。
- 固定窗口只在进程内，不落盘；重启回未固定态。`/set-window-here` 受
  `allowedUsers` 约束（过滤先于截获）；名单为空时任何能在频道里 @bot 的成员
  都可抢窗。
