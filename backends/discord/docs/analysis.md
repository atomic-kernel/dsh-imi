# Discord backend 调研（analysis）

> 本文是 `backends/discord` 的调研与取舍依据，供第 2 个子 agent 写 `design.md`。
> 只覆盖 **纯文本 IM 网关**：Gateway v10 入站、REST v10 出站、过滤、引用、
> 输出点、分段、发送队列和生命周期；不设计 DSH 会话/命令/审批语义。
>
> 参考实现：`xmanrui/dsh-im`（只读），本次阅读的 HEAD 为
> `9642128`（2026-12-08）。文中行号均指该 checkout。
> 平台文档以 Discord 官方 Developer Docs 为准（链接见 §14）。
> 本文只记录协议事实和 dsh-imi 的取舍，不复制参考实现的大段代码。

## 0. 结论摘要

- **接入模式**：单进程内直连 **Gateway v10（WSS）** 收事件，直连 **REST v10（HTTPS）**
  发消息；不引入 `discord.js` 等 SDK，不安装任何新依赖。
- **入站**：DM（`guild_id` 缺失）全部接收；服务器频道只接收 `mentions` 数组里
  确实包含 bot 的 `MESSAGE_CREATE`。回复 bot 但未 `@` 的消息不算输入（与 Telegram
  的“回复 bot 也算”不同，见 §4.8）。
- **出站**：`POST /channels/{channel_id}/messages`，单条正文上限 2000 字符，
  按 1900 UTF-16 单元无损分段；首版不建 Thread，回复当前 `channel_id`。
- **Intents**：`GUILDS(1) | GUILD_MESSAGES(512) | DIRECT_MESSAGES(4096) |
  MESSAGE_CONTENT(32768) = 37377`。其中 `GUILDS` 对本 backend 的
  `MESSAGE_CREATE` 不是严格必需，见 §3.6。
- **凭据**：Bot Token，只从环境变量读取；默认
  `DSH_IMI_DISCORD_BOT_TOKEN`，可用 `botTokenEnv` 改名。
- **首版不做**：Thread 创建、编辑/流式消息、Components/按钮、附件/图片/语音、
  Reactions、typing、presence、slash command、状态持久化、owner/access policy。
- **主要风险**：`MESSAGE_CONTENT` 是特权 intent，需要 Developer Portal 开启；
  开启后 bot 能看到其可见频道的**所有**消息正文（隐私）；429/网关断线/
  identify 频率需要朴素但有上限的重连策略。

## 1. 接入模式与运行时可用性

### 1.1 双平面：Gateway 收，REST 发

| 平面 | 端点 | 用途 | 认证 |
|---|---|---|---|
| Gateway | `wss://gateway.discord.gg/?v=10&encoding=json`（或 `GET /gateway/bot` 返回的 `url`） | HELLO/IDENTIFY/HEARTBEAT/READY/RESUME、`MESSAGE_CREATE` 等 dispatch 事件 | IDENTIFY/RESUME payload 里的 `token` |
| REST | `https://discord.com/api/v10/` | `POST /channels/{channel_id}/messages`；可选 `GET /gateway/bot`、`GET /users/@me` | 请求头 `Authorization: Bot <token>` |

- 首版只需要一个 Gateway WebSocket 连接（单 shard）、一个 REST 端点。
- 不用 webhook 模式：不需要公网 IP、HTTPS 证书或回调服务，适合本机运行的
  dsh 进程。参考实现的 `socketUrl()` 也会强制 `v=10&encoding=json`
  （`discord-runtime.mjs:34-40`）。
- REST v10 的 base URL 参考实现固定为 `https://discord.com/api/v10/`
  （`discord-api.mjs:4`）。

### 1.2 为什么不需要 SDK

`discord.js` 这类 SDK 提供的是：Gateway 分片/重连、REST 限流桶、频道/成员缓存、
消息结构、Thread/Components/Voice 等完整抽象。本 backend 首版只需要：

1. 一条 WebSocket 的 7 个 opcode（HELLO/IDENTIFY/HEARTBEAT/RESUME/
   INVALID_SESSION/RECONNECT/ACK）；
2. 一个 `MESSAGE_CREATE` 分支；
3. 一个 `POST /channels/{id}/messages`。

因此直接实现协议更简单，也符合本仓库的约束：

- 当前仓库没有 `node_modules`，不允许 `npm install`（共同说明硬约束 10）；
- 不引入依赖就不需要设计 SDK 懒加载/factory 注入，也不会把 SDK 的
  缓存、分片、事件分发、版本升级带进 backend；
- 测试可以注入 fake `WebSocket` 和 fake `fetch`，完全离线；
- 参考实现已经证明这条路径可行：`discord-runtime.mjs` 的
  `#openSocket()`/`#startHeartbeat()` 与 `discord-api.mjs` 的
  `DiscordApi` 只依赖 Node 全局 `WebSocket`/`fetch`，默认构造为
  `new WebSocket(url)`（`discord-runtime.mjs:606`）和 `fetch`（`discord-api.mjs:111`）。

代价是要自己维护 Gateway 协议和少量错误分支；这些分支在 §3/§7 列清楚，
首版只做最小实现。

### 1.3 Node 22+ 的 WebSocket / fetch

本仓库 `package.json` 的 `engines.node` 是 `>=22`；本次调研机器实际为
Node `v24.22.2`，已验证：

```text
fetch: function
WebSocket: function
AbortSignal.timeout: function
AbortSignal.any: function
```

- `fetch` 是 Node 内置（18+），不需要 `node-fetch`。
- `WebSocket` 是 Node 内置（21.0 引入；22.0 起默认启用、不再需要
  `--experimental-websocket`；22.4 起标记稳定）。因此 `engines >=22`
  在 22.0–22.3 上也能用，但建议文档写 **Node >=22.4**，或保留
  `createWebSocket` 注入点以兼容测试/替代实现。
- `AbortSignal.timeout()` 与 `AbortSignal.any()` 可用于“调用方取消 + 单请求超时”
  组合，Node 22 均可用。
- 内置 WebSocket 是 browser-compatible API：用 `addEventListener('message'/
  'close'/'error')`，不能设置自定义握手 header；Discord 的认证在 IDENTIFY
  payload 里，不在 WebSocket header 里，所以这不是问题。

### 1.4 可注入性（测试要求）

共同说明要求 Discord 也用 Node 内置能力但可注入。建议：

- `createApi({ token, baseUrl, fetchImpl = fetch })`；
- `createGateway({ token, intents, createWebSocket = (url) => new WebSocket(url), ... })`；
- `createRuntime({ ..., sendInput, api, gateway, now, sleep })`；
- `index.mjs` 负责真实默认实现，测试只注入 fake，不访问网络、不绑定全局
  core port。

## 2. 凭据、Developer Portal 与权限

### 2.1 Bot Token

1. 打开 <https://discord.com/developers/applications>，新建 Application；
2. 左侧 **Bot** → Add Bot（或使用已有 bot）→ **Reset Token**，复制 **Bot Token**；
3. Token 形如三段用 `.` 分隔的字符串（第一段是 bot user id 的编码，但
   **不要依赖**这个编码解析 bot id；bot id 应从 READY 的 `d.user.id` 获取）。

Token 等价于 bot 的密码：

- 只从环境变量读取，默认 `DSH_IMI_DISCORD_BOT_TOKEN`，可用配置
  `botTokenEnv` 改名；
- 不写 YAML、偏好、窗口状态、磁盘；
- 不打印 token、完整 Authorization header 或包含 token 的 URL；
- 错误信息只提环境变量名，不回显值。

Token 校验建议：非空、trim 后长度有上限（如 512）、不含空白/控制字符
（尤其 CR/LF，避免 header 注入）。**不要**照搬参考实现的严格三段正则
（`discord-api.mjs:98-101`）：Discord 可能调整 token 形态，过严正则会
把有效 token 判死；保留“非空 + 无空白 + 长度上限”即可，真正的有效性由
READY 或 REST 401 判定。这是与参考实现的有意差异。

### 2.2 Developer Portal 配置

1. **Bot → Privileged Gateway Intents**：打开 **MESSAGE_CONTENT**
   （消息内容 intent）。`PRESENCE`、`SERVER MEMBERS` 不需要。
2. **OAuth2 → URL Generator**：
   - Scopes：`bot`（首版不需要 `applications.commands`）；
   - Bot Permissions：至少 `View Channels`、`Send Messages`、
     `Read Message History`；如果要在已有 Thread 里回复，再加
     `Send Messages in Threads`；
   - 用生成的 URL 把 bot 邀请进测试服务器。
3. **Installation**：Guild Install 即可；不需要 User Install。
4. 如果 bot 只给私有服务器用，关闭 Public Bot 更安全（非必需）。

### 2.3 MESSAGE_CONTENT 的必要性与隐私代价

`MESSAGE_CONTENT (1 << 15)` 是特权 intent：

- 未开启时，Guild 消息的 `content`、`attachments`、`embeds`、`components`、
  `poll` 会是空值；官方文档列出的例外是“bot 自己发的消息、DM、@bot 的消息、
  message context menu 目标消息”。**不能依赖这些例外**：被引用消息、
  非 mention 消息的正文都可能为空，引用拼装会缺内容。
- IDENTIFY 里带了未开启/未批准的 `MESSAGE_CONTENT`，Gateway 会以
  **4014 (Disallowed intent)** 关闭连接；intent 位算错可能是 **4013**。
- 开启后 bot 会收到其可见频道里的**所有**消息正文，即使 backend 随后只保留
  @bot 的消息。这是平台机制，不是 backend 能避免的；部署时应把 bot 限制在
  专用测试/工作频道，并在 README 里写明隐私影响。

### 2.4 权限位与邀请权限整数

官方权限位（`developers/topics/permissions`）：

| 权限 | 位 | 数值 | 作用 |
|---|---|---|---|
| `VIEW_CHANNEL` | `1 << 10` | 1024 | 看见频道、接收该频道消息 |
| `SEND_MESSAGES` | `1 << 11` | 2048 | 在频道里发消息 |
| `READ_MESSAGE_HISTORY` | `1 << 16` | 65536 | 读历史；REST 回复（`message_reference`）要求此权限 |
| `SEND_MESSAGES_IN_THREADS` | `1 << 38` | 274877906944 | 在已有 Thread 里发消息（首版不建 Thread，可选） |

- **文本收发最小权限**：`1024 + 2048 = 3072`。
- **推荐邀请权限**：`1024 + 2048 + 65536 = 68608`（`View Channels` +
  `Send Messages` + `Read Message History`），这样 `outboundQuote: last-input`
  和引用快照更可靠。
- 如果接受“在已有 Thread 中回复”，再加 `1 << 38`；否则在 Thread 里发送会
  得到 403（`50001`/`50013`）。
- 不需要 `MENTION_EVERYONE`、`ATTACH_FILES`、`EMBED_LINKS`、`MANAGE_MESSAGES`。
- 频道级 permission overwrite 可能拒绝上述权限；这是运行期 403 的常见原因。

### 2.5 环境变量与配置建议

```sh
export DSH_IMI_DISCORD_BOT_TOKEN='<bot token>'
```

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: discord
    botTokenEnv: DSH_IMI_DISCORD_BOT_TOKEN
    allowedUsers: []          # Discord user id 字符串列表；空 = 不限制
    outboundQuote: none       # none | last-input
    sendTimeoutMs: 30000      # 一条逻辑消息的总预算
    # 通用键
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    outputIntervalSec: 0
```

- `allowedUsers` 必须用**字符串**写 Discord user id（snowflake，17–20 位左右）。
  不要用 YAML 数字：Discord id 超过 `Number.MAX_SAFE_INTEGER`，数字会丢精度。
  建议 config 解析时拒绝 number，报错提示加引号。
- `outboundQuote` 与合同 §6 一致：`none` 默认；`last-input` 第一段回复最后一条
  入站消息。
- `sendTimeoutMs` 是逻辑消息从入队到完成的总预算（含 429 等待），默认 30000。
- 不需要 `stateFile`：首版不持久化 cursor/seen/output point。
- 不需要用户配置 `baseUrl`/`gatewayUrl`；测试通过注入解决。

### 2.6 日志与错误

- 前缀建议 `[dsh-imi:backend:discord]`；
- 记录：连接中/READY（bot username/id，可脱敏）、close code、heartbeat 超时、
  重连延迟、HTTP status、Discord error `code`（如 50001/50013/50035）、
  发送失败、429 `retry_after`；
- 不记录：token、Authorization header、完整消息正文、被引用正文；
- 认证失败（4004）只记录“token rejected”，不打印 token；
- `logger` 不可用时不要在 backend 里退回 `console`；`start` 已 fail fast。

## 3. Gateway v10 协议

### 3.1 连接与 payload

- WebSocket URL 必须带 `v=10` 与 `encoding=json`；例如
  `wss://gateway.discord.gg/?v=10&encoding=json`。
- 所有帧是 JSON 文本对象：

```json
{ "op": 0, "t": "MESSAGE_CREATE", "s": 42, "d": { } }
```

- `op`：opcode；`t`：dispatch 事件名（仅 op 0）；`s`：序列号（仅 dispatch，
  用于 resume/heartbeat）；`d`：数据。
- 首版不做 zlib 压缩、不分片、不设置 presence。
- 参考实现的 `socketUrl()` 会对初始 URL 或 `resume_gateway_url` 统一设置
  `v=10&encoding=json`（`discord-runtime.mjs:34-40`）。

### 3.2 opcode 表

| op | 名称 | 方向 | 本 backend 的处理 |
|---|---|---|---|
| 0 | Dispatch | 收 | 处理 `READY`、`RESUMED`、`MESSAGE_CREATE`；其余忽略 |
| 1 | Heartbeat | 双向 | 收到立即回 heartbeat；定时也发 |
| 2 | Identify | 发 | 连接后发送 token/intents/properties |
| 6 | Resume | 发 | 断线重连且有 session 时发送 |
| 7 | Reconnect | 收 | 主动关闭连接并按 resume 重连 |
| 9 | Invalid Session | 收 | `d=true` 保留 session 尝试 resume；`d=false` 清 session 重新 identify |
| 10 | Hello | 收 | 读取 `heartbeat_interval`，启动心跳并 identify/resume |
| 11 | Heartbeat ACK | 收 | 标记心跳已被确认 |

### 3.3 连接时序（最小版）

1. `new WebSocket(gatewayUrl)`；
2. 收 `HELLO (op 10)`，取 `d.heartbeat_interval`（毫秒）；
3. 启动心跳定时器（首个心跳有 jitter）；
4. 若有 `session_id`/`resume_gateway_url`/`seq`，发 `RESUME (op 6)`；
   否则发 `IDENTIFY (op 2)`；
5. 收 `READY`：保存 `d.session_id`、`d.resume_gateway_url`、`d.user.id`、
   `d.user.username`，标记 ready；
6. 收 `RESUMED`：标记 ready（session 恢复成功）；
7. 收 `MESSAGE_CREATE`：进入入站过滤；
8. 连接断开：按 §3.7/§3.8 决定 resume 或重新 identify。

IDENTIFY 最小 payload：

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

`properties` 必填；参考实现用 `process.platform` 与 `'dsh-im'`
（`discord-runtime.mjs:780-790`）。dsh-imi 可用 `'dsh-imi'`。

### 3.4 Heartbeat

- 首个心跳在 `heartbeat_interval * random(0,1)` 后发送；之后每
  `heartbeat_interval` 发送一次。官方明确要求 jitter，避免同时重连。
- Heartbeat payload：`{ "op": 1, "d": <last seq> }`；首个心跳 `d` 可以是
  `null`。
- 收到 `HEARTBEAT_ACK (op 11)` 才认为心跳成功。
- 如果下一次心跳到点时上一次还没 ACK：关闭连接（如 code 4000）并重连；
  这是“zombie connection”处理。参考实现用 `#heartbeatAcked` 检查
  （`discord-runtime.mjs:951-982`）。
- 服务器主动发 `op 1` 时立即回一个 heartbeat，不等待当前 interval。
- `heartbeat_interval` 非法（缺失、非数字、过小）时不要无限循环；关闭并重连。
- 定时器 `unref` 可选；WebSocket 本身会让进程保持活跃。

### 3.5 session / resume / seq

- `READY.d.session_id`：当前 Gateway session。
- `READY.d.resume_gateway_url`：断线 resume 应使用的 URL；官方要求用它，
  而不是初始 URL。resume 时仍要带 `?v=10&encoding=json`。
- `seq`：每个 dispatch 包的 `s`；保存最后一个整数。resume 时发
  `{ "op": 6, "d": { "token", "session_id", "seq" } }`。
- resume 成功后 Discord 会补发断线期间的 dispatch 事件，然后发 `RESUMED`；
  补发会产生重复 `MESSAGE_CREATE`，所以必须有 message id 去重（§4.6）。
- `INVALID_SESSION (op 9)`：
  - `d === true`：session 可恢复；等待 1–5 秒后重连并 resume；
  - `d === false`：session 不可恢复；清空 `session_id`/`resume_gateway_url`/
    `seq`，重连后重新 IDENTIFY。
- `RECONNECT (op 7)`：关闭当前连接，按 resume 策略重连。
- 如果 `seq` 为 `null`（还没收到任何 dispatch），不要发 resume；直接 identify。

### 3.6 所需 intents 数值

| Intent | 位 | 数值 | 用途 |
|---|---|---|---|
| `GUILDS` | `1 << 0` | 1 | Guild/Channel 元数据；对 `MESSAGE_CREATE` 非严格必需 |
| `GUILD_MESSAGES` | `1 << 9` | 512 | Guild 的 `MESSAGE_CREATE` |
| `DIRECT_MESSAGES` | `1 << 12` | 4096 | DM 的 `MESSAGE_CREATE` |
| `MESSAGE_CONTENT` | `1 << 15` | 32768 | 消息正文内容（特权） |

合计：`1 + 512 + 4096 + 32768 = 37377`。

- 参考实现常量就是这四位（`discord-runtime.mjs:15`），测试断言
  `identify.d.intents === 37_377`（`discord.test.mjs:1888`）。
- 如果只做 `MESSAGE_CREATE` 文本，`GUILDS` 可以省略，严格最小是
  `512 | 4096 | 32768 = 37376`；但本 backend 按共同说明和参考实现采用
  `37377`，以便未来需要 channel/thread 元数据时不用改 intent 和重新审核。
- 不要加 `GUILD_MESSAGE_REACTIONS`、`GUILD_MESSAGE_TYPING`、
  `GUILD_PRESENCES`、`GUILD_MEMBERS` 等首版不需要的 intent。

### 3.7 关键 close code

官方 close code 表（`developers/topics/opcodes-and-status-codes`）：

| code | 含义 | 处理建议 |
|---|---|---|
| 1000 | Normal | 若是我方 `stop` 主动关闭，不重连；否则可重连 |
| 4000 | Unknown error | 重连 |
| 4002 | Decode error | 重连；记录日志（通常是我们的 JSON/协议 bug） |
| 4004 | Authentication failed | **不重连**；token 无效，记录一次错误 |
| 4007 | Invalid seq | 清 session，重连后重新 identify |
| 4009 | Session timed out | 清 session，重连后重新 identify |
| 4013 | Invalid intent(s) | **不重连**；intent 位算错，配置错误 |
| 4014 | Disallowed intent(s) | **不重连**；Developer Portal 未开启 `MESSAGE_CONTENT` |
| 4010/4011/4012 | shard/API version 错误 | **不重连**；首版单 shard、固定 v10 |

- 4004/4013/4014 是“配置/凭据错误”，继续重连只会刷日志；记录后停止重连。
- 其余 close 可按朴素退避重连；4007/4009 建议先清 session。
- 如果 `stop()` 主动关闭，不要因为 close 事件又触发重连。

### 3.8 最小重连策略

共同说明要求“重连只做最朴素策略”，但必须避免 identify 风暴：

- 断线后延迟重连；建议 `[1s, 3s, 5s, 10s, 30s]` 上限 30s（参考实现
  `RECONNECT_DELAYS_MS`，`discord-runtime.mjs:17`），或固定 5s；
  收到 `READY`/`RESUMED` 后重置退避。
- 有 `session_id`/`resume_url`/`seq` 时优先 RESUME；否则 IDENTIFY。
- `op 9 d=false`、4007、4009 清 session 后再走 IDENTIFY。
- IDENTIFY 有 **每 24 小时 1000 次** 的全局限额（官方 Gateway 文档）；
  长时间故障时不要把重连写成 1s 死循环。退避上限 30s 在极端情况下仍可能
  超过 1000 次/天，但正常断线走 resume，不消耗 IDENTIFY；配置错误则被
  4004/4013/4014 直接终止。首版接受这个简单策略，并在 README 里写明。
- 不做心跳重试计数、不做多 shard、不做 session 持久化（重启即新 session）。

## 4. 入站 `MESSAGE_CREATE`

### 4.1 关键字段

官方 message object + `MESSAGE_CREATE` extra fields：

| 字段 | 类型 | 用途 |
|---|---|---|
| `id` | snowflake string | 去重、`lastMessageId` |
| `channel_id` | snowflake string | **输出点**；DM 或 guild/thread channel |
| `guild_id?` | snowflake string | 缺失 = DM；存在 = 服务器频道/Thread |
| `channel_type?` | integer | 新版文档出现的可选字段；1=DM，3=Group DM，0/5/10/11/12=Guild/Thread |
| `author.id` | snowflake string | 白名单、自过滤 |
| `author.username` / `global_name` | string | 日志/展示（可选） |
| `author.bot` | boolean | 过滤 bot/自己/其他 bot |
| `webhook_id?` | snowflake string | webhook 消息，建议过滤 |
| `content` | string | 正文；无 `MESSAGE_CONTENT` 时可能为空 |
| `mentions` | user 数组 | **真正的 @ 判定依据** |
| `mention_everyone` / `mention_roles` | boolean / array | 不作为 @bot 依据 |
| `message_reference?` | object | 引用来源；`message_id`/`channel_id` |
| `referenced_message?` | message / null | 引用快照；null=已删除/不可用；字段缺失=未拉取 |
| `type` | integer | 0=DEFAULT，19=REPLY，21=THREAD_STARTER_MESSAGE，其余系统/命令类型 |
| `attachments` / `embeds` / `sticker_items` / `poll` | array/object | 首版不用；用于判断“纯附件” |

### 4.2 推荐过滤流水线（顺序）

一条 `MESSAGE_CREATE` 只有全部通过才调用一次 `imi_core_input`：

1. **去重**：`message.id` 已在近期 seen 集合中 → 丢弃。
2. **形状**：`id`、`channel_id`、`author.id` 都是非空字符串；否则丢弃。
3. **类型**：只接受 `type` 为 `0`（DEFAULT）或 `19`（REPLY）。
   - 忽略 `21`（THREAD_STARTER_MESSAGE，参考实现也明确忽略，
     `discord-runtime.mjs:306-307`）、`20`/`23`（命令）、`7`（入群）等
     所有系统/命令消息。
   - 首版不接 Interaction，所以 slash command 不处理。
4. **bot/self/webhook**：`author.bot === true` → 丢弃；`author.id === botId`
   → 丢弃；`webhook_id` 存在 → 丢弃（webhook author 不一定是有效 user）。
5. **DM/guild**：
   - `guild_id` 缺失 → DM；全部接收（可选：`channel_type === 3` 的
     Group DM 丢弃，见 §11）。
   - `guild_id` 存在 → 必须是 `mentions` 数组里存在
     `String(mention.id) === String(botId)`。
   - **不要**用 `content` 里出现 `<@id>` 或 `@bot` 字样冒充 mention；
     **不要**用 `referenced_message.author.id === botId` 代替 mention
     （回复 bot 但未 @ 不算，这是与 Telegram 的差异）。
6. **allowedUsers**：非空时，`author.id` 必须在列表里；否则丢弃。
   过滤按 Discord user id 字符串，不按 username（username 可改）。
7. **正文**：`content` 不是字符串或为空 → 丢弃；guild 消息先剔除所有
   `<@botId>` 与 `<@!botId>`，再 `trim()`；DM 不按 mention 处理
   （与合同 §3“DM 文本不按 mention 处理”一致）。
8. **空正文**：剔除后为空（只 @bot、只有空白、纯附件/表情/embed/poll）
   → 丢弃。文字 + 附件只送文字。
9. **引用**：按 §5 拼引用块；引用内容里的 `@bot` 不剔除。
10. **输出点先更新**：`output = { channelId: message.channel_id,
    lastMessageId: message.id }`，然后**只调用一次** `imi_core_input(text)`。
    发送本身不移动输出点。

### 4.3 DM 与 guild 判定

- **DM**：`guild_id` 缺失。首版把无 `guild_id` 的消息都当 DM；如果
  `channel_type` 存在且等于 `3`（Group DM），建议丢弃或至少文档化，
  避免把多人 DM 当成私聊。实现上可以：
  ```text
  direct = guild_id == null && (channel_type == null || channel_type === 1)
  ```
  若不满足 `direct` 且 `guild_id` 缺失（即 `channel_type === 3`），直接丢弃，
  不要落入 guild 分支。也不要为了判断 Group DM 额外发 `GET /channels/{id}`；
  那会把同步入站路径变成异步，影响 `stop()` 的“返回后不再调用 core”保证。
- **Guild**：`guild_id` 存在；无论频道类型（text/announcement/thread/forum
  thread），都必须 `mentions` 包含 bot。首版不建 Thread，但已有 Thread 的
  `channel_id` 是 Thread Channel ID；按本文建议直接作为输出点（见 §6.5）。
- **DM 前置条件**：用户必须与 bot 有共同服务器（或通过 bot 的安装方式）
  才能给 bot 发 DM；bot 主动给无共同服务器的用户发 DM 会得到 `50278`。
  首版只回复入站 DM，不主动建 DM。

### 4.4 `mentions` 数组判定

- 真正的 @ 判定：`Array.isArray(message.mentions) &&
  message.mentions.some((m) => String(m?.id) === String(botId))`。
- 参考实现完全一致：`discord-runtime.mjs:308-310` 用
  `!message.guild_id` 判 DM，用 `mentions.some(...)` 判 addressed。
- `mentions` 是平台元数据，不依赖正文；即使正文被 `MESSAGE_CONTENT` 清空，
  `mentions` 仍然存在。反过来，正文里手写 `<@id>` 但未形成 mention 元数据
  的情况不算输入。
- `@everyone`、`@here`、角色 mention 都不等于 @bot。
- 参考实现**不**把“回复 bot 但未 mention”算作 addressed：它的 `addressed`
  只看 DM 或 `mentions`；测试明确断言这种消息不是 addressed
  （`discord.test.mjs:544-553`）。dsh-imi 首版跟随这个更严格的定义。

### 4.5 正文清洗

- `content = typeof message.content === 'string' ? message.content : ''`。
- Guild：删除所有 `<@botId>` 和 `<@!botId>`；用字符串 split/join 或
  `replaceAll` 均可，不要误删 `<@&roleId>`/`<#channelId>`。
- DM：不删 mention；用户手打的 `<@...>` 原样进入 core。
- `trim()` 后为空 → 不调用 core。
- 多行仍是一条输入；不拆分、不合并。
- 不把附件名、embed 内容、sticker 名拼进正文；首版只送 `content`。

### 4.6 去重

- Gateway resume 会补发断线期间的 `MESSAGE_CREATE`；同一 `message.id`
  可能被处理两次。必须按 message id 去重。
- 建议内存 LRU：`Set` + 数组，保留最近 1000 个 id；字符串比较。
- 首版**不持久化** seen id：进程重启后新 session 不会重放旧消息；重启
  窗口内的极端重复由 Discord 保证不会发生在新 session 中。
- 参考实现把 seen id 持久化到状态文件（`ConversationStateStore` 的
  `seenMessageIds`，保留 1000 条），并在 `DiscordRuntime.#acceptMessage()`
  里先查 `state.hasSeen(messageId)`（`discord-runtime.mjs:886-887`）。
  dsh-imi 不做状态文件，属于有意简化。

### 4.7 输出点

- `output = { channelId, lastMessageId }`：
  - `channelId = message.channel_id`（DM channel 或 guild/thread channel）；
  - `lastMessageId = message.id`（仅 `outboundQuote: last-input` 用）。
- **先更新，再调用 core**。核心可能在 `imi_core_input` 的同步/异步路径里
  立刻调用 `imi_backend_send`；输出点必须已经可见。
- 输出点只在有效入站时移动；发送不移动；无输出点时 `send` 返回 false。
- 输出点不持久化，进程重启后为空，等第一条有效输入。
- 不做“按 turn 来源路由”；并发/异步输出可能发到后来移动过的输出点，
  这是单窗口模型接受的取舍。

### 4.8 与 Telegram backend 的差异

| 行为 | Telegram | Discord 首版 |
|---|---|---|
| 群里 @ 判定 | entities mention / text_mention / `/cmd@bot` / 回复 bot | 仅 `mentions` 数组包含 bot；回复 bot 不算 |
| 私聊 | `chat.type === private` | `guild_id` 缺失（Group DM 另议） |
| 引用来源 | `reply_to_message` / `external_reply` / `quote` | `referenced_message` 快照 |
| 附件文字 | caption 作为正文 | 只看 `content`；首版不读 attachment 文字 |
| 话题/Thread | `message_thread_id` 进入输出点 | 不建 Thread；已有 Thread 用其 channel_id |
| 去重 | `update_id` + 持久化 cursor/seen | `message.id` + 纯内存 LRU |
| 分段 | 4000 UTF-16 无损 | 1900 UTF-16 无损（平台上限 2000） |

## 5. 引用拼装

### 5.1 `referenced_message` 可用字段

官方说明：

- `referenced_message` 只在 `type` 为 `19`（REPLY）、`21`（THREAD_STARTER_MESSAGE）
  或 `23`（CONTEXT_MENU_COMMAND）时返回；
- 字段缺失：backend 没有尝试拉取，状态未知；
- 字段存在但为 `null`：被引用消息已删除，或 Thread starter 对请求者不可用；
- 对象字段与普通 message 类似：`id`、`channel_id`、`author`、`content`、
  `attachments`、`embeds`、`sticker_items`、`type` 等；其中可能还带嵌套的
  `referenced_message`（**不要递归**）。

首版只取 `referenced_message.content`：

- 非空字符串 → 作为引用内容；
- 空/缺失/null → 省略引用块，只送正文；
- 不调用 `GET /channels/{channel_id}/messages/{message_id}` 拉取缺失快照
  （参考实现会懒加载，`discord-runtime.mjs:287-299`；dsh-imi 首版不做，
  换来实现简单、入站同步、不需要额外权限/超时）；
- 可选校验：若 `referenced_message.channel_id` 与当前 `channel_id` 不一致，
  省略引用，避免跨频道/Thread 的错误快照。参考实现做了更严格的
  id/channel 校验（`discord-runtime.mjs:255-300`）。

### 5.2 最小拼装格式

```text
> 引用第一行
> 引用第二行
正文
```

规则与合同 §4 一致：

- 每一行都以 `> ` 开头；空行也写成 `> `，不要出现不以 `> ` 开头的空行；
- 去掉引用内容末尾的空行；
- 引用块结束后直接正文，不再加额外空行；
- 引用内容里的 `@bot` 不剔除；
- 先剔除正文里的 `@bot`，再拼引用；
- 建议截断引用内容（如 1000 UTF-16 单元，避免拆代理对，末尾加 `…`）；
  参考实现保留完整快照并另做上下文渲染，dsh-imi 只需防止 prompt 膨胀。
- 引用内容是纯附件/embed（`content` 为空）→ 省略整个引用块。

示例：

```text
> 上一轮的报错是 timeout
> 在 src/api.mjs:42
帮我看看
```

### 5.3 取舍：不拉取缺失引用

- 参考实现：快照缺失时可以通过 `GET /channels/{id}/messages/{id}` 懒加载
  （`discord-runtime.mjs:291-299`），并校验返回消息的 id/channel。
- dsh-imi 首版：只信任事件里的快照；缺失就省略。这样：
  - 入站路径保持同步，`stop()` 返回后不会再有异步 core 调用；
  - 不需要为缺失快照额外调用 REST（但 `message_reference` 出站回复仍建议有
    `READ_MESSAGE_HISTORY` 权限）；
  - 代价是“被引用消息未随事件下发”时看不到引用内容；属于可接受的首版限制。

## 6. 出站发送

### 6.1 Endpoint / header

```http
POST https://discord.com/api/v10/channels/{channel_id}/messages
Authorization: Bot <token>
Content-Type: application/json
User-Agent: dsh-imi-discord/0.1
Accept: application/json
```

- `channel_id` 是字符串 snowflake；不要转 Number。
- `redirect: 'error'`，避免跟随重定向把 Authorization 带到别处。
- User-Agent 建议显式设置；Discord API 要求可识别的 UA。不要包含 token。
- 不要用 `Bearer`；bot token 用 `Bot` scheme。

### 6.2 Body

```json
{
  "content": "hello",
  "allowed_mentions": { "parse": [], "replied_user": false }
}
```

可选回复（`outboundQuote: last-input`，仅第一段）：

```json
{
  "content": "hello",
  "allowed_mentions": { "parse": [], "replied_user": false },
  "message_reference": {
    "message_id": "<last inbound message id>",
    "channel_id": "<output channel id>",
    "fail_if_not_exists": false
  }
}
```

- `allowed_mentions.parse: []` 抑制模型输出里的 `@everyone`/`@here`/用户/角色
  mention 触发通知；这是安全默认值。参考实现同样使用
  `{ parse: [], replied_user: false }`（`discord-api.mjs:165-181`）。
- `fail_if_not_exists: false`：目标消息被删除时退化为普通消息，不报错。
- 首版不设置 `tts`、`embeds`、`components`、`files`、`flags`、`poll`。
- `content` 必须是字符串；空/全空白由 `send` 提前返回 false，不请求。

### 6.3 2000 字符限制与分段

- 官方 `content` 上限 **2000 字符**；`POST` 请求体上限 25 MiB。
- 实现按 **1900 UTF-16 单元** 切，给 Discord 的字符计数/格式化留余量。
- 分段必须无损：`join('') === 原文`；不 trim、不丢字符；优先换行切；
  不拆代理对/CRLF；最后一行（footer 所在行）放得下时整体保留。
- 可直接复用 `backends/telegram/src/segment.mjs` 的算法，把
  `TELEGRAM_TEXT_MAX` 改为 1900（`segment.mjs:10-47`）。
- **不要**复用参考实现的 `splitMessageText()`：它会 `trim()` 并丢弃分段
  边界的空白（`editable-message-stream.mjs:3-17`），不满足本仓库的
  “无损分段”要求。参考实现用它是因为它做可编辑消息流，不是 dsh-imi 的
  合同。
- 一条逻辑消息的多个物理消息连续发送；不被其他 `send` 插队；调用顺序 =
  气泡顺序。

### 6.4 429、权限错误与其他失败

官方 429：

- HTTP 429 + JSON `{ "message", "retry_after": <float seconds>, "global": bool, "code?": int }`；
- 响应头也有 `Retry-After`、`X-RateLimit-*`；
- 文档建议依赖 `Retry-After` 或 `retry_after` 决定等待。

首版策略：

- 每个分片最多重试一次 429；等待 `retry_after`（秒 → 毫秒），若等待会超过
  该逻辑消息的 `sendTimeoutMs` deadline，则直接失败；
- `retry_after` 缺失时回退到 `Retry-After` 头，再缺省按 1s；
- 上限保护（如单次等待不超过 10s），避免异常大值把消息挂死；
- 5xx/网络超时/其他 4xx：不盲目重发（避免重复消息），记录并返回 false；
- 401：token 无效，记录一次（不含 token），返回 false；
- 403：常见 `50001 Missing Access`、`50013 Missing Permissions`；记录
  HTTP status + Discord code，返回 false；
- 404：`10003 Unknown Channel`（输出点频道被删/无权限），返回 false；
- 400：`50035 Invalid Form Body`（例如超长/非法字段）说明分段或 body 有 bug，
  记录并返回 false；`40005` 是请求实体过大（首版纯文本不应出现）。
- 已发出的前几个分片不重发；逻辑消息最终返回 false 时允许已部分送达
  （合同 §6 允许）。
- 不做主动的 `X-RateLimit-Bucket` 预算；首版低频文本足够，遇到 429 再退避。
  参考实现也只做一次 429 重试（`discord-api.mjs:318-324`）。

### 6.5 输出点与 Thread

- 输出点只有 `channel_id`；首版**不创建 Thread**，不做
  `POST /channels/{channel_id}/messages/{message_id}/threads`。
- 如果入站来自已有 Thread，`channel_id` 就是 Thread Channel ID；直接向它发送。
  此时 bot 需要 `SEND_MESSAGES_IN_THREADS` 权限，否则 403。是否在首版接受
  已有 Thread 是 §11 的未决问题；至少要在文档中写清楚。
- 不保存 `guild_id`、`parent_id`、thread 状态；核心不感知这些。
- 发送本身不改变输出点；不发到“最后一条消息的 thread”。

### 6.6 `outboundQuote`

合同 §6 允许 backend 定义：

- `none`（默认）：不设置 `message_reference`；
- `last-input`：第一段回复最后一条有效入站消息；后续分段不带引用。
  - 需要 `lastMessageId`；没有则不发引用；
  - `message_reference` 只带 `message_id`、`channel_id`、
    `fail_if_not_exists: false`；
  - 官方限制：REST 回复需要 `READ_MESSAGE_HISTORY` 权限；邀请权限里应包含；
  - 参考实现的 `createMessage({ replyToMessageId })` 就是这个形状
    （`discord-api.mjs:165-181`），但它把引用用在流式消息首条上；
    dsh-imi 只用于 `last-input`。

### 6.7 发送队列、并发与超时

- `send(text)` 入内部 FIFO；单消费者 `pump` 顺序处理。
- 每次调用在**入队时快照输出点** `{ channelId, lastMessageId }`；
  之后输出点移动不影响已排队消息。
- 每个逻辑消息记录 `deadline = now + sendTimeoutMs`；分片、429 等待、
  网络请求都受这个 deadline 约束。
- 单个 HTTP 请求另有 `requestTimeoutMs`（建议 15s）；两者都超时则 false。
- 并发 `send` 的物理气泡顺序 == 调用顺序；同一逻辑消息的分片连续。
- 失败/超时/stop 时，未完成项 resolve false；不抛给 core。
- 无输出点/未 start/已 stop → `Promise.resolve(false)`。
- 文本不是字符串或全空白 → false，不发请求。
- `send` 内不得同步调用 `imi_core_input`；入站只走独立 socket 回调。

## 7. 生命周期

### 7.1 `start(config, context)`

建议流程（与合同 §1/§10 对齐）：

1. `context?.logger` 缺失 → `throw new Error('imi_backend_start: missing context.logger')`；
2. 已 start/starting → 抛错（index 层用 `runtime`/`starting` 守卫）；
3. 解析配置：
   - token 从 `env[botTokenEnv]` 读取；缺失/空白 → 抛配置错误；
   - `allowedUsers` 字符串数组；非法 → 抛；
   - `outboundQuote` 只能是 `none`/`last-input`；
   - `sendTimeoutMs` 正整数（默认 30000）；
4. 创建 API/Gateway/Runtime；调用 `runtime.start()`；
5. **不等待 READY**：`start` 返回时只保证已开始连接；网络/登录失败在后台
   记录并按策略重连。这样不会阻塞插件 apply，也符合合同“登录失败按自己的
   策略重试”。
6. `start` 失败（配置错误）→ 清理已创建 runtime，再抛。

> 备选：像 Telegram 一样在 start 里 `GET /users/@me` 校验 token 并 fail fast。
> 这会让启动依赖网络，且与本合同“返回时只保证已开始”有张力；本文建议
> 后台连接，但设计阶段可最终定夺（§11）。

### 7.2 连接与 READY

- `start` 后异步打开 WebSocket；收到 HELLO → 心跳 + IDENTIFY；
- READY 保存 `botId`、`sessionId`、`resumeGatewayUrl`，记录 bot username；
- 在 READY 之前不会收到 `MESSAGE_CREATE`，所以“botId 未就绪时无法判定
  mention”不是实际竞态；
- `RESUMED` 不重新设置 botId（沿用之前的）；如果进程内首次连接就是
  RESUME（不可能，首版不持久化 session），则 botId 为空、guild 消息无法判定；
  首版不需要处理。

### 7.3 心跳/重连

- 见 §3.4/§3.8。
- 所有 socket 回调先检查 `stopped`/generation；避免旧连接的迟到事件影响
  新连接。
- 重连成功后重置退避；`READY`/`RESUMED` 都可视为成功。
- 4004/4013/4014 记录后停止重连（`fatal` 状态）；`send` 仍可能尝试 REST
  并失败，这是可接受的。

### 7.4 `stop()`

- 幂等：多次调用直接返回。
- 标记 `stopped`；关闭 WebSocket（正常 code 1000）；清理心跳/重连定时器。
- abort 当前 REST 请求；清空发送队列；所有未完成 `send` settle false。
- 关闭后不再调用 `imi_core_input`：入站处理是同步的，且在入口检查
  `stopped`；没有异步引用拉取/Thread 创建，所以不需要等待 in-flight 入站。
- 不删除 DSH 会话、不碰窗口状态、不写磁盘。
- 参考实现的 `stop()` 会 abort controller、清 timer、关 socket，并等待
  bridge idle 最多 2s（`discord-runtime.mjs:999-1025`）；dsh-imi 没有 bridge，
  只需在 `index` 层先置空 runtime，再 await runtime.stop()（Telegram
  `index.mjs:43-47` 的模式）。

### 7.5 运行时状态（内存）

- socket、generation、stopped；
- `sessionId`、`resumeGatewayUrl`、`seq`、heartbeat timer/acked；
- `botId`、`botUsername`；
- 输出点 `{ channelId, lastMessageId }`；
- 发送队列、当前 item、每个 item 的 deadline/AbortController；
- 近期 message id（有界 1000）；
- 重连计数/退避索引。
- 全部进程退出即丢，不落盘。

### 7.6 日志

- `[dsh-imi:backend:discord]` 前缀；`context.logger`；
- 连接、READY、close code、重连、发送失败、429、401/403/404；
- 不打印 token、Authorization header、消息正文；
- 日志失败不能影响 backend（try/catch 包住 logger 调用，参考 Telegram
  `runtime.mjs:112-118`）。

## 8. 与 dsh-imi backend 合同逐项映射

### 8.1 合同条款

| 合同 | Discord backend 的实现 |
|---|---|
| §0 一个进程一个 backend/账号 | 一个 module singleton runtime；一个 Bot Token；一条 Gateway session |
| §1 三个导出 | `index.mjs` 只导出 `imi_backend_start/stop/send`；只相对 import `../../../src/port.mjs` |
| §1 `start` logger 校验 | `context?.logger` 缺失抛 `imi_backend_start: missing context.logger` |
| §1 start 配置错误直接抛 | 缺 token、非法 `allowedUsers`/`outboundQuote`/timeout 直接抛 |
| §1 start 不阻塞 | 不等待 READY；socket/fetch 全部异步 |
| §1 登录失败重试 | close code 分类 + 退避重连；4004/4013/4014 停止 |
| §1 `stop` | 幂等；关 socket/清 timer/abort queue；返回后不调用 core |
| §1 `send` | `Promise<boolean>`；FIFO；分段；deadline；失败 false 不抛 |
| §1 不允许重入 | 入站走 socket 回调；`send` 不调用 `imi_core_input` |
| §2 backend 职责 | 连接、过滤、@ 判定、引用、输出点、分段、队列、重连 |
| §2 backend 不负责 | 不碰 DSH 会话/命令/审批/preset/窗口状态 |
| §3 入站过滤 | DM 全部；guild 仅 `mentions` 包含 bot；`allowedUsers`；bot/系统/空文本过滤 |
| §3 @bot 剔除 | 删除 `<@id>`/`<@!id>`；引用里的不删 |
| §3 一次气泡一次 core | 每条通过过滤的消息只调用一次；多行不拆 |
| §4 引用 | `> ` 行；每行前缀；缺失省略；正文先剔 mention |
| §5 输出点 | 最后一个有效输入 `{channelId,lastMessageId}`；调用 core 前更新；不持久化 |
| §6 分段 | 1900 UTF-16 无损；同一逻辑消息连续 |
| §6 顺序/并发 | 单消费者 FIFO；调用顺序 = 气泡顺序 |
| §6 失败 | 有限时间返回 false；core 发失败提示；不重放 |
| §6 出站引用 | `outboundQuote` 支持 `none`/`last-input`；`message_reference` |
| §7 配置 | `botTokenEnv`、`allowedUsers`、`outboundQuote`、`sendTimeoutMs`；未知键忽略 |
| §8 运行态 | 内存；不落盘 |
| §9 生命周期 | 插件 start 一次、stop 一次；不 restart |
| §10 日志 | `context.logger`；前缀；不打印 token/正文 |
| §12 测试 | 注入 fake socket/fetch/core input；离线；FIFO/分段/过滤/stop |
| §13 非目标 | 不做图片/文件/富文本/线程面板/持久化 |

### 8.2 建议模块拆分

沿用 Telegram 的“index 装配 + config/runtime/inbound/segment/api/state”结构，
Discord 把 state 换成 gateway：

```text
backends/discord/
  src/index.mjs      # 三个合同导出；真实默认实现（fetch/WebSocket）
  src/config.mjs     # 配置校验、env token、allowedUsers、timeout
  src/api.mjs        # REST v10 createMessage；429/HTTP 错误
  src/gateway.mjs    # Gateway v10：HELLO/IDENTIFY/HEARTBEAT/RESUME/READY/op9/op7
  src/inbound.mjs    # 纯函数：过滤、mention、正文清洗、引用拼装
  src/segment.mjs    # 1900 UTF-16 无损分段（可复制 telegram 算法）
  src/runtime.mjs    # 生命周期、输出点、FIFO、stop
  tests/*.test.mjs
  docs/{analysis,design,design-review,code-review,README,protocol}.md
```

- `gateway.mjs` 不碰输出点/发送；只负责协议、session、心跳、重连，回调
  `onMessageCreate(d)` 给 runtime。
- `inbound.mjs` 保持纯函数，便于表驱动测试。
- `runtime.mjs` 注入 `api`/`gateway`/`sendInput`/`now`/`sleep`。

### 8.3 注册与依赖（需要 lead 做）

- **不需要新增 npm 依赖**；`package.json` 的 `dependencies` 不变。
- `src/backends.mjs` 的 `BACKENDS` 表加一行：
  ```js
  discord: new URL('../backends/discord/src/index.mjs', import.meta.url),
  ```
  （现有表见 `src/backends.mjs:10-16`）。
- 根 `README.md`、`docs/README.md` 的 backend 列表/示例由 lead 集成时更新；
  如需把默认示例切到 discord，再改 `cordis.patch.yml`。backends/*/src 已被
  `package.json.files` 的通配覆盖。
- `node --test backends/discord/tests/*.test.mjs` 必须离线通过。

### 8.4 测试映射（最低）

- config：默认 token env、env 读取、缺 token 抛错、allowedUsers 字符串/
  数字拒绝/去重、outboundQuote 非法、timeout 非法、token 不出现在错误里；
- inbound：DM、guild mention、未 mention、回复 bot 未 mention、bot/self/
  webhook、系统 type、空正文、纯附件、mention 剔除、引用 `> ` 行、
  引用里的 @ 不剔、长引用截断；
- segment：长文本/多行/代理对/CRLF、`join('')===原文`、每段 <=1900；
- gateway：HELLO→IDENTIFY intents 37377、READY 保存 session、heartbeat
  ACK/超时、op7、op9 true/false、RESUME payload、close 4004 不重连；
- runtime：start logger 校验、单消费者 FIFO、并发 send 顺序、同一逻辑消息
  分段连续、无输出点 false、429 重试/超时 false、stop 后 false/不再 core；
- index：三个导出、start 缺 logger、stop 幂等、start 已启动抛错。
- 所有 fake `WebSocket`/`fetch`/`sendInput`，不访问网络、不绑定全局 port。

## 9. 首版明确不做

| 能力 | 说明 | 参考实现对应 |
|---|---|---|
| Thread 创建 | 不 `POST /channels/{id}/messages/{id}/threads` | `discord-api.mjs:149-163`、`runtime.mjs:388-393` |
| 编辑/流式消息 | 不 `PATCH /channels/{id}/messages/{id}` | `discord-api.mjs:231-240`、`DiscordBotClient.openStream()` |
| Components/按钮 | 不处理 `INTERACTION_CREATE`、不发 `components` | 参考实现也未接入 Components |
| 附件/图片/文件 | 不 multipart、不 `Attach Files` | `discord-api.mjs:183-229` |
| 语音 | 不接 Voice Gateway | `developers/topics/voice-connections` |
| Reactions/typing | 不加 reaction、不发 typing | `discord-api.mjs:242-277` |
| Presence/成员 | 不设 presence、不请求成员 intent | — |
| 分片 | 单 shard；>=2500 guild 的分片需求不在首版 | — |
| 状态持久化 | 不写 seen/cursor/output point | `ConversationStateStore` |
| owner/access policy | 不做 owner 查询/角色策略，只用 `allowedUsers` | `owner-access.test.mjs`、`production.test.mjs` |
| slash/context 命令 | Gateway 只处理 MESSAGE_CREATE 文本 | 参考实现另有命令/交互层 |
| 主动消息 | 没有输出点不发；不建 DM/channel | — |
| Markdown 转换 | 原样发送文本；Discord 客户端自行渲染 Markdown | 参考实现另做 table/Markdown 处理 |
| 链接预览控制 | 不设 `SUPPRESS_EMBEDS`；Discord 可能自动展开链接 | — |

## 10. 风险

1. **`MESSAGE_CONTENT` 审核/隐私**：特权 intent 需要在 Developer Portal 开启；
   bot 规模大时可能需要验证/申请。开启后 bot 能看到可见频道所有消息正文，
   即使 backend 只保留 @bot 消息。部署应使用专用频道并写进 README。
2. **4014/4013 配置错误**：忘记开启 intent 或 intent 位算错会导致连接被拒；
   close code 要明确记录，不要静默重连。
3. **429/限流**：Discord 有 per-route/global 限流；长回复多分片可能连续
   429。首版只对每个分片重试一次，极端情况下返回 false；core 会发
   `[发送失败] 消息未送达。`。建议 README 建议 `outputIntervalSec` 或
   `/output-interval` 聚合输出。
4. **429 大 `retry_after`**：global 限流可能给出几十秒等待；若超过
   `sendTimeoutMs`，首版直接失败，不无限等待。
5. **Gateway 断线/identify 限额**：resume 补发会造成重复消息，必须去重；
   频繁 identify 有 1000 次/24h 限额；重连必须有退避，不能 1s 死循环。
6. **Token 失效**：4004 表示 token 无效；首版停止重连并记录。Token 轮换后
   需要重启进程/重新配置 env。
7. **YAML 数字精度**：Discord snowflake 超过 JS 安全整数；`allowedUsers`
   必须写字符串；config 解析应拒绝 number，避免“看起来配了但不匹配”。
8. **Token 形态变化**：参考实现的严格三段正则可能误杀新 token；本文建议
   只做非空/无空白/长度上限，真实有效性交给 READY/401。
9. **Thread 权限**：首版不建 Thread，但已有 Thread 里回复需要
   `SEND_MESSAGES_IN_THREADS`；否则 403。是否忽略已有 Thread 需设计定夺。
10. **Group DM**：无 `guild_id` 的 Group DM 可能被当成私聊；建议用
    `channel_type === 3` 过滤（若字段存在），否则文档化。
11. **DM 共同服务器**：bot 给无共同服务器的用户发 DM 会 50278；首版只回复
    入站 DM，通常不触发。
12. **Discord 可能清洗字符**：官方明确可能移除非法 Unicode/影响格式的字符；
    分段和内容不应假设发送后逐字节一致。
13. **2000 字符计数**：按 UTF-16 1900 切是保守策略；如果 Discord 按 code point
    计数，只会更宽松，不会超限。
14. **代理/网络**：Node 内置 `fetch`/`WebSocket` 不自动读取所有代理环境变量；
    需要代理的部署要自行通过 `NODE_USE_ENV_PROXY`/自定义 dispatcher 处理，
    首版不内建。
15. **Node 22.0–22.3**：WebSocket 默认启用但仍标记 experimental；建议
    README 写 Node >=22.4，保留 `createWebSocket` 注入。
16. **协议漂移**：固定 v10 REST + v10 Gateway；Discord 变更时需重新核对文档。
17. **输出点移动**：单窗口模型下，异步输出可能发到后来移动过的聊天；
    这是合同接受的取舍，README 应说明。
18. **部分送达**：多分片消息可能前几段成功、后面失败；返回 false 后 core
    发失败提示，但用户端可能看到半条消息；合同允许。
19. **错误日志泄露**：不要把 fetch error 的 request/headers 整体打印；
    token 在 Authorization header 里。只打印 status/code。

## 11. 未决问题（交给 design 决策）

1. **start 是否等待一次身份校验**：
   - 方案 A（推荐）：start 只校验配置，后台连接；4004 记录后停止重连；
   - 方案 B（Telegram 风格）：start `GET /users/@me`，失败抛错让插件加载失败。
   A 更符合合同“不要求已登录”，B 更早暴露配置错误。需二选一并写进 design。
2. **Gateway URL 来源**：固定常量 `wss://gateway.discord.gg/?v=10&encoding=json`，
   还是先 `GET /gateway/bot` 取 `url`/`shards`/`session_start_limit`？
   固定常量更简单、启动无网络依赖；参考实现用 `/gateway/bot`
   （`discord-api.mjs:131-133`、`runtime.mjs:699-705`）。首版建议固定常量，
   或只把它作为可注入默认值。
3. **重连退避**：`[1,3,5,10,30]s` 还是固定 5s？是否需要 identify 次数上限/
   熔断？需在简单与 1000 次/24h 限额之间取平衡。
4. **已有 Thread 是否接收**：接受并回复（需 `SEND_MESSAGES_IN_THREADS`），
   还是用 `channel_type` 10/11/12 直接忽略？首版不建 Thread 是确定的，
   但“已有 Thread”是边界。
5. **Group DM**：`channel_type === 3` 时忽略，还是当 DM 接收？若字段缺失
   是否愿意多发一次 `GET /channels`（不建议，会破坏同步入站）。
6. **`outboundQuote` 首版范围**：实现 `none|last-input`（与 Telegram 对齐，
   成本低），还是首版只做 `none`？若做 `last-input`，邀请权限必须包含
   `READ_MESSAGE_HISTORY`。
7. **引用截断长度**：500/1000/2000 UTF-16 单元？是否带作者名？本文建议
   1000、只取 `content`、不带作者。
8. **引用快照缺失是否 REST 拉取**：本文建议不拉取（保持同步、少权限）；
   如果设计认为引用完整性重要，需接受异步入站和 `READ_MESSAGE_HISTORY`。
9. **去重容量**：1000 是否足够？是否需要按 channel 分桶？本文建议全局
   1000 个 message id，单个 bot 的文本量足够。
10. **`allowedUsers` 是否接受 number**：本文建议拒绝 number（精度风险），
    只接受字符串；需在 config/README 明确。
11. **发送超时默认值**：`sendTimeoutMs=30000`、请求超时 15000 是否合适？
    长消息多分片 + 429 时可能不够。
12. **`send` 期间 Gateway 未 ready 是否允许 REST 发送**：本文建议允许
    （输出点存在即可，REST 与 Gateway 独立），但需和 design 确认。
13. **错误码 401 是否触发全局 fatal**：本文建议只记录并 false；不因为一次
    发送 401 就关闭 Gateway。
14. **User-Agent 字符串**：固定 `dsh-imi-discord/0.1` 还是带仓库 URL/版本？
    不要动态读取 package.json 造成打包耦合。
15. **4004/4013/4014 是否完全停止重连**：合同把“认证失败重试”列为 backend
    职责；本文建议配置/凭据错误停止重连（避免刷日志和 identify 限额），
    但 design 需要明确这是否可接受，或用长延迟（如 60s）重试。

## 12. 真机联调前置条件

自动化测试全部用 fake，不访问 Discord。真机联调至少需要：

1. 一个 Discord Application + Bot，复制 Bot Token；
2. Developer Portal 开启 **MESSAGE_CONTENT**；
3. 邀请 URL 带 `bot` scope 和权限 `68608`（View Channels + Send Messages +
   Read Message History）；如果要测已有 Thread，再加 `Send Messages in Threads`；
4. 一个测试 Guild + 至少一个文本频道，bot 有 View/Send/Read History；
5. 一个与 bot 有共同 Guild 的测试用户，用于 DM；
6. `export DSH_IMI_DISCORD_BOT_TOKEN='...'` 后启动 profile；
7. 验证清单：
   - 启动日志出现 READY 的 bot username/id；
   - DM 任意文本 → 一条 core 输入 → 回复到同一 DM；
   - 频道内 `@bot 你好` → 回复到同一 `channel_id`；
   - 频道内不 @ bot 的文本 → 不触发；
   - 回复 bot 但不 @ → 不触发（首版定义）；
   - 引用一条消息再 @bot → core 输入以 `> ` 引用块开头；
   - 超过 2000 字符的回复 → 多条连续气泡，顺序正确；
   - 纯附件/表情/系统消息 → 不触发；
   - 两个用户同时 @bot → 输出到各自最后输入点（单窗口允许串线）；
   - 停掉网络/重启 Discord 客户端 → 观察 heartbeat/重连/RESUME 日志，
     不重复回复同一 message id；
   - 删除/改权限的频道发送 → 403，`send` 返回 false，core 发失败提示；
   - 超长回复/快速连续回复 → 观察 429 日志与 `retry_after` 处理。
8. 无法在自动化里稳定覆盖：真实 429、Gateway 强制断线、`MESSAGE_CONTENT`
   审核、权限 overwrite、Thread 权限；这些需人工记录。

## 13. 证据

### 13.1 参考实现（`xmanrui/dsh-im`，HEAD `9642128`）

| 文件/函数 | 行号 | 事实 |
|---|---|---|
| `src/channels/discord/discord-runtime.mjs` `DISCORD_GATEWAY_INTENTS` | 15 | `(1<<0)+(1<<9)+(1<<12)+(1<<15)` = 37377 |
| 同上 `socketUrl()` | 34-40 | 强制 `v=10&encoding=json`，只接受 `wss:` |
| 同上 `stripBotMention()` | 72-78 | 删除 `<@id>`/`<@!id>` |
| 同上 `normalizeDiscordMessage()` | 302-344 | `direct = !message.guild_id`（308）；`mentions.some(...)`（310）；`author.bot`（319）；`stripBotMention`（322）；`type === 21` 忽略（306-307） |
| 同上 `discordReplyReference()` / `discordReplySnapshot()` | 229-300 | `referenced_message` 快照、null/缺失语义、懒加载 |
| 同上 `DiscordBotClient.#sendText()` | 444-464 | 1900 分段、首段引用、`createMessage`；`splitMessageText` 会 trim |
| 同上 `#openSocket()` | 740-878 | HELLO/IDENTIFY/RESUME/READY/RESUMED、op1/7/9/11、MESSAGE_CREATE |
| 同上 `#startHeartbeat()` / `#heartbeat()` | 951-982 | jitter、ACK 检查、`op 1 d=seq` |
| 同上 `#scheduleReconnect()` | 984-997 | 退避 `[1,3,5,10,30]s`，有 session 则 resume |
| 同上 `stop()` | 999-1025 | abort、清 timer、关 socket、等待 bridge idle 2s |
| `src/channels/discord/discord-api.mjs` `DEFAULT_BASE_URL` | 4 | `https://discord.com/api/v10/` |
| 同上 `validDiscordToken()` | 98-101 | 严格三段 token 正则（本文不建议照搬） |
| 同上 `createMessage()` | 165-181 | POST body、`allowed_mentions`、`message_reference` |
| 同上 `#request()` | 279-340 | Authorization `Bot`、429 一次重试（318-324）、错误码/`retry_after` |
| 同上 `startThreadFromMessage()` | 149-163 | 首版不做的 Thread 创建 |
| 同上 `createFileMessage()` / `editMessage()` / reactions | 183-277 | 首版不做的附件/编辑/回应 |
| `test/channels/discord/discord.test.mjs` | 107-124 | 429 一次重试 |
| 同上 | 498-563 | DM、guild mention、回复未 mention、type 21 |
| 同上 | 565-684 | 引用快照、null、懒加载、跨频道校验 |
| 同上 | 1828-1932 | Gateway v10 READY、`intents === 37377`（1888） |
| `test/channels/discord/owner-access.test.mjs` | 24-77 | owner 查询/访问策略；dsh-imi 不做 |
| `test/channels/discord/production.test.mjs` | 9-66 | 生产装配/accessPolicy；dsh-imi 不做 |

参考实现的完整能力（Thread、编辑流、附件、Reactions、owner 策略、
会话状态持久化）不在本 backend 首版范围内；只借鉴其 Gateway/REST 协议
形状和过滤原则。

### 13.2 dsh-imi 合同与模板

| 文件/位置 | 事实 |
|---|---|
| `docs/design/backend-contract.md` §0-§13 | 三个导出、start/stop/send 语义、过滤、引用、输出点、分段、配置、日志 |
| `docs/design/architecture.md` §2-§5 | 一个进程一个 backend/一个 bot/一个窗口；只做界面；异常从简 |
| `backends/telegram/src/index.mjs:15-52` | logger 校验、runtime/starting 守卫、stop 置空、send 委托 |
| `backends/telegram/src/config.mjs:103-142` | 配置解析/冻结、env token、allowedUsers、timeout |
| `backends/telegram/src/inbound.mjs:155-168` | `> ` 引用块拼装、空引用省略 |
| `backends/telegram/src/segment.mjs:10-47` | 4000 UTF-16 无损分段（改 1900 复用） |
| `backends/telegram/src/runtime.mjs:334-364` | 单消费者 FIFO `pumpLoop` |
| 同上 `runtime.mjs:366-400` | stop：abort、清队列、false、等待 loop |
| 同上 `runtime.mjs:460-490` | send：无输出点 false、deadline、AbortController |
| `package.json` `engines.node` | `>=22` |
| `src/backends.mjs:10-16` | backend 短名表；lead 需加 `discord` |
| `src/lifecycle.mjs:207-219` | 先 bind core input，再 `imi_backend_start(raw, { logger })` |
| `src/port.mjs` | `imi_core_input` 永不 reject；backend 可 `void` |

### 13.3 官方文档（本次核对的关键事实）

- Gateway：HELLO heartbeat jitter、IDENTIFY/READY、`resume_gateway_url`、
  RESUME/`seq`、op7/op9、close code、IDENTIFY 1000 次/24h：
  <https://docs.discord.com/developers/events/gateway>
- Gateway events：`MESSAGE_CREATE` 的 `guild_id?`/`mentions`/`channel_type?`、
  READY/INVALID SESSION/RECONNECT：
  <https://docs.discord.com/developers/events/gateway-events>
- Opcodes/close codes：<https://docs.discord.com/developers/topics/opcodes-and-status-codes>
- Message object：`content` up to 2000、`referenced_message` 条件、
  `message_reference`、`allowed_mentions` 默认 parse all、Create Message 限制：
  <https://docs.discord.com/developers/resources/message>
- Rate limits：429 `retry_after`/`Retry-After`/`X-RateLimit-*`/global：
  <https://docs.discord.com/developers/topics/rate-limits>
- Permissions：`VIEW_CHANNEL(1<<10)`、`SEND_MESSAGES(1<<11)`、
  `READ_MESSAGE_HISTORY(1<<16)`、`SEND_MESSAGES_IN_THREADS(1<<38)`：
  <https://docs.discord.com/developers/topics/permissions>
- Channel types：DM=1、GROUP_DM=3、GUILD_TEXT=0、GUILD_ANNOUNCEMENT=5、
  10/11/12=Thread：
  <https://docs.discord.com/developers/resources/channel>
- Node `WebSocket` global：21.0 引入、22.0 默认启用、22.4 稳定：
  <https://nodejs.org/api/globals.html#class-websocket>

### 13.4 参考实现 vs dsh-imi 取舍

| 主题 | 参考实现 | dsh-imi 首版 | 原因 |
|---|---|---|---|
| SDK | 无（原生 WebSocket/fetch） | 无 | 一致；零依赖 |
| 线程 | 父频道 @ 自动建 Thread、受管 Thread 免 @ | 不建 Thread；已有 Thread 按建议直接回复（待定） | 首版只做文本网关 |
| 消息编辑/流式 | `editMessage` + editable stream | 不做 | 首版不流式 |
| 附件/图片/文件 | 原生附件、multipart | 不做 | 合同非目标 |
| Components/Interaction | 未接入 | 不做 | 合同非目标 |
| Reactions/typing | 有 | 不做 | 合同非目标 |
| 引用缺失快照 | 可 REST 懒加载 | 不拉取，省略 | 保持入站同步/少权限 |
| 去重 | 持久化 seen id（1000） | 内存 LRU（1000） | 不落盘 |
| 输出点 | 会话状态/Thread route | 内存 `{channelId,lastMessageId}` | 合同 §5 |
| owner/access policy | 有 owner 查询、accessPolicy | 只用 `allowedUsers` | 合同 §3/§7 |
| Token 校验 | 严格三段正则 | 非空/无空白/长度上限 | 避免误杀新 token |
| 分段 | 1900 + 会 trim 的 splitter | 1900 + 无损 segmenter | 合同要求无损 |
| 重连 | 退避 1/3/5/10/30s、resume | 同量级朴素退避 | 合同要求最朴素 |
| 状态 | 会话/seen/cursor 持久化 | 无状态 | 合同 §5/§8 |

## 14. 参考链接

- Discord Gateway：<https://docs.discord.com/developers/events/gateway>
- Discord Gateway Events：<https://docs.discord.com/developers/events/gateway-events>
- Discord Opcodes & Status Codes：<https://docs.discord.com/developers/topics/opcodes-and-status-codes>
- Discord Message Resource：<https://docs.discord.com/developers/resources/message>
- Discord Rate Limits：<https://docs.discord.com/developers/topics/rate-limits>
- Discord Permissions：<https://docs.discord.com/developers/topics/permissions>
- Discord Channel Resource：<https://docs.discord.com/developers/resources/channel>
- Node.js WebSocket global：<https://nodejs.org/api/globals.html#class-websocket>
- 参考实现：`xmanrui/dsh-im` 的 `src/channels/discord/`
- 参考测试：`xmanrui/dsh-im` 的 `test/channels/discord/`
- 参考方案：`xmanrui/dsh-im` 的 `docs/方案/渠道原生能力建设方案.md`
  （Thread/引用/权限/限流相关段）
- dsh-imi 合同：[backend-contract.md](../../../docs/design/backend-contract.md)
- dsh-imi 架构：[architecture.md](../../../docs/design/architecture.md)
- Telegram 模板：[backends/telegram](../../telegram/)
