# Discord backend 设计方案（design）

> 本文是 `backends/discord` 的实现方案，依据：
> [analysis.md](analysis.md)（第 1 子 agent 调研）、
> [backend-contract.md](../../../docs/design/backend-contract.md)（core↔backend 合同）、
> [architecture.md](../../../docs/design/architecture.md)、
> [telegram backend](../../telegram/src/)（模板）。
>
> 范围：**纯文本 IM 网关**。用 Node 内置 `fetch`/`WebSocket` 直连 Discord
> Gateway v10 与 REST v10，不引入 SDK、不新增依赖。只实现连接、过滤、引用、
> 输出点、分段和发送队列；不实现 DSH 会话/命令/审批语义。
>
> 本文件只做设计，不包含实现代码。

## 0. 结论摘要

- **双平面**：Gateway v10（WSS）收 `MESSAGE_CREATE`；REST v10
  `POST /channels/{channel_id}/messages` 发文本。
- **零依赖**：只用 Node 内置 `fetch`/`WebSocket`；`api`/`gateway` 均通过
  参数注入 fake，测试不联网。
- **start 不联网、不等 READY**：只校验 logger/配置/凭据是否存在，创建并
  打开 Gateway 后立即返回；bot id/username 在 `READY.d.user` 到达时写入
  runtime；连接失败/token 失效在后台日志中体现，不阻塞插件 apply。
- **intents 固定 37377**：`GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES |
  MESSAGE_CONTENT`。
- **Gateway URL 固定**：默认
  `wss://gateway.discord.gg/?v=10&encoding=json`，不先调 `GET /gateway/bot`；
  `gatewayUrl` 只是可选的覆盖/测试入口。
- **入站**：无 `guild_id` 的 DM 全部接收；guild 频道只接收 `mentions`
  真正包含 bot 的消息。`author.bot`/webhook/系统 type/空正文/纯附件丢弃。
- **引用**：只用事件里的 `referenced_message.content`，拼成每行 `> ` 的
  引用块，最多 1000 UTF-16 单元；缺失/null/空/跨频道省略，不 REST 补拉。
- **出站**：单消费者 FIFO，1900 UTF-16 无损分段，`allowed_mentions`
  固定 `{ parse: [], replied_user: false }`；`outboundQuote=last-input`
  时仅第一条物理气泡带 `message_reference`；429 每分片最多重试一次且受
  deadline 约束。
- **生命周期**：`stop` 幂等；关 socket、清心跳/重连 timer、清空队列并让
  未完成 `send` 以 `false` 结束；返回后不再调用 core。
- **7 个源文件**：`index/config/api/gateway/runtime/inbound/segment`，
  不做 `state.mjs`（无持久化），避免过度分层。

## 1. 目标与非目标

### 1.1 目标

1. 一个进程内连接一个 Discord Bot（一个 Bot Token、一条 Gateway session）。
2. 文本入站：DM 与真正 `@bot` 的 guild 消息，按 `allowedUsers` 过滤。
3. 文本出站：按输出点发到当前 channel；长文本自动分段、保序、有限时间返回。
4. 引用：入站拼 `> ` 引用块；出站可选 `last-input` 引用。
5. 生命周期符合 backend 合同：三个导出、配置/凭据缺失时 `start` 抛错、
   网络失败不阻塞 start、`stop` 幂等、`send` 返回 `Promise<boolean>`
   且不向 core 抛错。
6. 凭据只来自环境变量；日志不泄露 token/正文。
7. 测试完全离线、可注入 fake `fetch`/`WebSocket`。

### 1.2 非目标

- **不做 Thread 创建**：不调
  `POST /channels/{id}/messages/{id}/threads`；不把父频道消息转成 Thread。
  已有 Thread 只作为普通 `channel_id` 收发（见 §6.2、§11 Q4）。
- **不做消息编辑/流式**：不调 `PATCH /channels/{id}/messages/{id}`，
  不做 editable stream；一条逻辑消息一次性分段发完。
- **不做 Components/Interaction**：不处理按钮、select、modal、
  `INTERACTION_CREATE`、slash/context 命令。
- **不做附件/图片/语音**：不 multipart、不下载附件、不接 Voice Gateway；
  文字 + 附件只送文字，纯附件消息忽略。
- **不做 Reactions/typing/presence**：不加表情回应、不发 typing、
  不设 presence、不请求成员/在线状态 intent。
- **不做 dsh-im 的 owner/accessPolicy**：不查 application owner、
  不做角色/频道访问策略；只用配置里的 `allowedUsers`。
- **不做状态持久化**：不写 seen id、cursor、输出点、session 到磁盘。
- **不做分片/多账号**：单 shard、单 bot；多 bot 用多进程/profile。
- **不做 Markdown 转换/链接预览控制**：正文原样发送，由 Discord 客户端渲染；
  不设置 `SUPPRESS_EMBEDS` 等额外字段。
- **不做主动消息**：没有输出点就不发；不主动建 DM/channel。
- **不做代理内建**：Node `fetch`/`WebSocket` 的代理行为由部署环境处理。

## 2. 配置

配置是插件 YAML 的扁平对象；backend 只读下面这些键，未知键忽略。
解析结果在内存中冻结（`Object.freeze`）；token 只存在于进程内存。

| 键 | 类型 | 默认值 | 校验与语义 |
|---|---|---|---|
| `botTokenEnv` | string | `DSH_IMI_DISCORD_BOT_TOKEN` | 非空字符串；从 `process.env[botTokenEnv]` 读取 token |
| `allowedUsers` | string[] | `[]` | Discord user id **字符串**列表；空 = 不限制；拒绝 number；去重 |
| `outboundQuote` | `'none' \| 'last-input'` | `'none'` | 其他值报配置错误 |
| `sendTimeoutMs` | positive integer | `30000` | 一条逻辑消息从入队到完成的总预算（含 429 等待） |
| `connectTimeoutMs` | positive integer | `15000` | 单次 REST 请求 timeout 上限（start 不做网络校验；语义等价 request timeout） |
| `gatewayUrl` | string | `wss://gateway.discord.gg/?v=10&encoding=json` | 可选；必须是 `wss:`，强制 `v=10&encoding=json` |
| `apiBaseUrl` | string | `https://discord.com/api/v10/` | 可选；必须是 `https:`，无凭据，路径末尾补 `/` |

### 2.1 `botTokenEnv` 与 token

- 只从环境变量读取，不写 YAML/偏好/窗口状态/磁盘。
- 变量名本身是配置；缺失/空白 token 在 `start` 阶段直接抛错。
- token 校验只做保守规则：
  - 非空（trim 后）；
  - 长度 `<= 512`；
  - 不含空白/控制字符（避免 header 注入）。
- **不照搬**参考实现的三段正则：Discord 可能调整 token 形态，过严正则会把
  有效 token 判死。真正有效性由 Gateway 4004 或 REST 401 判定；这两条都在
  start 返回之后的后台日志中出现（token 轮换/修正后需重启进程）。
- 任何错误信息只出现环境变量名，**绝不出现 token 值**。

### 2.2 `allowedUsers`

- 只接受字符串。YAML 里必须写引号：

```yaml
allowedUsers:
  - '123456789012345678'
```

- 显式拒绝 number（包括 YAML 解析出的整数/浮点），错误提示"请给 snowflake
  加引号"；原因：Discord id 超过 `Number.MAX_SAFE_INTEGER`，数字会丢精度。
- 字符串 trim 后必须是纯数字（`^\d{1,20}$`，64 位 snowflake 的十进制形态）；
  非法条目直接报配置错误，不做静默丢弃。
- 去重、保持首次出现顺序。
- 过滤按 `author.id`（Discord **user id**，不是 username）；username 可改，
  snowflake 稳定。`allowedUsers` 为空表示不限制。
- 合同 §3 的“按 username 白名单”是平台无关措辞；Discord 按 user id 实现，
  后续 README/protocol 必须写明，建议 lead 把合同措辞改为“按平台稳定用户 id”。

### 2.3 `outboundQuote`

- `none`（默认）：所有出站消息不带引用。
- `last-input`：每条**逻辑消息**的**第一条物理气泡**带 `message_reference`，
  引用该次 `send` 入队时快照里的最后一条入站消息；后续分片不重复引用。
  合同“所有出站气泡自动引用”在 Discord 上按“每条回复的第一条气泡”落地，
  README/protocol 需明确这一口径（Telegram 同此行为）。
- 需要 bot 在目标频道有 `READ_MESSAGE_HISTORY` 权限，否则 REST 回复可能失败；
  文档的邀请权限按 §10 写明。

### 2.4 超时

- `sendTimeoutMs`：逻辑消息总预算。分段、HTTP 请求、429 等待都从入队时刻起算。
- `connectTimeoutMs`：**只表示单次 REST 请求的 timeout 上限**。每个具体请求
  实际 timeout = `min(connectTimeoutMs, 剩余 deadline)`。`start` 内没有网络
  校验，因此它不再承担“启动连接/身份校验”语义；键名沿用任务给定的
  `connectTimeoutMs`（语义等价于 request timeout）。
- **不用于等待 Gateway READY**：`start` 不等待 READY（见 §4.1）。
- 超时后 `send` 返回 `false`，不无限 pending。

### 2.5 URL

- `gatewayUrl` 默认固定官方 v10 端点，不先调 `GET /gateway/bot`：
  启动少一次网络依赖，单 shard 也不需要 `/gateway/bot` 的分片信息。
- `gatewayUrl` 仅作为可选覆盖（私有网关/测试）；校验：
  - 绝对 URL，协议必须是 `wss:`；
  - 无 username/password；
  - 清空原有 query，再设置 `v=10`、`encoding=json`（避免重复/冲突参数）。
- 收到 READY 后保存 `d.resume_gateway_url`；断线 RESUME 优先用它，
  **仍然强制** `v=10&encoding=json`；没有 resume URL 时回退到配置的
  `gatewayUrl`。
- `apiBaseUrl` 只允许 `https:`、无凭据、清空 search/hash、末尾补 `/`；
  默认 `https://discord.com/api/v10/`。
- **可信边界（N7）**：`gatewayUrl`/`apiBaseUrl` 是运维可信输入，指向哪台主机，
  Bot Token 就会被送到哪台主机（Gateway 的 IDENTIFY/RESUME payload、
  REST 的 `Authorization: Bot` header）。默认必须是官方端点；只有部署者明确
  使用可信私有网关时才配置自定义 URL。README/protocol 必须写明这一点。
- 测试不依赖 URL 可达：`api`/`gateway` 注入 fake 后 URL 只是字符串。

### 2.6 配置示例

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: discord
    botTokenEnv: DSH_IMI_DISCORD_BOT_TOKEN
    allowedUsers: []          # 字符串 snowflake；空 = 不限制
    outboundQuote: none       # none | last-input
    sendTimeoutMs: 30000
    connectTimeoutMs: 15000
    # 一般不需要改：
    # gatewayUrl: wss://gateway.discord.gg/?v=10&encoding=json
    # apiBaseUrl: https://discord.com/api/v10/
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    outputIntervalSec: 0
```

## 3. 文件与模块

```text
backends/discord/
  src/
    index.mjs      # 三个合同导出；装配真实 api/gateway/runtime
    config.mjs     # 配置校验、env token、allowedUsers、URL、超时
    api.mjs        # REST v10：POST /channels/{id}/messages
    gateway.mjs    # Gateway v10 状态机：HELLO/IDENTIFY/HEARTBEAT/RESUME/重连
    runtime.mjs    # 生命周期、入站编排、输出点、FIFO 发送队列、stop
    inbound.mjs    # 纯函数：过滤、DM/guild 判定、mention 剔除、引用拼装
    segment.mjs    # 1900 UTF-16 无损分段
  tests/
    helpers.mjs
    config.test.mjs
    api.test.mjs
    inbound.test.mjs
    segment.test.mjs
    gateway.test.mjs
    runtime-lifecycle.test.mjs
    runtime-inbound.test.mjs
    runtime-send.test.mjs
    index.test.mjs
  docs/...
```

| 模块 | 职责 | 明确不做 |
|---|---|---|
| `index.mjs` | 唯一公共导出；校验 `context.logger`；`runtime/starting` 守卫；读配置、创建 api/gateway/runtime；`stop` 先置空再停 | 不写协议细节 |
| `config.mjs` | 解析/校验/冻结配置；从 env 读 token；URL 规范化 | 不打印配置、不读磁盘 |
| `api.mjs` | 纯 HTTP 传输；Authorization/UA/timeout/429 元数据；错误分类 | 不做 429 重试（归 runtime）、不碰输出点、不写日志、不解析业务 |
| `gateway.mjs` | 单 WebSocket 协议状态机、心跳、session/resume、重连/致命关闭；READY 时把 bot user 交给 runtime | 不解析业务过滤、不碰输出点/发送 |
| `runtime.mjs` | start/stop、入站编排、seen LRU、输出点、FIFO、分段、deadline、429 重试；READY 后保存 botId | 不直接构造 WebSocket/fetch、不做启动网络校验 |
| `inbound.mjs` | 纯函数：形状/type/bot/webhook/DM/guild/mention/allowedUsers/正文/引用 | 不维护 seen、不调 core、不发网络 |
| `segment.mjs` | 纯函数：无损分段 | 不知道 Discord 业务 |

依赖方向（无环）：

```text
index ──► config ──► api (normalizeApiBaseUrl)
  │           └────► gateway (normalizeGatewayUrl)
  ├────► api
  ├────► gateway
  └────► runtime ──► inbound
                  └─► segment
                  └─► api (isDiscordAbort/isDiscordRateLimited)
```

- **不新增 `state.mjs`**：Discord 首版没有 cursor/seen/输出点持久化。
- 所有模块可用相对 import；`index.mjs` 只从 `../../../src/port.mjs` import
  `imi_core_input`，不 import 任何 DSH/cordis 包。
- 生产合同只认 `imi_backend_start/stop/send`；其他模块的 export 仅供内部/测试。

### 3.1 工厂接口（设计级）

```js
// config.mjs
parseBackendConfig(raw, { env = process.env } = {}) -> frozen config

// api.mjs
createDiscordApi({ token, baseUrl, fetchImpl = fetch, defaultTimeoutMs,
                   setTimeout = ..., clearTimeout = ... })
  -> { createMessage({ channelId, content, replyToMessageId, signal, timeoutMs }) }
isDiscordAbort(error) / isDiscordRateLimited(error)
normalizeApiBaseUrl(value)

// gateway.mjs
createGateway({
  token, logger, createWebSocket, gatewayUrl,
  random = Math.random, setTimeout = ..., clearTimeout = ...,
}) -> { start(), stop(), setMessageHandler(fn), setReadyHandler(fn) }
normalizeGatewayUrl(value)

// runtime.mjs
createRuntime({
  config, logger, sendInput, api, gateway,
  now = Date.now, sleep,
  setTimeout = ..., clearTimeout = ...,
}) -> {
  start(), stop(), send(text),
  handleMessageCreate(message), handleReady(user),
}

// inbound.mjs
normalizeInbound(message, { botId, allowedUsers }) -> inbound | null
stripBotMention(text, botId) / buildQuote(...) / extractQuoteContent(...)

// segment.mjs
segmentText(text, max = DISCORD_TEXT_MAX) -> string[]
```

`index.mjs` 负责真实默认实现：`fetch`（api 内默认）、
`createWebSocket: (url) => new WebSocket(url)`。测试全部注入 fake，不联网。

## 4. 生命周期

### 4.1 `imi_backend_start(config, context)`

1. `context?.logger` 缺失：
   `throw new Error('imi_backend_start: missing context.logger')`。
2. 生命周期守卫：
   - 已 `runtime` 或 `starting`：抛 `dsh-imi discord: backend already started`；
   - 模块级 `stopped` 已为 true：抛 `dsh-imi discord: backend already stopped`
     （进程内不 restart；stop 后再 start 直接失败）。
3. `parseBackendConfig(config)`：缺 token、非法 `allowedUsers`/
   `outboundQuote`/超时/URL 直接抛；插件加载失败。
4. 检查 Node 全局 `fetch`/`WebSocket` 可用；缺失抛
   `dsh-imi discord: Node.js >=22 with global fetch/WebSocket is required`。
5. 创建 `api`（真实 `fetch`）与 `gateway`（真实 `WebSocket` factory），
   再创建 `runtime`。
6. `await runtime.start()`：runtime 内部注册 message/ready handler、打开 Gateway、
   检查 stop-during-start、标记 started（细节见下方）；**不等待 READY**，
   也没有任何 REST 身份校验。
7. `runtime.start()` 抛错：index 调用 `next.stop()` 清理后原样抛。
   成功返回后 index 再检查一次模块级 `stopped === false` 才赋值；若期间 stop
   已发生，则 stop 掉 `next` 并抛 `backend stopped during start`。
8. `index` 只有在成功且 `stopped === false` 后才把模块级 `runtime` 指向新
   实例；`starting` 守卫在 `finally` 清空。

**关键取舍（B1）**：`start` **不做任何网络调用**，因此：

- 网络不可达、DNS 故障、超时不会让插件 apply 失败；Gateway 在后台连接、
  重试、记录日志。
- `botId`/`botUsername` 来自 `READY.d.user`，在 READY 到达时写入 runtime；
  协议保证 `MESSAGE_CREATE` 只会在 READY 之后到达，所以入站 mention 判定
  没有真实竞态（botId 为空时的入站只做防御性丢弃，见 §4.2）。
- token 无效在 start 阶段**不会**被发现：它表现为 Gateway 4004（fatal）或
  发送时 REST 401，均记录在后台日志中；修正 token 后需重启。
- 只把“配置/凭据缺失、非法 URL、缺全局 WebSocket/fetch”等本地可判定错误
  作为 start 失败，符合合同 §1/§10“网络错误后台重试，不阻塞 apply”。

**runtime.start 细节（N6）**：

1. 若 `started` 或 `starting` → 抛 `dsh-imi discord: runtime already started`；
   若 `stopped` → 抛 `dsh-imi discord: runtime already stopped`。
2. 设置 `starting = true`；注册 message/ready handler；`await gateway.start()`。
3. 返回后若 `stopped` 已置位（stop-during-start）→ 抛
   `dsh-imi discord: runtime stopped during start`，不标记 started。
4. 否则 `started = true`，记录 `started; waiting for Gateway READY`。
5. `finally` 清 `starting`；任何失败由 index 调用 `stop` 清理。

### 4.2 打开 Gateway 之后

- `HELLO` 到了才发 `IDENTIFY`/`RESUME`；`READY` 到达时 Gateway 校验
  `d.user` 并调用 `readyHandler({ id, username })`，runtime 保存
  `botId`/`botUsername` 并记录 “ready as @username”。
- `READY` 之前 `botId` 为 `null`：若防御性地收到 `MESSAGE_CREATE`，
  runtime 只记录一条 warn 并丢弃，不做 mention 判定、不调 core（DM 也统一
  等 READY 后再处理）。正常协议下不会发生（READY 先于任何 dispatch 消息）。
- `start` 返回后，`send` 只在 output point 存在时工作；output point 来自有效
  入站，所以正常时序上不会早于 READY。
- Gateway 后台失败（4004/4013/4014 之外的 close）只记日志并按 §5 重连；
  不向 core 抛错，也不回滚已启动的 runtime。
- 致命 close（4004/4013/4014）只停止 Gateway 重连；`send` 仍可尝试 REST
  （可能失败返回 false）。修正 token/intent 后需要重启；README 必须写明。

### 4.3 `imi_backend_stop()`

幂等，顺序固定：

1. 若从未 start 且不在 starting（`!runtime && !starting`）：直接返回。
   “start 前调用 stop”是安全 no-op，不设置永久 stopped 标志，避免影响后续
   正常启动。
2. 设置模块级 `stopped = true`，`runtime = null`（后续 `send` 立即 false）；
   若此时仍在 `starting`，start 会在 `runtime.start()` 返回后看到 stopped，
   停止新 runtime 并抛 “stopped during start”，不会泄漏 Gateway。
3. `runtime.stop()`：
   - 标记 runtime `stopped = true`、`started = false`；
   - `gateway.stop()`：清心跳/重连 timer，`socket.close(1000, 'Plugin stopped')`，
     旧 socket 的迟到事件因 stopped/ generation 被忽略；
   - abort 当前发送的 AbortController；清空队列；所有未完成 item
     `resolve(false)`；清 per-item deadline timer；
   - 不等待任何“不可能再来的”回调；入站是同步路径，入口检查 stopped，
     所以返回后不会再调用 `imi_core_input`。
4. 不碰 DSH 会话/窗口状态；不写磁盘；不 flush 任何状态（没有状态文件）。

重复 `stop` 直接返回。一次真实的 start 之后 stop，再 start 抛
`backend already stopped`（生命周期合同：进程内只 start 一次）。
`stop during start` 由 `starting` + `stopped` 双标志处理；核心正常路径不会
并发 stop，但防御逻辑保证不会留下后台 Gateway。

### 4.4 运行态（全部内存）

- Gateway：socket、generation、stopped/fatal、sessionId、seq、
  resumeGatewayUrl、heartbeat timer/acked、reconnect timer/attempt、bot user。
- Runtime：started/starting/stopped、**botId/botUsername（READY 后才有）**、
  output `{ channelId, lastMessageId }`、seen LRU（message id，上限 1000）、
  queue、current item、pumping。
- 进程退出即丢，不落盘。

### 4.5 日志

- 统一前缀 `[dsh-imi:backend:discord]`；只用 `context.logger`。
- 记录：连接中/READY（bot username/id）、close code、心跳超时、重连延迟、
  致命 close、HTTP status + Discord error code、429 retry_after、发送失败、
  token 被拒（4004/REST 401）。
- 不记录：token、Authorization、完整消息正文、引用正文、请求/响应 body。
- logger 调用用 `try/catch` 包住，日志失败不能影响 backend。

## 5. Gateway v10

### 5.1 连接与 URL

- 首次连接使用配置的 `gatewayUrl`（默认固定官方 v10 端点）。
- `gateway.start()` 只创建 WebSocket 并立即 resolve，**不等待 HELLO/READY**；
  连接/登录失败全部在后台事件中处理。
- **不先调 `GET /gateway/bot`**：单 shard、无分片信息需求；少一次启动网络。
- `normalizeGatewayUrl(value)`：必须是 `wss:`、无凭据、设置
  `v=10&encoding=json`；返回 href。
- 每创建一个 socket 分配一个递增 `generation`；所有 message/close/error
  回调先检查 `generation === current && !stopped`，旧 socket 的迟到事件丢弃。
- 单连接、单 shard、不做 zlib 压缩、不设 presence、不请求成员 intent。

### 5.2 opcode 处理

| op | 名称 | 处理 |
|---|---|---|
| 0 | Dispatch | 保存整数 `s` 为 `seq`；处理 `READY`/`RESUMED`/`MESSAGE_CREATE`，其余忽略 |
| 1 | Heartbeat | 立即回一个 `{ op:1, d: seq }`；不改变定时器周期 |
| 2 | Identify | 收到 HELLO 后，无可用 session 时发送 |
| 6 | Resume | 收到 HELLO 后，有 `session_id` 且 `seq !== null` 时发送；优先用 resume URL，缺失则用配置的 `gatewayUrl` |
| 7 | Reconnect | 主动 `socket.close(4000, 'Reconnect requested')`，保留 session，close 后按 resume 重连 |
| 9 | Invalid Session | `d === true`：保留 session；`d !== true`：清空 session/seq/resume URL；关闭 socket，重连 |
| 10 | Hello | 校验 `heartbeat_interval`，启动心跳，然后 IDENTIFY 或 RESUME |
| 11 | Heartbeat ACK | `heartbeatAcked = true` |
| 其他 | — | 忽略 |

### 5.3 HELLO 与心跳

- `heartbeat_interval` 必须是有限数字且 `>= 1000`；否则记录后
  `socket.close(4000, 'Invalid heartbeat interval')`，走重连。
- 心跳 ACK 状态初始为 `true`（还没有未确认的心跳）。
- 首个心跳延迟 `Math.floor(interval * random())`（jitter，注入 `random`，
  默认 `Math.random`），之后每 `interval` 一次。
- 心跳 payload：`{ op: 1, d: seq }`；`seq` 为 `null` 时也合法。
- **任何心跳发送（定时 tick 或响应服务器 `op 1`）都置
  `heartbeatAcked = false`**；收到 `HEARTBEAT_ACK (op 11)` 才置回 true。
- 下一个心跳 tick 时若上一次未 ACK：记录 "heartbeat not acknowledged"，
  关闭 socket（4000）并重连；这是 zombie connection 处理。服务器 `op 1`
  触发的心跳同样进入未 ACK 状态，不会漏掉 zombie 检测。
- 服务器主动发 `op 1`：立即发送心跳，不等待当前 interval。
- 清心跳定时器发生在 close/stop/重新 HELLO；定时器 `unref`。

### 5.4 IDENTIFY 与 READY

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

- `intents` 是常量 `37377`
  （`1 | 512 | 4096 | 32768`），不可配置；测试断言该值。
- `properties` 必填；`os` 用 `process.platform`，`browser`/`device` 用
  `'dsh-imi'`。
- 收到 `READY`：
  - 保存 `d.session_id`、`d.resume_gateway_url`、`d.user`；
  - `seq` 已由 dispatch 包的 `s` 保存；
  - 从 `d.user` 取非空 `id` 与可选 `username`，调用
    `readyHandler({ id, username })` 交给 runtime；runtime 设置
    `botId`/`botUsername` 并记录 “ready as @username”；
  - 若 `d.user.id` 缺失/非法：记录 warn，不调用 ready handler；
    runtime 的 `botId` 保持 null，后续入站防御性丢弃（协议异常场景）；
  - 重置重连退避。
- 收到 `RESUMED`：重置退避，记录恢复成功；不重新设置 botId（沿用 READY 的
  结果；首版不持久化 session，不存在“首连就是 RESUMED”的正常路径）。
- 收到 `MESSAGE_CREATE`：只把 `d` 交给注册的 message handler，不做业务过滤。

### 5.5 session / resume / seq

- 只保存三样：`session_id`、`seq`、`resume_gateway_url`；不持久化。
- 重连时若 `session_id` 与 `seq` 都存在（`seq !== null`），发 RESUME；
  连接 URL 优先用保存的 `resume_gateway_url`，没有则回退配置的
  `gatewayUrl`：

```json
{
  "op": 6,
  "d": { "token": "<bot token>", "session_id": "...", "seq": 42 }
}
```

- RESUME 成功会补发断线期间的 dispatch，可能产生重复 `MESSAGE_CREATE`；
  由 runtime 的 message id LRU 去重（§6.5），Gateway 不重复造一层去重。
- 以下情况清空 session/seq/resume URL，重新 IDENTIFY：
  - `INVALID_SESSION (op 9)` 且 `d !== true`；
  - close code `4007`（invalid seq）或 `4009`（session timed out）；
  - `seq` 为 `null`（还没收到任何 dispatch）。
- `RESUMED` 不消耗新的 IDENTIFY；正常断线优先 RESUME。

### 5.6 重连退避

- 退避阶梯固定 `[1000, 3000, 5000, 10000, 30000]` ms，取当前 attempt
  对应值，上限 30s。
- 收到 `READY` 或 `RESUMED` 后 `attempt = 0`。
- 重连 timer 只允许一个；`stopped`/`fatal` 后不再调度。
- 不做 identify 次数上限/熔断：配置/凭据错误由 4004/4013/4014 直接致命；
  正常断线走 RESUME，不消耗 IDENTIFY。极端情况下 30s 退避仍可能超过官方
  identify 限额，首版接受并写入 README。
- 创建 socket 抛错时由 `openSocket` 捕获：记录后按退避重试，
  `gateway.start()` 不因此抛错（URL/全局 WebSocket 已在 start 前校验）。

### 5.7 close code 分类

| code | 行为 |
|---|---|
| 1000 | 若 `stopped` 忽略；否则按普通断线重连 |
| 4000 | 重连 |
| 4002 | 重连，记录协议/解码错误 |
| 4004 | **致命**：认证失败；记录 "token rejected"，不打印 token，不再重连 |
| 4007 | 清空 session/seq/resume URL，重连后 IDENTIFY |
| 4009 | 清空 session/seq/resume URL，重连后 IDENTIFY |
| 4013 | **致命**：invalid intent(s)；记录 intent 配置错误，不再重连 |
| 4014 | **致命**：disallowed intent(s)；记录需要在 Developer Portal 开启 `MESSAGE_CONTENT`，不再重连 |
| 4010/4011/4012 | **致命**：shard/API version 错误；首版单 shard、固定 v10 |
| 其他 | 重连 |

- “致命”= `fatal = true`，清心跳/重连 timer，只记录一次，不调用 core、不抛错、
  不自动退出；`send` 仍可尝试 REST。修正 token/intent 后需要重启进程；
  README 必须写明，并解释不自动重试是为了避免日志风暴和 identify 限额。
- 我方 `stop` 主动 close 时 `stopped = true`，close 事件不再触发重连。
- `error` 事件只记录 socket error 名称/通用信息；随后由 close 决定重连。

### 5.8 主动关闭与旧事件

- `stop`：`stopped = true`、`generation += 1`、清心跳与重连 timer，
  `socket.close(1000, 'Plugin stopped')`，清空 socket 引用。
- 任何 socket 回调先检查 `stopped`、`fatal`、`generation`；不满足直接返回。
- `op 7`/`op 9` 通过关闭当前 socket 触发统一的 close 处理；不直接另起
  重连 timer，避免双重重连。

### 5.9 MESSAGE_CREATE 转发、畸形帧与去重

- Gateway 只做 JSON 解析、`seq` 保存和事件分发；不解析消息内容、不做过滤。
- 每条 WebSocket 消息帧：
  - `JSON.parse` 放在 `try/catch` 中；失败记录
    `ignored malformed Gateway JSON` 后 `return`，不抛出到 socket 回调；
  - 只处理 `packet !== null && typeof packet === 'object'
    && !Array.isArray(packet)` 的帧；`null`/数组/字符串/数字等非对象帧
    记录 warn 后忽略；
  - `op` 不是整数、或未知 `op` 时忽略（不关闭连接）；
  - handler 异常被 Gateway 捕获并记录（不含正文），不能让 socket 循环崩掉；
    同一连接后续合法帧仍继续处理。
- **去重由 runtime 负责**：在入站入口用 `message.id` 的内存 LRU（1000 条）
  消除 RESUME 补发的重复事件；这样 Gateway 保持纯协议层，过滤/输出去重
  在同一处。

## 6. 入站

### 6.1 `normalizeInbound` 过滤流水线

顺序固定；任何一步失败返回 `null`，不调用 core：

| # | 检查 | 通过条件 / 失败行为 |
|---|---|---|
| 1 | 形状 | `id`、`channel_id`、`author.id` 都是非空字符串；否则丢弃 |
| 2 | type | `message.type` 是整数且为 `0`（DEFAULT）或 `19`（REPLY）；21（thread starter）、系统/命令类型、缺失/非法 type 全部丢弃 |
| 3 | bot ready | `botId` 尚未由 `READY.d.user.id` 设置 → 记录 warn 并丢弃（防御；正常协议不会发生） |
| 4 | self/bot | `author.bot === true` 丢弃；`author.id === botId` 丢弃 |
| 5 | webhook | `webhook_id` 存在（非空）丢弃 |
| 6 | 会话类型 | 有 `guild_id` → guild；无 `guild_id` → DM 分支（见 §6.2） |
| 7 | addressed | guild 消息必须 `mentions` 数组里存在 `String(mention.id) === botId`；仅回复 bot 但未 mention 不算 |
| 8 | allowedUsers | 非空列表时 `author.id` 必须在其中；否则丢弃 |
| 9 | 正文 | 只读 `message.content`；非字符串或空/全空白丢弃；guild 消息先剔除 `<@botId>`/`<@!botId>` 再 trim |
| 10 | 引用 | 可用的 `referenced_message.content` 拼 `> ` 块；不可用省略 |
| 11 | 返回 | `{ messageId, channelId, senderId, direct, text }` |

- **一次用户气泡 = 一次 `imi_core_input`**；多行不拆，文本+附件只取文本。
- 不读附件名、embed、sticker、poll 内容；`content` 为空即忽略。
- `@everyone`/`@here`/角色 mention 不等于 @bot；`mention_everyone`/
  `mention_roles` 不作为 addressed 依据。
- 正文里手写 `<@id>` 但没有 mention 元数据，不算 addressed（guild）。

### 6.2 DM 与 guild

> 本节和流水线里的 “type=1/3” 指 `channel_type`（频道类型），不是消息
> `type`（消息类型 0/19）。

- 无 `guild_id`：
  - `channel_type` 缺失或为 `1`（DM）→ DM；
  - `channel_type === 3`（Group DM）或其他非 1 值 → 丢弃；
  - 不为判断 Group DM 额外调 `GET /channels/{id}`：入站保持同步，避免
    `stop()` 返回后还有异步 core 调用。
- 有 `guild_id`：
  - 无论 text/announcement/forum/已有 Thread，都必须真实 mention bot；
  - `channel_id` 直接作为输出点（Thread 的 channel id 就是 Thread id）；
  - 不创建 Thread；已有 Thread 可正常收发，但发送需要
    `SEND_MESSAGES_IN_THREADS` 权限（见 §10）。
- DM 不按 mention 处理：正文中的 `<@...>` 原样保留；guild 消息剔除所有
  `<@botId>` 与 `<@!botId>`。这样与合同“群里剔除、DM 不按 mention 处理”
  以及 analysis §4.5 一致。
- DM 前置条件：用户必须与 bot 有共同服务器；首版只回复入站 DM，不主动建 DM。

### 6.3 正文清洗

- `content = typeof message.content === 'string' ? message.content : ''`。
- guild：`split('<@'+botId+'>').join('')` 与
  `split('<@!'+botId+'>').join('')`，不误删 `<@&role>`/`<#channel>`。
- DM：不剔除。
- 最后 `trim()`；空 → 丢弃。
- 不把引用内容里的 `@bot` 剔除；引用只作为上下文。

### 6.4 引用拼装

只用事件里的 `referenced_message`：

- `referenced_message` 缺失、为 `null`、不是对象、`content` 非字符串或为空
  → 省略整个引用块。
- 若 `referenced_message.channel_id` 存在且与当前 `channel_id` 不一致
  → 省略（避免跨频道/Thread 的错误快照）。
- 不递归读取 `referenced_message.referenced_message`。
- 内容处理：
  - `\r\n?` → `\n`；
  - 截断到最多 **1000 UTF-16 单元**；若截断点落在代理对中间则回退 1 位，
    末尾加 `…`（总长仍 `<= 1000`）；
  - 去掉末尾连续空行；
  - 每行前缀 `> `（包括空行 → `> `），行尾加一个 `\n`；
  - 空内容/纯空白 → 省略。
- 先清洗正文、再拼引用；引用块后直接正文，不加额外空行。
- **不调** `GET /channels/{channel_id}/messages/{message_id}` 补拉缺失快照：
  入站保持同步、少权限、少超时；代价是快照未下发时看不到引用内容。

示例：

```text
> 上一轮的报错是 timeout
> 在 src/api.mjs:42
帮我看看
```

### 6.5 去重、输出点与 core 调用

```text
handleMessageCreate(d):
  if stopped || !started: return
  if botId == null: log warn once-ish; return      # READY 前防御
  messageId = 非空字符串(d.id); 无效 return
  if seenSet.has(messageId): return
  rememberSeen(messageId)                 # 有界 LRU，1000
  inbound = normalizeInbound(d, { botId, allowedUsers })
  if inbound == null: return
  output = { channelId: inbound.channelId, lastMessageId: inbound.messageId }
  call imi_core_input(inbound.text)       # 恰好一次
```

- `botId` 在 Gateway `READY` 回调中设置；正常协议下 READY 先于所有
  `MESSAGE_CREATE`，所以这个判空只是防御。DM/非 mention 判定也统一在
  botId 就绪后进行，避免“半初始化”状态。
- **输出点在调用 core 之前更新**；核心可能在 input handler 内同步触发
  `send`，此时输出点必须已可见。
- seen LRU：数组 + Set，全局保留最近 1000 个 message id；不持久化。
- 发送本身不移动输出点；没有输出点时 `send` 返回 false。
- core 调用用 `try/catch` 包住；返回 Promise 时挂 `.catch` 记录（不打印正文）。
- 入站路径没有 await/网络请求，`stop` 返回后不会再有 core 调用。

## 7. 出站

### 7.1 队列、顺序与 deadline

- `send(text)`：
  - 未 start、已 stop、无 output → `Promise.resolve(false)`；
  - `text` 不是字符串或 `trim()` 为空 → false；
  - 入队时**快照** `{ channelId, lastMessageId }`，之后输出点移动不影响已排队项；
  - `deadline = now() + sendTimeoutMs`；
  - 创建 item：promise、resolve、AbortController、deadline timer；
  - `queue.push(item)` 后再 `pump()`；push 是同步的，因此入队顺序就是调用顺序。
- per-item deadline timer 到点：记录 "send timed out"、abort controller、
  `settleItem(item, false)`；之后即使网络返回也不会变 true。
- deadline timer 使用 `createRuntime` 注入的 `setTimeout`/`clearTimeout`
  （默认全局实现）；测试用 `FakeScheduler` 确定性推进，不依赖真实等待。
- `settleItem` **幂等**：deadline timer、stop、pump finally 三方都可能 settle，
  第一次生效，后续直接返回；同时清掉 item 的 deadline timer。
- **单消费者 pump（B2 必须按此实现）**：

```text
let pumping = false
let currentItem = null

function pump() {
  if (pumping || stopped) return
  pumping = true
  pumpLoop().catch((error) => log('warn', `send queue failed (${codeOf(error)})`))
}

async function pumpLoop() {
  try {
    while (!stopped && queue.length > 0) {
      const item = queue.shift()
      if (item.settled) continue          // deadline/stop 已 settle，跳过
      currentItem = item
      let ok = false
      try {
        await deliver(item)               // 每个 chunk 前检查 stopped/item.settled
        ok = !stopped && !item.settled
      } catch (error) {
        if (!item.settled && !stopped) log('warn', `send failed (${codeOf(error)})`)
        ok = false
      } finally {
        currentItem = null
        settleItem(item, ok)              // 幂等；正常成功也在这里 settle
      }
    }
  } finally {
    pumping = false
    if (!stopped && queue.length > 0) pump()   // 补泵：消除“退出瞬间入队”的丢唤醒
  }
}
```

- `pumping` 守卫保证同一时刻只有一个 pump 循环；所有 `send` 都只 push，
  不会启动第二个消费者。
- `finally` 的补泵是必须的：若循环在 `queue.length === 0` 判断后、`pumping`
  置回 false 前正好有新 item 入队，`pump()` 会因为 `pumping === true` 直接
  返回；只有循环退出时再检查一次队列，才能保证新 item 不会滞留到 deadline。
- `deliver(item)` 在**每个 chunk 发送前**以及**请求 await 返回后**检查
  `stopped || item.settled`，不满足就抛 stopped/timeout；这样 stop 后不会
  再多发一个分段，也不会把已 abort 的请求当成功。
- `stop` 顺序：`stopped = true` → abort current item → 清空队列并全部
  `settleItem(false)` → 清 deadline timer；pump 的 finally 看到 stopped 后
  不再启动。
- 并发 `send` 的物理气泡顺序 == 调用顺序：入队是同步 push，顺序由 JS
  调用顺序决定；不依赖请求完成顺序。单消费者保证同一逻辑消息的所有分片
  连续发送，不会被其他 `send` 插队。
- 不重放、不重试非 429 失败；失败返回 false，由 core 发固定失败气泡。

### 7.2 分段

- 常量 `DISCORD_TEXT_MAX = 1900`（平台单条上限 2000，留余量）。
- 算法直接复用 `backends/telegram/src/segment.mjs`（把 4000 改为 1900）：
  - `join('') === 原文`，不 trim、不丢字符；
  - 每段 `<= 1900` UTF-16 单元，永远前进；
  - 优先按换行切；最后一行（footer 所在行）放得下时整体保留；
  - 不拆代理对；不把 `\r\n` 拆到两段；
  - 超长单行硬切兜底。
- 一条逻辑消息的多个物理气泡连续发送。

### 7.3 REST 请求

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

- `allowed_mentions.parse: []` 抑制模型输出中的 `@everyone`/`@here`/
  用户/角色 mention；`replied_user: false` 抑制回复 mention。
  每个分片的 body 都必须带这组字段。
- `channel_id` 保持字符串 snowflake，不转 Number。
- `createDiscordApi` 也校验 token 非空/无空白/长度上限（与 config 同规则），
  错误信息不含 token 值。
- `redirect: 'error'`，避免重定向把 Authorization 带到别处。
- 不设置 `tts`/`embeds`/`components`/`files`/`flags`/`poll`/`nonce`。
- `content` 必须非空；分段保证每段非空。
- 每个请求 timeout = `min(connectTimeoutMs, deadline - now())`；外层
  AbortSignal 来自 item controller；超时/abort 归为失败。API 的 timeout
  timer 使用注入的 `setTimeout`/`clearTimeout`，测试可确定性推进。
- API 只负责传输和错误分类，不做重试。

### 7.4 `outboundQuote`

- `none`：不设置 `message_reference`。
- `last-input`：仅**第一条物理气泡**（逻辑消息的第一段）、且快照
  `lastMessageId` 非空时：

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

- `fail_if_not_exists: false`：目标消息被删时退化为普通消息，不报错。
- 后续分段不带引用；README/protocol 明确“引用加在每条逻辑消息的第一条
  物理气泡上”，对应合同“所有出站气泡”的平台落地口径。
- 需要目标频道 `READ_MESSAGE_HISTORY`；失败按普通发送失败处理。

### 7.5 429 与其他错误

API 错误对象包含（不包含 token/body）：

```text
{ code, status?, providerCode?, retryAfterMs?, cause? }
```

- **429（rate limited）**：
  - 每个分片最多重试一次（首次失败 + 一次重试）；
  - 等待时间：body `retry_after`（秒 × 1000）→ 响应头 `Retry-After`
    （秒 × 1000）→ 默认 1000ms；
  - 先用原始等待值检查 `deadline`：若原始等待会超过剩余时间，直接失败
    （不能靠截断掩盖 global 限流的长等待）；
  - 实际等待值再截到上限 10000ms，避免异常大值挂死；
  - 等待期间响应 abort；重试同一分片。
- **401**：记录 `send unauthorized (401); check bot token`，返回 false；
  不关闭 Gateway、不终止 runtime。
- **403**：记录 HTTP 403 + Discord `code`（如 50001/50013），返回 false。
- **404**：记录 `Unknown Channel` 类错误，返回 false。
- **400**：记录 HTTP 400 + Discord `code`（如 50035），返回 false
  （通常说明分段/body 有 bug）。
- **5xx / 网络错误 / 单请求超时**：不盲目重发（避免重复消息），记录后
  false。
- **429 第二次仍失败**：记录并 false。
- JSON 解析失败、响应非对象：按 invalid response 失败。
- 不做 `X-RateLimit-Bucket` 主动预算；首版低频文本足够，遇到 429 再退避。

### 7.6 部分送达与 stop

- 允许部分送达：前几个分片成功、后面失败 → 整条逻辑消息 false；
  已发气泡不撤回、不重发。
- `stop()`：标记 stopped → abort 当前 item → 清空队列并全部
  `settleItem(false)` → 清 deadline timer；`deliver` 在下一个 chunk 前
  看到 stopped 即停止，不会再多发一段。之后的 `send` 立即 false。
- `send` 内部任何异常都转成 false，不向 core 抛。

## 8. 错误与安全

| 场景 | 行为 | 日志 |
|---|---|---|
| 缺 `context.logger` | start 抛固定错误 | 无（logger 不存在） |
| 缺 token/非法配置/非法 URL | start 抛错，插件加载失败 | 可记录键名，不记录值 |
| 网络不可达/DNS/超时 | **start 不失败**；Gateway 后台重连 | 连接错误类别 + 退避 |
| Gateway 4004 | fatal，停止重连；start 仍成功 | "token rejected"（无 token） |
| Gateway 4013/4014 | fatal，停止重连 | intent 配置/`MESSAGE_CONTENT` 提示 |
| READY 缺 `d.user.id` | 不设置 botId；入站防御性丢弃 | warn |
| Gateway 其他断线 | 退避 + RESUME/IDENTIFY | close code + delay |
| 心跳未 ACK（含 op1 触发的心跳） | 关闭并重连 | warn |
| 出站 401 | send false；不关 Gateway | error，检查 token（需重启修正） |
| 出站 403 | send false | warn，HTTP status + provider code |
| 出站 429 | 每分片最多重试一次 | warn，retry_after |
| 出站 5xx/网络/超时 | send false，不重发 | warn |
| 分段/body 400 | send false | warn，HTTP status + provider code |
| logger 调用抛错 | 忽略该次日志 | — |

安全规则：

- token 只从环境变量读取，只存在内存；不写配置/偏好/窗口状态/磁盘。
- 错误信息不回显 token、Authorization、请求/响应 body、消息正文。
- 日志使用 `context.logger`；不退回 `console`。
- `allowedUsers` 是唯一访问控制；生产应显式配置（按 Discord user id）。
- 开始日志可记录 bot id/username；不记录 DM/频道消息内容。
- token 失效不会让 start 失败：它在 Gateway 4004 / REST 401 的后台日志中
  出现；修正后需重启进程。

## 9. 测试计划

### 9.1 测试基础设施

`tests/helpers.mjs`：

- `silentLogger()`：收集 level/args，供断言“日志不含 token/正文”。
- `baseConfig()`：合法配置（测试 token、空 allowedUsers、timeout 小值）。
- `FakeWebSocket`：
  - 记录 `url`/`sent` payload；
  - `addEventListener` 支持 `message`/`close`/`error`；
  - `open()` / `message(obj)` / `messageRaw(string)` / `close(code)` /
    `fail()` 手动驱动；`messageRaw` 可发送 malformed JSON/非对象帧；
  - `readyState` 常量 0/1/2/3。
- `FakeScheduler`：注入 gateway、runtime、api 的 `setTimeout`/`clearTimeout`，
  可手动 `runNext()`/`advance()`，避免真实等待；runtime 的 deadline 和
  api 的请求 timeout 都用它确定性推进。
- `createFakeApi()`：只记录 `createMessage` 调用；可注入错误
  （401/403/429/网络/超时）与 `onSend` 钩子（用于并发交错/补泵测试）；
  `createMessage` 返回递增 message 对象。
- `createFakeGateway()`：`setMessageHandler`/`setReadyHandler`/`start`/`stop`
  记录与计数器；`emitMessage(d)` 触发入站、`emitReady(user)` 模拟 READY；
  `start` 可由测试返回一个 deferred Promise，用于 stop-during-start。
- `createClock()`：`now`/`sleep` 可推进；配合 `FakeScheduler` 覆盖
  deadline/429 等待。
- `dmMessage()`/`guildMessage()`/`replyMessage()` 构造真实形状的
  `MESSAGE_CREATE` 事件（id/channel_id/author/type/mentions/
  referenced_message/guild_id/channel_type）。
- `createFakeFetch()`：给 `api.test.mjs` 用；记录 URL/method/headers/body，
  返回可控 `{ ok, status, headers, json() }`。

**硬约束**：测试不访问网络、不依赖真实 `fetch`/`WebSocket`、不绑定全局
core port；`imi_core_input` 通过 `sendInput` 注入。`index.test.mjs` 只覆盖
无需成功联网的路径（缺 logger/缺 token/非法配置/stop 幂等/未启动 send）；
成功的 start / READY 身份路径由 runtime 层 fake gateway 覆盖。

### 9.2 用例清单

| 文件 | 覆盖 |
|---|---|
| `config.test.mjs` | 默认值；默认 token env；`botTokenEnv` 覆盖；缺 token；空白 token；含空白/控制字符 token 拒绝且错误不含 token；`allowedUsers` 默认空、字符串、去重、number 拒绝、非数字拒绝；`outboundQuote` 两种合法值/非法值；`sendTimeoutMs`/`connectTimeoutMs` 默认/0/负数/非整数；`gatewayUrl` 默认/`ws://` 拒绝/强制 v10&json；`apiBaseUrl` https 校验；未知键忽略；返回对象冻结 |
| `api.test.mjs` | **N1**：`createMessage` 的 URL/method/`Authorization: Bot`/UA/`redirect:'error'`；body 的 `content`/`allowed_mentions`；带 `replyToMessageId` 时的 `message_reference` 形状与 `fail_if_not_exists:false`；429 从 body `retry_after` 与 `Retry-After` header 解析成 `retryAfterMs`；401/403/404/400/5xx 分类与 `providerCode`；网络错误/超时/abort 分类；错误对象（message/序列化）不含 token、不含 body；`createDiscordApi` 缺 token/非法 token 同步抛错 |
| `inbound.test.mjs` | DM 接收；guild mention 接收；guild 未 mention 丢弃；仅回复 bot 未 mention 丢弃；`author.bot`/self/webhook 丢弃；type 21/系统类型丢弃；type 0/19 接收；botId 未就绪丢弃；空/空白/仅 mention 丢弃；纯附件（content 空）丢弃；文字+附件只送文字；guild 剔除 `<@id>`/`<@!id>`；DM 不剔除；其他用户 mention 保留；allowedUsers 允许/拒绝；无 guild_id + channel_type=1/缺失 = DM，=3 丢弃；引用单行/多行/空行/CRLF/末尾空行；引用 1000 UTF-16 截断且不拆代理对；引用 null/缺失/跨频道省略；引用里的 @bot 不剔除 |
| `segment.test.mjs` | 空/短文本；>1900 多段；每段 `<= 1900`；`join('') === 原文`；按换行切；CRLF 不拆；代理对不拆；最后一行受保护；超长单行硬切仍前进；顺序保持 |
| `gateway.test.mjs` | 初始 URL 带 `v=10&encoding=json`；HELLO → 心跳启动 + IDENTIFY intents 37377/properties；HELLO → 有 session/seq 时 RESUME payload；READY 保存 session/resume URL、调用 ready handler、重置退避；RESUMED 生效；心跳 jitter/周期；ACK 缺失触发 close+重连；**服务器 op1 立即回心跳且置 acked=false，不回 ACK 时下一 tick 关闭重连（N4）**；op11 置 ack；op7 重连；op9 `d=true` 保留 session、`d=false` 清空；4004/4013/4014 不重连、只记录；4007/4009 清 session；普通 close 按 `[1,3,5,10,30]s` 退避并只调度一个 timer；`stop` close 1000、清 timer、旧事件被 generation 忽略；`MESSAGE_CREATE` 只转发给 handler；**malformed JSON/非对象帧被吞掉，后续 READY/MESSAGE_CREATE 仍正常（N3）**；handler 抛错不破坏 socket |
| `runtime-lifecycle.test.mjs` | **start 不调用任何网络/API**（fake api 只有 `createMessage`，且未被调用）；fake gateway + `emitReady` 模拟 READY（Gateway 协议本身由 `FakeWebSocket` 在 `gateway.test.mjs` 覆盖）；`start` 在 fake gateway 下 resolve；`gateway.start` 被调用；READY 前 guild mention 不调 core，`emitReady({id})` 后 botId 生效、mention 可入站；READY 缺 id 只记录并保持 botId null；start 失败清理；stop 幂等；stop 后入站不调 core、队列 `send` 全 false；**start-after-stop 抛错**；**stop-during-start**（fake gateway 的 start 用 deferred Promise）start reject 且不标记 started（N6） |
| `runtime-inbound.test.mjs` | `handleMessageCreate` 过滤后 output 先更新再 core；core 恰好一次；重复 message id LRU 丢弃；停/未 start 忽略；botId 未就绪防御丢弃；core 同步抛错/Promise reject 被吞；allowedUsers 生效；输出点随最后有效输入移动；发送不移动输出点 |
| `runtime-send.test.mjs` | 无 output/未 start/已 stop/空文本 → false；单条发送；1900 分段；FIFO 顺序；并发 `Promise.all` 顺序等于调用顺序；同一逻辑消息分片连续；**第一个请求故意延迟、第二个已入队：分片不交错且整体顺序 = 调用顺序**；**pump 退出边界补泵**（fake api 微任务钩子在循环退出瞬间入队，第二条仍被发送，不等 deadline）；**deadline 已 settle 的 item 被 pump 跳过**；`outboundQuote=none` 无引用；`last-input` 仅首条物理气泡带 `message_reference`（校验 `message_id`/`channel_id`/`fail_if_not_exists`）；429 一次重试成功；429 两次失败；429 等待超 deadline 失败；401/403/404/5xx/网络失败 false 且不重发；**用 FakeScheduler 确定性推进 deadline 到点 abort 并 false（N2）**；stop 中断当前发送、当前 item 不再发后续 chunks；send 不抛 |
| `index.test.mjs` | 只导出三个合同函数；缺 logger 精确错误；stop before start 安全且为 no-op（不设置永久 stopped，后续缺 token start 仍能报配置错误）；未启动 send false；缺 token start 失败且不联网；非法配置 start 失败；stop 幂等。start-after-stop 的模块守卫与 runtime 同构，由 `runtime-lifecycle` 覆盖；index 成功 start 需要真实 Gateway，保持不联网原则不新增该用例 |
| `helpers.mjs` | 仅测试辅助，不单独跑用例 |

### 9.3 命令与约束

```sh
node --test backends/discord/tests/*.test.mjs
```

- 本机无 `node_modules` 也能跑；不安装任何依赖。
- 不 import 平台 SDK（Discord 也没有 SDK 依赖）。
- 不访问 Discord；不读取真实 env token；不写磁盘。
- 测试通过注入 `createMessage`/`FakeWebSocket`/`FakeScheduler`/
  `now`/`sleep`/`createFakeFetch` 控制所有时间与网络。
- 日志脱敏断言覆盖：401、4004、429、发送失败、stop，断言 entries 中
  不含测试 token、`Bot `、消息正文/引用正文。

## 10. 集成（由 lead 执行）

1. **注册 backend 短名**：在 `src/backends.mjs` 的 `BACKENDS` 表加：

```js
discord: new URL('../backends/discord/src/index.mjs', import.meta.url),
```

2. **根 README / docs README**：backend 列表/示例增加 `discord` 一行；
   可附 §2.6 的配置示例。由 lead 统一改，实现子 agent 不改根文件。
3. **不需要新增 npm 依赖**：`package.json` 的 `dependencies` 不变；
   `files` 的 `backends/*/src` 通配已覆盖新目录。
4. **Node 版本**：`engines.node >=22`；README 建议写
   **Node >=22.4**（全局 `WebSocket` 稳定）；不需要 `--experimental-websocket`。
5. **Discord Developer Portal**：
   - Bot → Privileged Gateway Intents 开启 **MESSAGE_CONTENT**
     （否则 Gateway 4014）；
   - 邀请权限建议 `68608`：`VIEW_CHANNEL(1024)` +
     `SEND_MESSAGES(2048)` + `READ_MESSAGE_HISTORY(65536)`；
   - 已有 Thread 收发需额外 `SEND_MESSAGES_IN_THREADS(1<<38 =
     274877906944)`；不建 Thread；
   - 不需要 `MENTION_EVERYONE`/`ATTACH_FILES`/`EMBED_LINKS` 等。
6. **测试入口**：仓库 `npm test` 的通配已包含
   `backends/*/tests/*.test.mjs`；新增文件无需改脚本。
7. **文档产物**（后续角色，详见 N13）：
   - `docs/README.md`：用户配置/启动/行为/限制/测试；必须写明：
     - start 不联网校验 token，token 错误在后台日志里以 4004/REST 401 出现，
       修正后需重启；
     - `allowedUsers` 是 Discord **user id**（字符串），不是 username；
     - `outboundQuote:last-input` 只给每条逻辑消息的第一条物理气泡加引用；
     - `gatewayUrl`/`apiBaseUrl` 只填可信私有网关，该 URL 会收到 Bot Token；
     - `channel_type` 是 `MESSAGE_CREATE` 的可选字段，缺失时无法区分
       Group DM 与 DM（生产建议专用测试服务器/白名单）；
     - MESSAGE_CONTENT 隐私、intents 37377、权限 68608/Thread 权限、
       Node >=22.4、1900 分段、429/部分送达、输出点单窗口串线、不持久化；
     - 测试命令 `node --test backends/discord/tests/*.test.mjs`。
   - `docs/protocol.md`：Gateway opcode/close code/REST 字段/权限摘要；
     明确 `channel_type` 可选字段限制与 `outboundQuote` 落地口径。
8. **合同措辞（N8，建议 lead 顺手处理）**：合同 §3 的“按 username 白名单”
   对 Discord 不适用；建议改成“按平台稳定的用户 id（Discord snowflake/
   Telegram user id）”。backend 实现不依赖合同文案变更。

## 11. 调研 openQuestions 的取舍

| # | 问题 | 决定 | 理由 |
|---|---|---|---|
| 1 | start 是否等一次身份校验 | **不**：`start` 不联网，不等 READY、不调 `/users/@me`；botId 从 `READY.d.user.id` 取得 | 合同 §1/§10 要求网络错误后台重试、不阻塞 apply；READY 先于所有 `MESSAGE_CREATE`，无需启动身份 REST；token 错误由后台 4004/REST 401 暴露 |
| 2 | Gateway URL 来源 | **固定常量**，不调 `GET /gateway/bot`；`gatewayUrl` 可选覆盖（可信边界见 §2.5） | 单 shard、启动少一次网络；RESUME 用 READY 的 `resume_gateway_url` |
| 3 | 重连退避 | `[1,3,5,10,30]s` 上限 30s，READY/RESUMED 重置；不做 identify 熔断 | 简单、避免 1s 死循环；配置错误由 4004/4013/4014 致命停止 |
| 4 | 已有 Thread 是否接收 | **接收**：guild_id 存在且 mention bot 即处理；回复到 Thread channel_id | 不建 Thread；文档要求 `SEND_MESSAGES_IN_THREADS`，无权限时 403 → send false |
| 5 | Group DM | `channel_type === 3` **忽略**；字段缺失时按 DM 处理并文档化 | 不额外 `GET /channels`，保持入站同步；字段可选性的风险写入 README/protocol |
| 6 | `outboundQuote` 范围 | 支持 `none` 与 `last-input`；后者只给每条逻辑消息的第一条物理气泡加引用 | 与 Telegram 对齐，成本低；合同“所有出站气泡”按“每条回复第一条气泡”落地 |
| 7 | 引用截断长度 | **1000 UTF-16**，只取 `content`，不带作者 | 防止 prompt 膨胀；代理对安全；不带 username 避免伪造 |
| 8 | 引用快照缺失是否补拉 | **不补拉**，缺失即省略 | 入站保持同步、少权限、少超时；代价可接受 |
| 9 | 去重容量 | 全局内存 LRU **1000** 个 message id；不分桶、不持久化 | 单 bot 文本量足够；重启新 session 不重放旧消息 |
| 10 | `allowedUsers` 是否接受 number | **拒绝 number**，只接受字符串 user id | snowflake 超过安全整数；避免“看起来配了但不匹配”；按 user id 不是 username |
| 11 | 默认超时 | `sendTimeoutMs=30000`、`connectTimeoutMs=15000`；单请求 `min(connectTimeoutMs, remaining)` | `connectTimeoutMs` 现在只表示 REST 请求 timeout（start 无网络）；多分片+429 可能不够 30s，属可接受失败；README 建议聚合输出 |
| 12 | Gateway 未 ready 时能否 REST 发送 | **允许**：只要 output point 存在就发送 | REST 与 Gateway 独立；start 不等 READY |
| 13 | 发送 401 是否致命 | **不致命**：记录并 false，不关 Gateway | 一次发送失败不应瘫痪入站/整个进程 |
| 14 | User-Agent | 固定 `dsh-imi-discord/0.1` | 不动态读 package.json，避免打包耦合 |
| 15 | 4004/4013/4014 是否停止重连 | **完全停止重连**（fatal），只记录 | 避免刷日志/消耗 identify 限额；需重启/换 token 恢复 |
| 16 | token 是否严格三段正则 | **不**：只做非空/长度/无空白 | 避免误杀 Discord 未来 token 形态；有效性交给 Gateway 4004/REST 401 |

## 12. 风险与限制

1. **MESSAGE_CONTENT 隐私**：开启特权 intent 后 bot 能看到其可见频道所有
   消息正文，即使 backend 只保留 @bot 的消息。README 必须建议使用专用频道。
2. **start 不联网校验 token/网络（B1）**：token 无效、网络不可达都不会让插件
   apply 失败；它们出现在 Gateway 4004 / REST 401 / 重连日志里，修正后需
   重启。README 必须写明这一行为，避免用户误以为“启动成功 = 登录成功”。
3. **4014/4013**：忘记开启 `MESSAGE_CONTENT` 或 intent 配置错误会导致
   Gateway 直接关闭；本设计记录后停止重连，用户需改 Developer Portal 后重启。
4. **429/限流**：多分片长回复可能连续 429；每分片只重试一次，极端情况
   false。建议通过 `outputIntervalSec`/`/output-interval` 聚合输出。
5. **identify 1000 次/24h**：正常断线走 RESUME，不消耗 identify；但长期
   异常仍可能触限；本设计用 30s 上限退避，不做持久化 session。
6. **部分送达**：分段消息可能前几段成功、后面失败；返回 false 后用户端
   可能看到半条消息，合同允许。
7. **Thread 权限**：已有 Thread 收发需要 `SEND_MESSAGES_IN_THREADS`；
   否则 403 → send false。
8. **Group DM 识别**：`channel_type` 字段缺失时无法区分 Group DM 与 DM；
   本设计按 DM 处理，属首版已知限制。
9. **消息内容可能被 Discord 清洗**：平台可能移除非法 Unicode/影响格式的
   字符；分段和发送后不保证逐字节一致。
10. **代理**：Node 内置 `fetch`/`WebSocket` 不自动读所有代理环境变量；
    需要代理的部署自行处理，首版不内建。
11. **输出点移动**：单窗口模型下，异步输出可能发到后来移动过的聊天框；
    合同接受的取舍。
12. **不重放**：send 失败不重试（429 除外），core 发固定失败气泡；不复原
    已发送分片。
13. **自定义 URL 的 token 外发面（N7）**：`gatewayUrl`/`apiBaseUrl` 指向
    可信私有网关时，Bot Token 会发送到该主机；README 必须警告，默认保持
    官方端点。
14. **pump 退出竞态**：若实现漏掉 `finally` 补泵，并发 `send` 可能滞留到
    deadline；设计已固定结构，代码评审/测试必须覆盖（B2）。

## 13. 验收清单

- [ ] `backends/discord/src/index.mjs` 只导出三个合同函数，只相对 import
      `../../../src/port.mjs`。
- [ ] 缺 logger 抛固定错误；缺 token/非法配置/非法 URL start 抛错；
      **网络错误不导致 start 失败**。
- [ ] `start` 不联网、不等待 READY；botId 来自 `READY.d.user.id`；
      `stop` 幂等，返回后不再调用 core，未完成 `send` 为 false；
      start-after-stop / stop-during-start 有守卫和测试。
- [ ] Gateway intents = 37377；心跳 jitter/ACK（含 op1 触发心跳置
      acked=false）；RESUME；4004/4013/4014 致命停止重连；其他断线退避重连；
      malformed JSON/非对象帧被吞掉。
- [ ] DM 全收；guild 仅真实 mention；`author.bot`/webhook/系统 type/空正文/
      纯附件/Group DM 丢弃；READY 前 botId 为空时防御丢弃。
- [ ] 引用每行 `> `、1000 UTF-16 截断、缺失省略；输出点先更新再调 core。
- [ ] 出站 pump 有 `pumping` 守卫、finally 补泵、settled 跳过、分片前检查
      stopped/settled；FIFO、并发保序、1900 无损分段；`allowed_mentions` 固定；
      `last-input` 仅首条物理气泡引用；429 每分片最多一次并受 deadline 约束。
- [ ] token 不出现在日志/错误；401/403/429 分类记录；send 失败返回 false。
- [ ] `api.test.mjs` 覆盖 header/body/429/错误分类；runtime deadline 用
      FakeScheduler 确定性测试。
- [ ] `node --test backends/discord/tests/*.test.mjs` 离线通过。
- [ ] lead 已在 `src/backends.mjs` 注册 `discord`；根 README/docs README
      增加说明；未新增依赖。
