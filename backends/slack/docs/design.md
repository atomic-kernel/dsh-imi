# Slack backend 方案设计

> 阶段：第 2 阶段（方案设计）。
> 输入：
> - 调研：[analysis.md](analysis.md)
> - 合同：[docs/design/backend-contract.md](../../../docs/design/backend-contract.md)
> - 模板：[backends/telegram](../../telegram/docs/README.md)
> - 参考实现：`xmanrui/dsh-im` 的 `src/channels/slack/`（只读核对）
>
> 本文只定方案、模块边界、行为与测试口径，不写实现代码。实现阶段按本文写
> `src/*.mjs`、`tests/*.test.mjs`，之后补 `README.md`、`protocol.md`。
>
> **修订记录**：第 3 阶段评审（[design-review.md](design-review.md)）后修订
> B1（start 后台连接）、B2（DM 保留 mention）及 N1/N2/N5/N6/N7/N9；其余方案不变。
>
> **结论摘要**：Slack 首版 = 单 bot、单 workspace、单 Socket Mode 连接 + Web API
> 直连；纯文本 DM 与频道 `@bot`；输出点 `{channelId, threadTs}`；4000 UTF-16
> 保序分段；FIFO 单消费者发送；`start` 只做本地配置/凭据形状校验并启动后台连接
> 循环后立即返回，连接/握手网络失败按 `1/3/5/10/30s` 后台重试，鉴权失败记录并
> 停止重试；内存去重，不落盘；零新增依赖。

## 0. 结论速览

```text
backend 短名:   slack
协议模式:       Socket Mode（WSS）+ Slack Web API（HTTPS），不引 SDK
Bot 凭据:       xoxb- Bot Token + xapp- App Token，均只从 env 读
入站:           message(channel_type=im) + app_mention
出站:           chat.postMessage(channel, text, thread_ts?, mrkdwn:false, ...)
输出点:         { channelId, threadTs }
去重:           event_id 内存 LRU（1000），不落盘
分段:           4000 UTF-16 单元，无损、不拆代理对/CRLF、尽量按行
发送顺序:       内部 FIFO，单消费者；并发调用按调用顺序落气泡
启动:          配置/凭据形状错误直接抛；start 启动后台连接循环后立即返回（ready=false）
连接重试:      网络/握手/5xx/429 按 1/3/5/10/30s 退避；鉴权失败记录并停止重试
运行期断线:    同一连接循环继续重连；不重放、不补拉
停止:          关 socket、清队列、abort 在途请求；未完成 send=false
依赖:          无新增依赖；Node >=22 内置 fetch/WebSocket
```

## 1. 目标与非目标

### 1.1 目标

1. 实现 backend 合同的三个导出：`imi_backend_start`、`imi_backend_stop`、
   `imi_backend_send`，且 `index.mjs` 不导出这三个生产接口之外的东西。
2. 一个进程只服务一个 Slack bot / 一个 workspace / 一条 Socket Mode 连接；
   只处理文本，不实现 DSH 会话、命令、审批/问卷语义。
3. 入站只放行两类：私聊 bot 的 `message`（`channel_type === 'im'`）与频道里
   **真正 @bot** 的 `app_mention`；不订阅全频道消息。
4. 入站清洗：HTML 实体解码；群聊 `app_mention` 剔除 `<@BOTID>` /
   `<@BOTID|name>`，DM 保留 mention 原文；空正文丢弃；
   `allowedUsers` 按 Slack member ID 过滤；一条用户气泡只调用一次
   `imi_core_input(text)`。
5. 出站：FIFO 单消费者，按调用顺序发送；一条逻辑消息按 4000 UTF-16 单元
   无损分段，分段连续；所有分段带同一输出点的 `thread_ts`。
6. 生命周期：`start` 只做 logger/配置/凭据形状校验，随后启动后台连接循环并
   立即返回（`ready=false`）；循环依次 `auth.test` → `apps.connections.open` →
   WebSocket `hello`，网络/超时/5xx/429 按固定退避重试；鉴权失败记录并停止重试。
   `stop` 幂等，取消连接循环，返回后不再调用 core，未完成 `send` 以 `false` 结束。
7. 零新增依赖、测试全部离线：fake `fetch` / fake WebSocket / fake API，
   不访问 Slack、不安装 SDK、不绑定全局 core 端口。

### 1.2 非目标

- **纯文本**：不做 Markdown → Slack mrkdwn / Block Kit 的渲染转换。
- **不做 streaming**：不使用 `chat.startStream` / `chat.appendStream` /
  `chat.stopStream`。
- **不做 Block Kit / 交互**：不发 `blocks`、按钮、select、modal；不处理
  `block_actions`、`view_submission`、slash command 业务；只按 Socket Mode
  协议 ack 事件 envelope。
- **不做文件/媒体**：不下载、不上传、不发附件；`file_share` 只取文字。
- **不做多连接 / 多 workspace / 多 bot / OAuth 安装 / token rotation**：
  一条 Socket Mode 连接，一个 bot token 对应一个安装。
- **不做引用块**：不调用 `conversations.history` / `conversations.replies`
  拉 thread 根，不拼 `> ` 引用；首版不申请 `channels:history` /
  `groups:history`。
- **不做重放/补拉/持久化**：不保存 cursor、event_id、输出点或 token 到磁盘；
  断线期间漏掉的已 ack 事件不补。
- **不做 HTTP Events API**：不暴露公网、不处理 `url_verification` / 验签。
- **不做 DSH 语义**：会话、命令、审批、问卷、preset、窗口状态全部由 core 负责。

### 1.3 验收口径

- `node --test backends/slack/tests/*.test.mjs` 在本机、无网络、无
  `node_modules` 下通过。
- `start` 在配置/凭据形状合法后快速返回；Slack 网络/握手暂时失败不会让插件
  加载失败；本地配置/凭据形状错误仍会让 `start` 抛错。
- 生产路径不 import 任何 DSH/cordis 包，只相对 import `../../../src/port.mjs`。
- 不打印、不写盘任何 token；配置/凭据错误只出现环境变量名，启动/API 错误不出现 token。
- 需要 lead 的只有注册项和文档行，无 `package.json` 依赖变更。

## 2. 总体方案

### 2.1 接入形态

```text
dsh-imi core
   │  imi_backend_start / send / stop
   ▼
backends/slack/src/index.mjs（装配）
   │
   ├─ config.mjs     配置 + 凭据校验（纯函数）
   ├─ api.mjs        auth.test / apps.connections.open / chat.postMessage
   ├─ runtime.mjs    Socket Mode、连接循环、过滤、输出点、FIFO、stop
   ├─ inbound.mjs    event_callback → 一条文本或 null（纯函数）
   └─ segment.mjs    出站纯文本预处理 + 4000 分段（纯函数）
```

- 入站走 **Socket Mode**：后台连接循环用 app token 调 `apps.connections.open`
  拿临时 WSS URL；连上后 Slack 先发 `hello`；之后每个 `events_api`
  envelope 都先用 `envelope_id` ack，再处理 `event_callback`。
- 出站走 **Web API**：`chat.postMessage`，不用 socket 发消息；socket 断开
  不影响发送队列走 HTTPS。
- 不引入 `@slack/bolt` / `@slack/socket-mode` / `@slack/web-api`；Socket Mode
  协议本身只有 hello / ack / disconnect 三件小事，直接实现更少依赖、可离线测试。

### 2.2 数据流

```text
Slack ──WSS envelope──► runtime
  parse JSON
  → ack({envelope_id})（有则先 ack，不 await）
  → event_callback?
  → event_id LRU 去重
  → normalizeInbound（事件类型/字段/bot/自己/allowedUsers/正文）
  → output = { channelId, threadTs }（先更新）
  → void imi_core_input(text)

core ──imi_backend_send(text)──► runtime
  → 同步取 output 快照、入 FIFO、返回 Promise<boolean>
  → 单消费者：sanitizeOutboundText → segmentText(4000)
  → chat.postMessage({channel,text,thread_ts,mrkdwn:false,...})
  → 全部成功 true；任一失败/超时/stop false
```

### 2.3 与 backend 合同逐项映射

| 合同条目（backend-contract.md） | Slack 首版实现 |
|---|---|
| 三个导出（§1） | `index.mjs` 只导出 `imi_backend_start/stop/send` |
| `start` 先校验 `context.logger`（§1） | 缺失抛 `Error('imi_backend_start: missing context.logger')` |
| `start` 配置错误直接抛（§1） | 缺 token、token 形状、`allowedUsers`、超时、base URL 直接抛 |
| `start` 登录失败按自己策略重试（§1、§10） | 配置/凭据形状错误抛；`auth.test`/`apps.connections.open`/`hello` 的网络/超时/5xx/429 在后台循环按 `1/3/5/10/30s` 重试，`start` 立即返回（`ready=false`）；`invalid_auth`/`token_revoked` 等鉴权失败记录 error 后停止重试（见 §11） |
| `stop` 幂等、停连接/队列（§1） | 关 socket、取消连接循环、清 FIFO、abort 在途请求；未完成 `send=false` |
| `send` 返回 `Promise<boolean>`（§1） | 未启动/已停/无输出点/空文本 → `false`；失败不抛 |
| 并发安全、物理顺序=调用顺序（§6） | 同步入 FIFO + 单消费者；逻辑消息分段不被插队 |
| 一次用户气泡一次 core 输入（§3） | `normalizeInbound` 返回单条文本；只 `void imi_core_input(text)` 一次 |
| 私聊 bot（§3） | `message` + `channel_type === 'im'` |
| 群里真正 @bot（§3） | `app_mention` 事件类型；不在正文里二次猜 `@` |
| `allowedUsers`（§3、§7） | Slack member ID（`event.user`）；空数组=不限制 |
| 剔除 `@bot`（§3） | 仅群聊 `app_mention` 剔除 `<@BOTID>` / `<@BOTID\|name>`；DM 只 HTML 解码 + trim，保留 mention 原文 |
| 引用拼装（§4） | 首版不做；Slack 事件无被引用消息快照（§11） |
| 输出点（§5） | `{channelId, threadTs}`，core 调用前更新，不持久化 |
| 分段（§6） | 4000 UTF-16；join=清洗后原文；不拆代理对/CRLF；尽量按行 |
| 失败（§6） | 429 在 deadline 内最多重试一次；其它错误 false；可能部分已发 |
| 出站引用（§6） | 不做 `outboundQuote`；`thread_ts` 已表达回复关系 |
| 运行态（§8） | socket、bot 身份、输出点、FIFO、event_id LRU；全内存 |
| 日志（§10） | `context.logger`，前缀 `[dsh-imi:backend:slack]`，不打印 token/正文 |

### 2.4 备选方案与否决理由

| 备选 | 否决理由 |
|---|---|
| 官方 SDK（Bolt/Socket Mode/Web API） | 需要新增依赖、无法在当前无 `node_modules` 环境测试；首版只用 3 个 API 方法，直接实现更小 |
| HTTP Events API + 公网回调 | 需要公网 URL、HTTPS、验签、challenge；Socket Mode 无公网依赖 |
| 启动同步等待 auth/open/hello | 合同 §1/§10：start 返回只保证“已开始”，网络错误后台重试；同步等待会让插件加载受 Slack 可用性影响 |
| 38000 字符分段 | Slack 客户端可能再拆成 ~4000 的物理消息，footer/顺序难以逐条断言；官方建议 4000 |
| Block Kit / mrkdwn 渲染 | 首版纯文本，避免模型输出与 Slack markup 的转义/误 mention 问题 |
| 每频道主动限流预算 | 逻辑复杂；正常量级靠 429 + `Retry-After` 重试一次即可 |
| 持久化 event_id / cursor / 输出点 | Socket Mode 无 cursor；首版接受进程重启后去重为空；合同不要求持久化 |
| 多连接 / 主动连接刷新 | 单进程单 bot 一条连接足够；多连接会让 payload 落入任意连接，增加状态 |
| 引用块（拉 thread 根） | 需额外 history scope 与 API 调用；Slack 事件不携带引用快照，首版只送正文 |

### 2.5 运行态与无状态边界

- 只在内存保存：socket、握手状态、bot 身份、输出点、FIFO、event_id LRU。
- 不写配置文件、不写状态文件、不建目录、不缓存 token。
- 进程重启 = 输出点为空、去重为空、队列为空；等第一条有效输入。
- core 看不到任何 Slack message id、sender、channel、thread 或 socket 状态。

## 3. 配置

### 3.1 配置表

`config` 是插件 YAML 的扁平对象；backend 只读下面这些键，其他键忽略。
两个 Token **没有** YAML 键，只能从环境变量读取；表中 `botTokenEnv` /
`appTokenEnv` 的值就是环境变量名。

| 键 | 默认值 | 环境变量 | 校验规则 / 语义 |
|---|---|---|---|
| `botTokenEnv` | `DSH_IMI_SLACK_BOT_TOKEN` | 该键的值（默认即此名） | 非空字符串；从 `env[值]` 读 Bot Token；缺失或 token 不匹配 `^xoxb-[A-Za-z0-9-]{16,}$` → `start` 抛错 |
| `appTokenEnv` | `DSH_IMI_SLACK_APP_TOKEN` | 该键的值（默认即此名） | 非空字符串；从 `env[值]` 读 App Token；缺失或 token 不匹配 `^xapp-[A-Za-z0-9-]{16,}$` → `start` 抛错 |
| `allowedUsers` | `[]` | — | 数组，元素必须是 Slack member ID 字符串；trim 后转大写，匹配 `^[A-Z][A-Z0-9]{4,30}$`（大小写不敏感），去重并保持顺序；空数组=不限制；非数组/非法元素直接抛 |
| `sendTimeoutMs` | `30000` | — | 安全整数且 > 0；一条逻辑消息从 `send` 调用到完成的 deadline（含排队、所有分段、429 等待） |
| `connectTimeoutMs` | `15000` | — | 安全整数且 > 0；一次启动/重连握手预算（启动覆盖 `auth.test` + `apps.connections.open` + `hello`；重连覆盖 open + hello） |
| `apiBaseUrl` | `https://slack.com/api/` | — | 可选；必须是 HTTPS 绝对 URL，不带 username/password，去掉 query/hash，path 补尾 `/`；默认官方 API |

补充：

- `backend` 是 core 的选择键，不是 Slack backend 配置；这里不读取。
- `allowedUsers` 用 **Slack member ID**（事件里的 `event.user`，通常 `U…`/`W…`），
  不是 username、email、显示名；member ID 是 workspace 级稳定标识，事件里没有
  稳定 username，因此也不做 `users.info` 查询。配置值 trim 后转大写比较并去重。
- `apiBaseUrl` 只给可信的私有网关/测试用；token 会以 `Authorization` 头发往
  该 origin。默认官方地址不需要改。
- 所有配置对象及其 `allowedUsers` 数组 `Object.freeze`，防止运行中误改。
- 只有键缺失 / `undefined` 使用默认值；显式 `null` 一律视为非法配置。
  特别是 YAML `allowedUsers:`（null）不能静默变成空数组（空数组 = 不限制），
  必须报错，避免绕过白名单。
- 未知键忽略；即使误写了 `outboundQuote`、`stateFile`、`token` 也不生效。
- 所有校验在 `parseBackendConfig` 内完成，**在创建 API / 联网之前**；失败即
  `start` 抛错，插件加载失败。
- 这里只校验“存在 + 形状”；token 被 revoke、缺 scope、Socket Mode 未开启等运行时
  鉴权失败发生在后台连接循环，记录 error 后停止重试，不阻塞插件 apply。

### 3.2 凭据读取与错误信息

- 只从 `env[botTokenEnv]` / `env[appTokenEnv]` 读取；不读 YAML、不读文件、
  不读 DSH 偏好。
- token 先 `trim()`；为空、形状不符都抛错。形状校验是本地启发式，
  不是安全边界；Slack 未来改格式时更新常量即可。
- **任何错误信息不回显 token 的值**，只出现环境变量名。
- 允许测试注入 `{ env }`，生产默认 `process.env`。

建议错误文案（实现可微调措辞，但不得带 token 值）：

```text
dsh-imi slack: missing bot token in env "DSH_IMI_SLACK_BOT_TOKEN"
dsh-imi slack: invalid bot token in env "DSH_IMI_SLACK_BOT_TOKEN"
dsh-imi slack: missing app token in env "DSH_IMI_SLACK_APP_TOKEN"
dsh-imi slack: invalid app token in env "DSH_IMI_SLACK_APP_TOKEN"
dsh-imi slack: invalid config "botTokenEnv": expected a non-empty string
dsh-imi slack: invalid config "allowedUsers": expected an array of Slack member ids
dsh-imi slack: invalid config "sendTimeoutMs": expected a positive integer (milliseconds)
dsh-imi slack: invalid config "connectTimeoutMs": expected a positive integer (milliseconds)
dsh-imi slack: invalid config "apiBaseUrl": expected an HTTPS URL
```

### 3.3 YAML 示例

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: slack
    # Slack backend 独有配置
    botTokenEnv: DSH_IMI_SLACK_BOT_TOKEN
    appTokenEnv: DSH_IMI_SLACK_APP_TOKEN
    allowedUsers: []        # Slack member ID 列表（U… / W…）；空 = 不限制
    sendTimeoutMs: 30000
    connectTimeoutMs: 15000
    # apiBaseUrl: https://slack.com/api/   # 可选；默认官方
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    # 建议：减少一个回合的气泡数，降低撞 Slack 1 条/秒/频道限流的概率
    outputIntervalSec: 0
```

```sh
export DSH_IMI_SLACK_BOT_TOKEN='xoxb-...'
export DSH_IMI_SLACK_APP_TOKEN='xapp-...'
dsh --profile dsh-imi-slack
```

### 3.4 明确不引入的配置

- **`outboundQuote`**：不做。`thread_ts` 已经表达回复关系；Slack 事件没有
  可靠的引用快照。若未来做引用，另立设计并加 history scope。
- **`stateFile` / 任何持久化路径**：不做；LRU、输出点全内存。
- **`sendLimitPerMinute` / 主动限流预算**：不做；429 重试一次。
- **`baseUrl` / `slackApiBaseUrl` 别名**：只用 `apiBaseUrl`，避免同义键。
- **`token` / `botToken` / `appToken`**：不接受 YAML 明文凭据。
- **`maxConnections` / `workspaceId` / `teamId`**：单 bot/单 workspace，不需要。

## 4. 文件与模块

### 4.1 模块总表

| 文件 | 职责 | 对外/注入 |
|---|---|---|
| `src/index.mjs` | 装配、生命周期入口、三个合同导出 | 导入 core port；只导出三个函数 |
| `src/config.mjs` | 配置默认值、env 读取、token/白名单/超时/base URL 校验 | `parseBackendConfig(raw, { env })`；默认常量 |
| `src/api.mjs` | Slack Web API 传输层（3 个方法） | `createSlackApi({ botToken, appToken, apiBaseUrl, fetchImpl })` |
| `src/runtime.mjs` | Socket Mode、后台连接循环、ack、去重、入站过滤调用、输出点、FIFO、stop | `createRuntime({ config, logger, sendInput, api, createWebSocket, now, sleep, setTimer, clearTimer })` |
| `src/inbound.mjs` | 纯函数：事件归一化/过滤/正文清洗/输出点字段 | `normalizeInbound`、`decodeSlackText`、`stripBotMention` |
| `src/segment.mjs` | 纯函数：出站纯文本预处理 + 4000 分段 | `sanitizeOutboundText`、`segmentText`、`SLACK_TEXT_MAX` |

不建 `state.mjs`、`queue.mjs`、`socket.mjs`、`login/`、`controller/` 等额外层：
Slack 首版状态很小，全部放 `runtime.mjs` 的闭包里即可；避免过度分层。

### 4.2 `index.mjs`

```js
export async function imi_backend_start(config, context)
export async function imi_backend_stop()
export async function imi_backend_send(text)
```

行为：

1. `start` 第一行取 `const logger = context?.logger`；缺失立即抛
   `Error('imi_backend_start: missing context.logger')`。
2. 若已有 `runtime` 或正在 `starting`，抛 `dsh-imi slack: backend already started`。
3. `parseBackendConfig(config)`；失败在联网前抛出。
4. `createSlackApi({ botToken, appToken, apiBaseUrl, fetchImpl: fetch })`。
5. `createRuntime({ config: parsed, logger, sendInput: imi_core_input, api })`。
6. 先 `runtime = next`，再 `await next.start()`：`start` 只启动后台连接循环并
   快速返回；先赋值可让 `stop` 在 `start` 尚未返回时取消（N6）。
7. `start` 抛错只应是编程/生命周期错误（配置/凭据形状错误已在第 3 步抛出；
   网络/鉴权失败在后台连接循环，不在 `start` 抛）：
   - 若 `runtime === next`：清空 runtime，`await next.stop()`，再抛出；
   - 若 `stop` 已先接管（`runtime` 不再指向 `next`）：清理后不再抛，避免
     stop 竞态把已取消的错误冒给插件加载。
   `finally` 清 `starting`。
8. `stop`：先把模块级 `runtime = null`，再 `await current.stop()`；重复调用
   safe。`runtime` 为 null 时直接返回。若 `start` 仍在进行，`current.stop()`
   会取消后台连接循环；`start` 返回后不会重新赋值。
9. `send`：`runtime` 为 null 返回 `false`，否则 `return runtime.send(text)`。

只导出以上三个函数；常量/内部工厂从各自模块导出，供测试直接 import。
`imi_core_input` 从 `../../../src/port.mjs` 相对导入，调用方用 `void`
不等待。

### 4.3 `config.mjs`

导出：

```js
export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_SLACK_BOT_TOKEN'
export const DEFAULT_APP_TOKEN_ENV = 'DSH_IMI_SLACK_APP_TOKEN'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

export function parseBackendConfig(raw, { env = process.env } = {})
```

返回冻结对象：

```js
{
  botToken,        // 不回显、不落盘
  appToken,
  botTokenEnv,     // 实际使用的 env 名
  appTokenEnv,
  allowedUsers,    // 大写、去重、冻结
  sendTimeoutMs,
  connectTimeoutMs,
  apiBaseUrl,
}
```

校验顺序：`raw` 是对象 → bot token（env 名、存在、形状）→ app token（同上）
→ `allowedUsers` → 两个超时 → `apiBaseUrl`。任一失败抛 Error；错误消息只带
键名/环境变量名，不带值。`apiBaseUrl` 的规范化复用 `api.mjs` 的纯函数
`normalizeApiBaseUrl`，避免两份 URL 规则。

### 4.4 `api.mjs`

传输层，不做日志、不碰文件、不知道 DSH。导出：

```js
export const DEFAULT_API_BASE_URL = 'https://slack.com/api/'
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export class SlackApiError extends Error {
  // code: ABORTED | TIMEOUT | NETWORK_ERROR | INVALID_RESPONSE
  //       | RATE_LIMITED | API_ERROR
  // status?, providerCode?, retryAfter?
}

export function normalizeApiBaseUrl(value)

export function createSlackApi({
  botToken,
  appToken,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = fetch,
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
})
```

返回对象的方法：

| 方法 | Token | 请求 | 返回 |
|---|---|---|---|
| `authTest({ signal, timeoutMs })` | bot | `POST /auth.test`，JSON `{}` | Slack 响应对象（`ok:true`） |
| `openConnection({ signal, timeoutMs })` | app | `POST /apps.connections.open`，空 body | 校验过 `wss:` 的 URL 字符串 |
| `postMessage({ channelId, text, threadTs, signal, timeoutMs })` | bot | `POST /chat.postMessage`，JSON | Slack 响应对象（调用方忽略） |

`authTest` 额外返回 `oauthScopes`（来自响应头 `x-oauth-scopes`；缺失为
`null`），供 runtime 做可选 scope 预检（N3）；不改变 Slack body 的字段。

请求规则：

- URL 用 `new URL(method, apiBaseUrl)`；`apiBaseUrl` 必须已补尾 `/`。
- 头：`authorization: Bearer <token>`；`auth.test` / `chat.postMessage` 用
  `content-type: application/json;charset=utf-8`；`apps.connections.open` 用
  `application/x-www-form-urlencoded;charset=utf-8` 的空 body（参考实现同）。
- `redirect: 'error'`，拒绝跟随重定向，避免 token 被带到别的 origin。
- 用 `AbortController` 把调用方 `signal` 和 `timeoutMs` 合成一个请求信号；
  调用方 abort → `ABORTED`，本地超时 → `TIMEOUT`；`timeoutMs` 默认 15s。
- **先看 HTTP status**：`429` 不依赖 body JSON，直接按 `retry-after` 头构造
  `RATE_LIMITED`（缺失/非法回退 1s）；body 能解析就尽量取 `error` 供日志，
  非 JSON 也不影响重试（N2）。
- 非 429：解析 JSON；无法解析 → `INVALID_RESPONSE`。
- 成功条件：HTTP `ok` 且 body `ok === true`。
- HTTP 200 且 body `error === 'ratelimited'` / `'rate_limited'` → `RATE_LIMITED`；
  `retryAfter` 同样取 `retry-after` 头（缺失/非法/空白回退 1s），不在这里重试。
- 其它 `ok !== true` → `API_ERROR`，`providerCode = body.error`（截断到 100
  字符），`status` 保留 HTTP 状态；错误消息形如
  `slack auth.test failed (HTTP 200): invalid_auth`。
- 错误消息/属性不包含 Authorization、请求体、完整 URL、token；不打印响应体。
- `postMessage` 的 `text` 必须非空字符串、`channelId` 必须非空；
  `threadTs` 为空/`null` 时不发送该字段。API 不负责分段、不负责转义。

### 4.5 `runtime.mjs`

核心运行时。导出：

```js
export const RECONNECT_DELAYS_MS = Object.freeze([1000, 3000, 5000, 10000, 30000])
export const MAX_SEEN_EVENT_IDS = 1000

export function createRuntime({
  config,
  logger,
  sendInput,
  api,
  createWebSocket = (url) => new WebSocket(url),
  now = () => Date.now(),
  sleep = defaultSleep,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
})
```

返回 `{ start, stop, send }`。校验依赖：`config` 对象、`logger`、`sendInput`
函数、`api.authTest/openConnection/postMessage` 函数、`createWebSocket` 函数。
`start` 只启动后台连接循环并返回；`ready` 初始为 false，`hello` 后才为 true。

闭包内状态：

```js
{
  started, stopped, ready,
  socket, socketGeneration,
  botUserId, botId, teamId, appId,   // hello 可选
  output,                             // null | { channelId, threadTs }
  seenIds, seenOrder,                 // event_id LRU，容量 1000
  queue, pumping, currentItem,
  connectionController, connectionLoop,
  connectionAttempt,                  // 下一条退避的索引
  linkDisabled,                       // disconnect.reason=link_disabled
}
```

职责：

- 后台连接循环：auth → open → hello，失败退避；鉴权失败停止重试。
- Socket Mode 帧处理、ack、去重、调用 `normalizeInbound`。
- 在 core 调用前更新 `output`。
- FIFO 发送队列、分段、deadline、429 重试一次、失败 false。
- `stop` 取消连接循环、关 socket、清队列。

细节见第 5、6、7 节。

### 4.6 `inbound.mjs`

纯函数，无 logger、无 config、无 runtime 状态。导出：

```js
export function decodeSlackText(text)        // string -> string
export function stripBotMention(text, botUserId) // string -> string
export function normalizeInbound(payload, { botUserId, allowedUsers = [] })
```

`normalizeInbound` 成功返回：

```js
{
  eventId,      // payload.event_id，已 trim
  senderId,     // event.user
  channelId,    // event.channel
  threadTs,     // string | null
  text,         // 清洗后的正文
  direct,       // true = DM；false = app_mention
}
```

失败返回 `null`。过滤顺序见 §6.2；`allowedUsers` 假设已由 config 规范化为
大写数组；比较时把 `senderId` 转大写。`direct=true`（DM）只解码 + trim，
不剔除 mention；`direct=false`（`app_mention`）才剔除 `<@BOTID>`。

### 4.7 `segment.mjs`

纯函数，无网络、无状态。导出：

```js
export const SLACK_TEXT_MAX = 4000

export function sanitizeOutboundText(text)     // Slack 控制序列字面化
export function segmentText(text, max = SLACK_TEXT_MAX) // string[]；join === text
```

- `sanitizeOutboundText` 只处理 Slack 控制序列，不做 Markdown/HTML 转换；
  在分段**之前**对完整逻辑消息执行，避免 mention token 被切到两个 chunk。
- `segmentText` 对传入字符串无损分段；算法与 Telegram `segment.mjs` 相同，
  但常量是 4000，且不跨 backend import（复制这个小算法即可，避免耦合）。
- `segmentText('')` 返回 `[]`；`max` 非正整数抛错；每段长度 ≤ max；不拆
  代理对/CRLF；尽量在换行处切；最后一行（footer）在放得下时整体保留。

### 4.8 依赖方向

```text
index.mjs
  ├─► config.mjs ──► api.mjs（仅 DEFAULT_API_BASE_URL / normalizeApiBaseUrl）
  ├─► api.mjs
  ├─► runtime.mjs ──► inbound.mjs
  │                └► segment.mjs
  └─► ../../../src/port.mjs

api.mjs / inbound.mjs / segment.mjs：不 import 其他 backend 模块
runtime.mjs：不 import config（配置已解析后传入）
```

无循环依赖；`api.mjs` 不 import config；`config.mjs` 不 import runtime。

### 4.9 测试注入点

| 注入点 | 生产默认 | 测试用途 |
|---|---|---|
| `context.logger` | core 注入 | 收集日志、验证不打印 token |
| `sendInput` | `imi_core_input` | 记录 core 调用、拒绝/抛错、stop 后不调用 |
| `api` | `createSlackApi(...)` | 记录 auth/open/post、构造失败/429 |
| `fetchImpl` | 全局 `fetch` | `api.mjs` 单测离线检查 URL/头/body |
| `createWebSocket` | `(url) => new WebSocket(url)` | fake socket 发 hello/envelope/close |
| `now` | `() => Date.now()` | 控制 deadline、重连时间 |
| `sleep` | 可 abort 的 setTimeout Promise | 让 429/连接退避等待立即完成并断言 |
| `setTimer` / `clearTimer` | `setTimeout` / `clearTimeout` | hello 超时、send deadline 用 fake timer 测（N9） |
| `env`（config） | `process.env` | 不碰真实环境变量 |

## 5. 生命周期

### 5.1 `start` 与后台连接循环

1. `index.mjs` 校验 `context?.logger`；缺失抛合同固定错误。
2. 检查是否已启动/正在启动。
3. `parseBackendConfig`：读 env 两个 token、校验形状、白名单、超时、base URL。
   这是 `start` 的常态化抛错路径：**只有 logger/配置/凭据形状错误直接抛**。
4. 创建 `api`（不联网）和 `runtime`（不联网）；先 `runtime = next`，再
   `await next.start()`（先赋值以便 `stop` 能取消进行中的 start，N6）。
5. `runtime.start()`：
   1. 校验依赖/生命周期；设置 `started=true`、`stopped=false`、`ready=false`；
   2. 创建 `connectionController`，启动后台 `runConnectionLoop()`（`void`）；
   3. 记日志 `starting Socket Mode`；**立即返回**，不 await `auth.test` /
      `apps.connections.open` / `hello`。
6. 后台连接循环每一轮：
   1. 若尚无 bot 身份：`api.authTest({ signal, timeoutMs: remaining })`：
      - 成功：校验 `team_id` / `user_id` / `bot_id` 非空，保存身份，进入 open；
      - **鉴权失败**（`providerCode` 属于 `invalid_auth`、`not_authed`、
        `token_revoked`、`account_inactive`、`invalid_token`、`token_expired`、
        `missing_scope`、`not_allowed_token_type` 等，或 HTTP 401/403）：
        记 **error**，`ready=false`，停止循环（不重试、不抛 `start`）；
      - 其它错误（网络、超时、5xx、429、非 JSON）：记 warn，退避后重试
        （下一轮重新 auth）；
      - `ok:true` 但 `team_id` / `user_id` / `bot_id` 缺失：记 error，停止
        循环（N10：永久身份/协议错误，不再无限退避）。
   2. `api.openConnection({ signal, timeoutMs: remaining })`（app token）：
      - 成功：校验 `wss:` URL；非 `wss:` / 缺少 URL 记 error，停止循环
        （N10：永久协议错误，不再重试）；
      - 鉴权失败（同一组 `providerCode`，含缺 `connections:write` / Socket Mode
        未开启）：记 error，停止循环；
      - 其它错误：记 warn，退避后重试。
   3. `createWebSocket(url)` 并等待 `hello`，单轮预算 `connectTimeoutMs`：
      - 成功：`ready=true`、`appId=connection_info.app_id`（可选）、
        `connectionAttempt=0`；首次记 `started as <team>/<user_id>`，后续记
        `reconnected`；
      - 失败/超时：关闭 socket，记 warn，退避后重试。
   4. 等待 socket `close`：
      - 收到 close：`ready=false`；`stop` 触发则退出；
      - `disconnect.reason === 'link_disabled'`：记 **error**，置
        `linkDisabled=true`，停止重试（N7，Socket Mode 已关闭/权限撤销）；
      - 其它 close：记 warn，退避后重试；下一轮已有身份则跳过 auth，直接
        `apps.connections.open`。
   5. 退避：首轮立即尝试；失败后 `RECONNECT_DELAYS_MS[min(connectionAttempt, 4)]`，
      即 1s / 3s / 5s / 10s / 30s（封顶 30s）；每次失败
      `connectionAttempt++`，`hello` 成功后归零；等待用可 abort 的 `sleep`，
      `stop` 立即中断。
7. `start` 返回时 `ready` 可能仍为 false；第一个 `hello` 之前没有入站；
   `send` 因没有输出点返回 false（与 ready 无关）。
8. 循环内部任何异常都自行 catch + 日志，不产生未处理的 Promise rejection；
   `stop` 通过 abort `connectionController` 取消在途 auth/open/hello/退避。

`connectTimeoutMs` 是**单轮**连接预算（auth + open + hello 的剩余时间），每个
HTTP 请求的 `timeoutMs` 取当前剩余预算；hello 超时与 send deadline 使用注入的
`setTimer` / `clearTimer`（N9），便于 fake timer 测试。

### 5.2 `hello` 与 ready

- 只以 `hello` 为就绪信号，不以 WebSocket open 为就绪。
- `start` 返回时通常 `ready=false`，后台循环继续；`hello` 后 `ready=true`。
- `hello` 之前收到的 server 帧不按业务事件处理（Slack 正常不会这样发）。
- `hello.connection_info.app_id` 只记录，不用于过滤（见 §11：不做 `api_app_id`
  防御）。缺失不报错。
- `send` 在第一次有效输入前返回 false，因为输出点为空，与 ready 无关。
- 日志：start 时 `starting Socket Mode`；hello 后
  `[dsh-imi:backend:slack] started as <team>/<user_id>`；不打印 token、WSS URL、
  ticket。

### 5.3 Socket 帧处理顺序

每条 WebSocket 文本帧：

1. 若 `stopped` 或 socket 已被新连接取代（generation 不匹配）→ 忽略。
2. `JSON.parse`；失败记 warn，忽略（不影响 socket）。
3. 若 `packet.type === 'hello'`：标记 ready、记录 app_id、重置连接计数、
   resolve hello 等待；继续。
4. 若 `packet.envelope_id` 是非空字符串且 socket `readyState === 1`：
   **先**同步 `socket.send(JSON.stringify({ envelope_id }))`；发送异常只
   warn，不中断后续处理。ack 不 await、不等待业务。
5. 若 `packet.type === 'disconnect'`：
   - `reason === 'link_disabled'`：记 **error**，置 `linkDisabled=true`，
     `socket.close(4000, reason)`；连接循环不再重试（N7）。
   - 其它 reason（`warning` / `refresh_requested` 等）：记 info，
     `socket.close(4000, reason)`；close 回调让连接循环退避重连。
6. 若 `packet.type === 'events_api'` 且 `packet.payload?.type ===
   'event_callback'`：进入 `processEvent(payload)`（§6）。
7. 其他类型（`interactive`、`slash_commands`、未知）：已 ack 则忽略；不实现业务。

未收到 `hello` 前，除 `hello` 外的帧不按业务处理；若带 `envelope_id` 仍可 ack，
避免 Slack 重试（正常不会先于 hello 发业务帧）。

约束：**ack 在去重/过滤/调用 core 之前**，必须在 Slack 3 秒窗口内完成。
ack 发送失败时仍继续处理已收到的事件（至少尝试投递）；event_id 去重避免
重发造成重复输入。

### 5.4 连接循环与重连（最小策略）

- **同一个连接循环**同时负责启动连接和断线重连：`start` 只是启动循环后返回，
  不单独等待首次登录。
- 触发重连：socket `close` 且不是 `stop` 触发；`disconnect` 主动 close 后也走
  同一路径。包括 code 1000/1006/4000，统一重连。
- 每轮重试：
  1. 若身份未建立 → `auth.test`；网络/超时/5xx/429 → warn + 退避重试；
     鉴权失败 → error + 停止循环；
  2. `apps.connections.open` 拿新 URL（不复用旧 URL）；网络/超时/5xx/429 →
     warn + 退避重试；鉴权失败 → error + 停止循环；
  3. 新建 WebSocket，等待 `hello`，单轮预算 `connectTimeoutMs`；失败/超时 →
     关 socket，warn + 退避重试；
  4. `hello` 成功：`ready=true`、`connectionAttempt=0`、日志 info；进入等待 close；
  5. close（非 stop）：`ready=false`；`link_disabled` → error + 停止循环，
     其它 → warn + 按序退避后重试。
- 退避序列：`RECONNECT_DELAYS_MS = [1000, 3000, 5000, 10000, 30000]`，封顶
  30s；每次失败 `connectionAttempt++`，成功后归零，再断线从 1s 重新开始。
- 身份建立后重试**不重复 auth.test**（身份缓存）；鉴权失败（token revoke /
  缺 scope / `link_disabled`）不无限重试：记录 error 后停止连接循环。
- **不重放、不补拉、不缓存事件**：断开期间 Slack 已 ack 的事件丢失；
  未 ack 的由 Slack 重试（我们 ack 很快，重试窗口内重复由 LRU 去重）。
- `stop` 取消等待/连接循环：abort `connectionController`，循环检查 `stopped`
  后退出，不再打开 socket。
- 重连期间发送队列不受影响：`send` 仍走 Web API；socket 状态不 gate send。
  若鉴权失败已停止循环，`send` 仍可能尝试 API，但 token 无效时返回 false。

### 5.5 `stop`

1. 幂等：`stopped` 已为 true 直接 return。
2. 先置 `stopped=true`、`started=false`、`ready=false`，再关一切，阻止新 core
   调用/新发送。
3. abort `connectionController`，取消后台连接循环（含在途 auth/open/hello 与
   退避 sleep）；清连接循环引用。
4. `socket.close(1000, 'backend stopped')`；置空 socket、ready=false；
   关闭异常只 warn。
5. 当前在途发送：`currentItem.controller.abort()` 并 `settle(false)`。
6. 队列中所有 item：`settle(false)` 并清空；清掉每个 item 的 deadline timer
   （N9）。
7. 清 hello/连接 timer；`output=null`；可选清 LRU。
8. 返回（不无限等待 socket close / fetch；abort 后它们自行结束；连接循环和
   pump 的 catch 已兜底，不会产生未处理 rejection）。
9. 返回后：不再调用 `imi_core_input`；不再有新 API 发送；后续 `send` false。
10. 不碰 DSH 会话/窗口/偏好。

若 `stop` 发生在 `start` 尚未返回/首次连接尚未 ready 时：`index.mjs` 已在
`start` 前把 runtime 赋值，`stop` 会 abort 连接循环；后台循环检查 `stopped`
后退出，不会在 stop 后建立新连接或调 core（N6）。`runtime.start` 在第一次
网络 await 前创建 `connectionController`，因此该取消不依赖网络是否已返回。

### 5.6 生命周期不变量

1. `imi_core_input` 只在收到有效入站事件且未 stop 时调用；一次事件最多一次。
2. 输出点在 core 调用之前更新；发送本身不移动输出点。
3. `send` 不在同步栈内调用 core；发送链只调用 Web API。
4. 物理发送顺序 == `send` 入队顺序；一条逻辑消息的分段连续。
5. 成功发送（`send` 返回 true）的逻辑消息至少 1 个物理气泡；`send` 最终一定
   resolve 一个 boolean，不永久 pending。
6. 任何路径都不打印 token / WSS ticket / 消息正文。
7. 任何路径都不写磁盘。
8. stop 后 socket 回调、连接循环、队列都不能再触发 core 或发送。

### 5.7 失败行为矩阵

| 场景 | backend 行为 | 用户/ core 可见 |
|---|---|---|
| 缺 logger | `start` 抛固定错误 | 插件加载失败 |
| 缺 token / token 形状错 / 配置非法 | `start` 抛错，不联网 | 插件加载失败 |
| `auth.test` 网络/超时/5xx/429 | `start` 已返回；后台循环 warn + 退避重试 | 仅日志；未 ready 期间无入站 |
| `auth.test` 鉴权失败（`invalid_auth` 等） | `start` 已返回；后台 error 日志后停止重试 | 仅日志；bot 不响应 |
| `apps.connections.open` 网络/超时/5xx/429 | `start` 已返回；后台循环 warn + 退避重试 | 仅日志 |
| `apps.connections.open` 鉴权失败 / 缺 scope / Socket Mode 未开启 | `start` 已返回；后台 error 日志后停止重试 | 仅日志 |
| `auth.test` 返回 `ok:true` 但缺身份字段 | error 日志；停止重试（N10） | 仅日志；bot 不响应 |
| `apps.connections.open` 返回非 `wss:` / 无 URL | error 日志；停止重试（N10） | 仅日志 |
| 首次 `hello` 超时/连接失败 | `start` 已返回；后台关 socket + 退避重试 | 仅日志 |
| 启动后 socket 断开 | 同一连接循环退避重连；发送仍可走 API | 仅日志；期间无入站 |
| `disconnect.reason=link_disabled` | error 日志；停止重试，不再连 | 仅日志；需重启/恢复 app 后重试 |
| `stop` 发生在 start/连接未完成时 | abort 连接循环；不再建立 socket/调 core | 正常卸载 |
| envelope JSON 损坏 / 字段非法 | ack 后丢弃；不调 core | 无 |
| 非 event_callback / 交互 payload | ack 后忽略 | 无 |
| `allowedUsers` 外 / bot / 自己 / 系统 | ack 后丢弃 | 无 |
| 正文清洗后为空 | 丢弃，不移动输出点 | 无 |
| `postMessage` `ok:false` / 网络错 / 超时 | 该逻辑消息 false（可能部分已发） | core 发失败气泡 |
| 429 且 deadline 内可重试 | 等 `Retry-After`（或 1s）重试一次 | 成功不感知 |
| 429 重试仍失败 / 等待超 deadline | false | core 发失败气泡 |
| `stop` 时在途/排队 send | 全部 false | core 正常收尾 |

## 6. 入站

### 6.1 envelope 与 ack

- 只处理 `events_api` + `payload.type === 'event_callback'` 的业务事件。
- 任何带 `envelope_id` 的 packet（含 `interactive`、`slash_commands`）都先
  ack：`{"envelope_id":"..."}`，只回这一个字段。
- ack 发送条件：socket `readyState === 1`；发送失败只 warn。
- ack 后若 payload 不是 `event_callback` → 忽略。
- 3 秒 ack 窗口：处理顺序保证 ack 是所有业务动作的第一步；不 await
  `imi_core_input`。

### 6.2 过滤顺序

`normalizeInbound(payload, { botUserId, allowedUsers })` 按顺序：

1. `payload.type === 'event_callback'`；`payload.event_id` 是非空字符串；
   `event` 是对象；`event.channel` / `event.user` / `event.ts` 是非空字符串。
   缺任一 → `null`。
2. 事件类型：
   - `event.type === 'app_mention'` → 继续（频道/私有频道真正 @bot；DM 不会
     走这个事件）。
   - `event.type === 'message'` 且 `event.channel_type === 'im'` → 继续（DM）。
   - 其他（`message` 的 channel/group/mpim、`reaction_added` 等）→ `null`。
3. `event.subtype` 存在且不属于 `{file_share, thread_broadcast}` → `null`；
   `event.bot_id` 或 `event.app_id` 非空 → `null`。`thread_broadcast` 是真实
   用户消息（线程回复同时广播到频道），按普通文本处理；`message_changed` /
   `message_deleted` / `channel_join` / `bot_message` 等仍丢弃；`me_message`
   首版仍忽略（N1）。
4. `senderId === botUserId`（大小写不敏感）→ `null`（防自回环）。
5. `allowedUsers` 非空且 sender 不在列表（uppercase 比较）→ `null`。
6. 正文清洗（§6.3）：DM 只 HTML 解码 + trim，保留 mention 原文；`app_mention`
   解码 + 剔除 bot mention + trim；清洗后为空 → `null`。
7. 计算输出点字段并返回（§6.5）。

补充：

- `app_mention` 不再从正文二次判断“是否真的 @bot”；事件类型即平台
  mention 事实。若 `text` 意外不含 `<@BOTID>`，仍按 addressed 处理；剔除后
  正文为空（只 @）则丢弃。
- **DM 与群聊的清洗不同**：DM `message` 不剔除 `<@BOTID>` / `<@BOTID|name>`，
  只 HTML 解码 + trim；正文只有 `<@BOTID>` 也仍是非空正文，照常进 core。
  这符合合同 “DM 文本不按 mention 处理”。
- `message` 只有 `channel_type === 'im'` 放行；即使未来误收 `channel` /
  `group` 的 `message` 也不当输入。
- `file_share` / `thread_broadcast` 允许通过，但只取 `text`；纯附件（text 空）
  丢弃；不读 `files`。
- 其他用户的 `<@U…>` mention 原样保留，不查询 username（无需 `users:read`）。
- `event.ts` 必须是字符串；`event.thread_ts` 非字符串时按缺失处理。
- 不检查 `payload.api_app_id`、`payload.team_id`（见 §11）。
- 不做引用解析；不调用 history API。

### 6.3 正文清洗（DM 与群聊区分）

顺序：

1. 取 `event.text`；非字符串按 `''`。
2. HTML 实体解码，按 **`&lt;` → `<`、`&gt;` → `>`、`&amp;` → `&`** 的顺序；
   最后解 `&amp;`，避免 `&amp;lt;` 被双重解码成 `<`。
3. **DM（`direct === true`）**：不剔除 bot mention，保留 `<@BOTID>` /
   `<@BOTID|name>` 原文。
4. **群聊 `app_mention`（`direct === false`）**：剔除所有 bot mention：
   ```js
   // 对 botUserId 做正则转义后：
   /<@BOTID(?:\|[^>]*)?>/gi
   ```
   覆盖 `<@BOTID>` 与 `<@BOTID|name>`，大小写不敏感；所有出现都删。
   其他用户的 `<@U…>` 保留。
5. `trim()`；为空 → 丢弃。

示例：

| 来源 | 原始 text（解码后） | 进入 core 的正文 |
|---|---|---|
| DM | `<@BOTID> hi` | `<@BOTID> hi`（原样） |
| DM | `<@BOTID>` | `<@BOTID>`（非空，进 core） |
| DM | `<@BOTID\|name> hi` | `<@BOTID\|name> hi`（原样） |
| `app_mention` | `<@BOTID> hi` | `hi` |
| `app_mention` | `<@BOTID>` | 丢弃（清洗后为空） |
| `app_mention` | `<@UOTHER> hi` | `<@UOTHER> hi`（保留） |

不做：

- 不把其他 `<@U…>` 转成显示名。
- 不解析 `<https://…|label>`、`*bold*`、代码块等 Slack markup；模型看到的
  就是清洗后的原文。
- 不把多行正文拆成多条；一条气泡仍一次 core 输入。
- 不拼 `> ` 引用块（§11）。
- 不按“正文像只 @bot”过滤 DM；DM 的正文非空即合法。

### 6.4 去重

- 键：`payload.event_id`（全局唯一），不用 `event.ts`、不用
  `client_msg_id`。
- 位置：runtime 在 normalize 之前，ack 之后；重复事件直接丢弃，不移动
  输出点、不调 core。
- 结构：`Set` + 数组，容量 `MAX_SEEN_EVENT_IDS = 1000`；超过后淘汰最旧。
- 内存 only，进程重启清空；Slack 重试窗口内的旧事件可能在重启后再次进入，
  这是首版接受的限制。
- 即使事件被过滤（bot/白名单/空正文），也标记 seen，避免重复处理。

### 6.5 输出点

输出点 = `{ channelId, threadTs }`。计算规则：

| 入站来源 | channelId | threadTs | 出站效果 |
|---|---|---|---|
| DM 根部消息 | `event.channel`（`D…`） | `null` | 普通 DM，不带 `thread_ts` |
| DM 线程内回复 | `event.channel` | `event.thread_ts` | DM 线程内回复 |
| 频道根消息 `@bot` | `event.channel`（`C…`/`G…`） | `event.ts` | 在该用户消息下开 thread |
| 频道 thread 内 `@bot` | `event.channel` | `event.thread_ts` | 沿用 thread |

- 在调用 `imi_core_input(text)` **之前**设置 `output`，保证 core 在输入处理
  中同步触发的 `send` 能看到新点。
- 发送不改变输出点；没有输出点时 `send` 返回 false；不缓存到下一次输入。
- 不持久化；进程重启为空。

### 6.6 调用 core

```js
output = { channelId, threadTs }
log('info', direct ? 'accepted direct message' : 'accepted app_mention')
void imi_core_input(text)
```

- 用 `void`，不 await；core 自己串行/排队。
- 同步抛错或 Promise reject 由 runtime 捕获并 warn（不冒泡到 socket）。
- 日志不打印正文、不打印 sender 以外的隐私；首版可只打印
  `accepted direct message` / `accepted app_mention`。
- `stop` 后即使 socket 回调仍被调用，handler 第一行检查 `stopped`，不调 core。

### 6.7 典型事件判定

| 输入 | 结果 |
|---|---|
| DM：`type=message, channel_type=im, text="hi"` | 接受；`threadTs=null` |
| DM：`text="<@BOTID> hi"` | 接受；正文保留 `<@BOTID> hi` |
| DM：`text="<@BOTID>"` | 接受；正文 `<@BOTID>`，仍调用一次 core |
| DM 线程：带 `thread_ts` | 接受；`threadTs=thread_ts` |
| 频道：`app_mention, text="<@UBOT> hello"` | 接受；`threadTs=ts`；正文 `hello` |
| 频道：`app_mention, text="<@UBOT>"` | 丢弃（剔除后为空） |
| 频道 thread：`app_mention, thread_ts=T` | 接受；`threadTs=T` |
| 频道普通 `message`（无 app_mention） | 丢弃（未订阅/不认识） |
| `message` + `subtype=message_changed` | 丢弃 |
| `message` / `app_mention` + `subtype=thread_broadcast` | 接受（按真实用户文本处理） |
| `bot_id` / `app_id` 非空 | 丢弃 |
| `user === botUserId` | 丢弃 |
| `allowedUsers` 外 | 丢弃 |
| 空白、纯 file_share 无文字 | 丢弃 |
| `app_mention` 正文不含 `<@BOTID>` 但有文字 | 接受（事件类型即 mention 事实） |
| 其他用户 `<@U456>` | 保留在正文中 |

## 7. 出站

### 7.1 FIFO 与并发顺序

- `send(text)` 同步完成检查、取 `output` 快照、创建 item、`queue.push(item)`，
  然后触发 `pump()`；返回 Promise。
- `pump` 只允许一个消费者（`pumping` 标志）；每次取队首，完整发完一条逻辑
  消息的全部分段，才取下一个。
- 并发调用 `send(A)`、`send(B)`：JS 单线程，两次同步 push 的顺序就是调用
  顺序；无论 API 完成快慢，物理顺序都是 A 的全部分段 → B 的全部分段。
- 一条逻辑消息内部按 chunk 顺序串行 await；不会与其他消息交错。
- 队列跨 socket 断开保留；只有 `stop` 才清空。

### 7.2 `send` 入口

立即返回 `Promise.resolve(false)` 的情况：

- 未 `start` / 已 `stop`；
- `output === null`（还没有有效输入）；
- `text` 不是字符串，或 `text.trim() === ''`。

否则：

- 取 `target = { ...output }` 快照；后续输入移动 output 不影响已入队消息。
- `deadline = now() + sendTimeoutMs`。
- 入队；item 带 `AbortController` 和 deadline timer。
- deadline 到：settle(false) + abort；该 item 若还在排队则被 pump 跳过。
- 永远返回 boolean，不向 core 抛错。

### 7.3 deadline 与超时

- 一条逻辑消息一个 deadline，从 `send` 调用开始计时（包括排队等待）。
- 每个 chunk 的 HTTP `timeoutMs = deadline - now()`；剩余 ≤ 0 直接失败。
- deadline timer 到点 abort 当前请求并 settle(false)；pump 的 catch 不会把
  已 settle 的 item 再 resolve。timer 使用注入的 `setTimer`/`clearTimer`（N9），
  settle（成功/失败/stop）时清掉，避免 timer 悬挂。
- 不因单条消息失败阻塞后续消息；pump 继续下一条。

### 7.4 纯文本策略与转义

`chat.postMessage` 请求固定：

```json
{
  "channel": "D123…",
  "text": "…",
  "thread_ts": "1515449522.000016",
  "mrkdwn": false,
  "unfurl_links": false,
  "unfurl_media": false,
  "link_names": false
}
```

- `mrkdwn: false`：不按 Slack mrkdwn 渲染；模型输出的 `*`、`` ` ``、代码块
  原样显示。这是首版明确限制，换取可预测的纯文本。
- `unfurl_links: false` / `unfurl_media: false`：避免长回答里的链接展开成
  大卡片。
- `link_names: false`：不自动把普通 `@name` 变成 mention。
- `thread_ts`：仅当输出点 `threadTs` 非空时发送；DM 根部不传。
- `sanitizeOutboundText`（在分段前执行）把 Slack 仍会解析的控制序列字面化，
  防止模型输出误 ping：
  - `<@U123>` / `<@U123|name>` → `@U123`；
  - `<!channel>` / `<!here>` / `<!everyone>`（可带 `|…`）→ `@channel` /
    `@here` / `@everyone`。
  - 不转义普通 `<`、`>`、`&`；不做 Markdown/HTML 转换。
- 不发送 `blocks`、`attachments`、`reply_broadcast`、`as_user` 等字段。

### 7.5 4000 分段

1. 对完整逻辑消息先 `sanitizeOutboundText`。
2. `segmentText(prepared, 4000)`；若返回空（正常不会）→ false。
3. 每条 chunk 长度 ≤ 4000 UTF-16 单元；`chunks.join('') === prepared`。
4. 规则：
   - 优先在换行处切；
   - 最后一行（footer）长度 ≤ 4000 时整体留到最后一段；
   - 不拆代理对；不拆 `\r\n`；
   - 单行超长时硬切，但保证前进；
   - 不 trim、不丢字符。
5. 所有 chunk 使用同一 `threadTs`，同一逻辑消息连续发送。

### 7.6 发送循环与 429

单个 chunk：

1. 若 `stopped` / item 已 settle → 失败（STOPPED）。
2. `remaining = deadline - now()`；≤ 0 → TIMEOUT。
3. 调 `api.postMessage({ channelId, text, threadTs, signal, timeoutMs:
   remaining })`。
4. 成功 → 下一个 chunk。
5. 429（`code === 'RATE_LIMITED'`；API 已保证 HTTP 429 即使 body 非 JSON
   也归入此类，N2）：
   - 该 chunk 最多重试 **一次**；
   - 等待 `retryAfter` 秒（缺失/非法回退 1s）；
   - 若等待时间 ≥ 剩余 deadline → 直接 false，不睡到超时；
   - 睡眠用可 abort 的 `sleep`；`stop`/deadline 会中断；
   - 第二次 429 或其它错误 → false。
6. 其他错误（网络、`ok:false`、超时、abort）→ 该逻辑消息 false；
   不再发后续 chunk；已发出的 chunk 不回滚；不向 core 抛错。
7. 全部 chunk 成功 → true。

不做主动的每频道 1 条/秒预算；正常量级由 429 处理。若 4000 分段很多、连续
撞 1 条/秒限制，可能超过 `sendTimeoutMs` 返回 false；可在 profile 调大
`sendTimeoutMs` 或调大 `outputIntervalSec` 聚合。

### 7.7 失败与 stop 语义

- 失败可能部分已发：`send` 返回 false 时前面的 chunk 可能已在 Slack 出现；
  这是合同允许的。
- 失败只记 warn（错误 code），不打印正文/响应体。
- core 收到 false 后自行发固定失败气泡；backend 不重放、不重试原消息。
- `stop`：
  - 当前 item abort + settle(false)；
  - 队列全部 settle(false)；
  - 不再发后续 chunk；后续 `send` false；
  - 返回后不再调用 core。

### 7.8 顺序示例

```text
send("A-long")  → queue [A]
send("B")       → queue [A, B]

pump:
  A1 → A2 → A3（全部 await 完）
  B1
物理顺序: A1, A2, A3, B1
```

并发 `Promise.all([send(A), send(B)])` 与顺序 await 的结果一致。

## 8. 错误、安全、日志

### 8.1 错误分类

| 阶段 | 错误 | 处理 |
|---|---|---|
| 配置 | 缺 token / 形状错 / 非法键值 | `start` 抛错；不联网 |
| 启动连接 | `auth.test` / `apps.connections.open` / hello 的网络/超时/5xx/429 | `start` 已返回；后台 warn + 退避重试；插件继续运行 |
| 启动鉴权 | `invalid_auth` / `token_revoked` / 缺 app-level scope 等 | `start` 已返回；后台 error 日志后停止重试；不抛插件 |
| 启动身份/协议 | 身份字段不全 / 非 `wss:` URL | `start` 已返回；后台 error 日志后停止重试（N10） |
| 运行 | socket close / disconnect（非 link_disabled） | 日志；后台退避重连；不影响 send |
| 运行 | `disconnect.reason=link_disabled` | error 日志；停止重试；不抛 |
| 入站 | JSON 损坏 / 字段非法 / 过滤 | ack（若有）后静默丢弃；不抛 |
| 入站 | core 输入同步抛/异步 reject | 捕获 warn；不冒泡 |
| 出站 | `ok:false` / 网络 / 超时 / 429 用尽 | resolve false；不抛 |
| 生命周期 | stop 时关闭 socket 异常 | warn；继续清理 |
| 日志 | logger 自身抛错 | 捕获忽略；不影响 backend |

### 8.2 凭据与安全

- Bot/App Token 只从环境变量读；不写入 YAML、日志、错误、状态文件或磁盘。
- 配置/凭据错误信息只出现 env 名（`DSH_IMI_SLACK_BOT_TOKEN` 等），不出现 token 值。
- API 错误只暴露 method、HTTP status、Slack `error` code；不暴露
  Authorization、请求体、完整 URL、响应体。
- WSS URL 含临时 ticket，视为秘密：不打印、不持久化；重连重新申请。
- `fetch` 使用 `redirect: 'error'`；`apiBaseUrl` 只允许 HTTPS，URL 中不允许
  username/password，避免 token 经重定向/明文泄露。
- `apiBaseUrl` 是可配置的信任边界：token 会发往该 origin；默认官方地址，
  只对可信私有网关覆盖。
- `allowedUsers` 是唯一授权过滤；空数组 = 所有能私聊/能 @bot 的用户都可使用，
  生产建议配置白名单。
- 不打印消息正文（日志只记事件类别/错误 code），避免用户内容落日志。
- 首版不支持 token rotation；workspace 强制 rotation 时需手工更新 env 并重启。

### 8.3 不持久化状态

- 不写 `stateFile`、不建目录、不写 DSH 偏好。
- event_id LRU、输出点、队列、socket 都在 runtime 闭包；进程退出即丢。
- 进程重启后去重为空、输出点为空，等第一条有效输入。

### 8.4 日志

前缀：`[dsh-imi:backend:slack]`。使用 `context.logger`，不 `console`。

建议记录：

- info：`starting Socket Mode`、`started as <team>/<user>`、`reconnected`、
  `stopped`、`accepted direct message`、`accepted app_mention`；
- warn：socket close code、连接退避/失败、429 重试、send 失败（code）、
  core 输入失败（code）、ack 发送失败、malformed JSON；
- error：鉴权失败（invalid_auth/token_revoked/缺 scope 等）、
  `link_disabled`、连接循环放弃重试（code/provider code）。

不记录：token、WSS URL/ticket、请求体、消息正文、完整错误堆栈（避免泄漏）。

### 8.5 安全/能力限制

- 纯文本，无富文本/卡片/文件；模型输出中的 Slack markup 不会渲染。
- 不做引用块，模型看不到被引用消息的原文；thread 只表达输出关系。
- 不处理交互/命令；只 ack，不响应 payload。
- 单 workspace/单 bot/单连接；多 workspace 用多进程。
- 无事件补拉/重放；断线期间的已 ack 事件丢失。
- 免费 workspace 的 `message_limit_exceeded` 等平台额度错误按普通失败处理。

## 9. 测试计划

### 9.1 原则

- 全部离线：fake `fetch`、fake API、fake WebSocket、fake clock/sleep/timer；
  不访问 Slack、不 import SDK、不绑定全局 core port、不写凭据/状态文件。
- 纯函数优先直测；runtime 通过注入 fake 依赖测状态机。
- `index.test.mjs` 只测“联网前失败”和生命周期幂等；`start` 的网络/鉴权失败
  不抛、后台重试由 `runtime-lifecycle.test.mjs` 覆盖，避免真实网络。
- 测试文件统一 `node:test` + `node:assert/strict`，不引测试框架依赖。

### 9.2 fake 与 helper

`tests/helpers.mjs` 提供：

- `silentLogger()`：记录 `{level,args}`，供断言。
- `baseConfig(overrides)`：合法 token/白名单/超时/apiBaseUrl。
- `createFakeApi()`：记录 `authTest/openConnection/postMessage` 调用；可配置
  返回、抛错、429、挂起 Promise；`postMessage` 记录参数。
- `createFakeWebSocketFactory()`：返回 fake socket，支持
  `addEventListener('message'|'close'|'error')`、`send`、`close`、
  `readyState`；辅助 `emitMessage`、`emitRaw`、`emitClose`、`open`。
- `createClock()`：`now` + `sleep`（推进时钟、记录等待），用于 deadline/429/
  连接退避。
- `createFakeTimers()`：`setTimer` / `clearTimer`，手动触发或清理 hello 超时、
  send deadline（N9）。
- `deferred()`：手动 resolve/reject 的 Promise，用于 stop 中途测试。
- 常量：合法 `BOT_TOKEN` / `APP_TOKEN`、测试 env 名。

### 9.3 测试文件与用例

| 文件 | 必测 |
|---|---|
| `config.test.mjs` | 默认值/两个 env 名；自定义 env 名；缺 bot token、缺 app token；`allowedUsers:null`/非数组、显式 null 不取默认值；token 形状错；错误只出现 env 名、不出现 token 值；`allowedUsers` 默认空、trim/大写/去重、非法数组/元素、大小写；`sendTimeoutMs`/`connectTimeoutMs` 默认与非法值；`apiBaseUrl` 默认、尾斜杠、非法非 HTTPS/带凭据；未知键忽略；对象/数组冻结 |
| `inbound.test.mjs` | DM 接受、`threadTs=null`；DM 线程 `threadTs`；DM `<@BOTID> hi` 保留 mention；DM `<@BOTID>` 仍返回 inbound；DM `<@BOTID\|name>` 保留；DM `&lt;@BOTID&gt;` 解码后保留 `<@BOTID>`；`app_mention` 根 `threadTs=ts`、thread 内 `threadTs=thread_ts`；`app_mention` 剔除 `<@BOTID>`/`<@BOTID\|name>`，只 mention 的空正文丢弃；`message` 非 im 丢弃；缺字段/非 event_callback；`subtype` 过滤（`file_share`、`thread_broadcast` 例外，`message_changed` 丢弃）；`bot_id`/`app_id`；自己；`allowedUsers`；HTML 实体（含 `&amp;lt;` 不双重解码）；空/纯空白；纯附件；其他用户 mention 保留；`app_mention` 正文不含 mention 仍接受 |
| `segment.test.mjs` | `sanitizeOutboundText` 的 `<@…>` / `<!channel\|here\|everyone>` 字面化，普通 `<>&` 不变；空串 `[]`；≤4000 单段；4001 两段；多行优先换行；footer 最后一行整体保留；CRLF 不拆；代理对不拆；硬切前进；join 无损；每段 ≤4000；非法 max 抛错 |
| `api.test.mjs` | 三个方法的 URL/method/Authorization（bot vs app）/content-type/body；`chat.postMessage` 字段（`mrkdwn:false`、`unfurl_*`、`link_names`、`thread_ts` 有/无）；`ok:false` → `API_ERROR` + providerCode；HTTP 429 → `RATE_LIMITED` + `retryAfter`；**429 空 body/非 JSON 仍 `RATE_LIMITED` 且读 `retry-after` 头**；HTTP 200 `rate_limited`；空 `retry-after` 回退 1s；非 429 非 JSON；网络错误；abort/timeout；错误消息不含 token/请求体 |
| `runtime-lifecycle.test.mjs` | `start` 立即 resolve（auth/open/hello 挂起时不 reject）；后台连接循环顺序 auth → open → hello；网络/超时/5xx/429 按 1/3/5/10/30s 退避重试、hello 成功后重置；auth 鉴权失败记录 error 后停止重试（后续不再 open）；身份字段缺失/非 wss 也停止（N10）；缺 bot scope 只 warn（N3）；hello 成功后 ready 可用；`start` 未完成时 `stop` 取消连接、不重试、不调 core；stop 幂等；stop 后 send false；启动后 close 退避重连且不重复 auth；`disconnect` → close(4000)；`link_disabled` 停止重试；重复 start 报错 |
| `runtime-inbound.test.mjs` | fake socket hello 后发 envelope；ack 在 core 之前；DM 只发 `<@BOTID>` 仍恰好一次 `sendInput`；`app_mention` 剔除后为空不调 core；`thread_broadcast` 真实文本接受；重复 `event_id` 只一次；ack 非 events_api（interactive）；malformed JSON 不崩；过滤 bot/自己/白名单/空正文；输出点更新；stop 后 envelope 不调 core |
| `runtime-send.test.mjs` | 无输出点/未启动/空文本 false；单段发送目标/thread_ts；长文本分段且顺序、连续、join 等于清洗后原文；并发 `send` 调用顺序=物理顺序；失败 false 且后续消息继续；429 一次重试成功；429 两次 false；429 等待超 deadline 不重试；deadline 超时用 fake timer 触发后 false；stop 中途 false、清队列、后续 false；output 快照不被后续输入改变 |
| `index.test.mjs` | `Object.keys` 恰为三个导出；缺 logger 精确错误；缺 bot token 在联网前失败；缺 app token；非法配置（如 `allowedUsers`）；stop before start；stop 幂等；send before start/after stop false |

同时保留 `api.test.mjs` 的纯传输测试，便于定位“URL/头部/JSON 字段”问题；
它不替代 runtime 测试。

### 9.4 运行

```sh
node --test backends/slack/tests/*.test.mjs
```

约束：

- 不设置真实 `DSH_IMI_SLACK_*` token；测试用假 env 名（或在 finally 清理）。
- 不全局替换 `WebSocket`/`fetch`；通过构造参数注入。
- `index.test.mjs` 只走会在联网前失败的路径，避免真实 `fetch`。
- 不使用真实计时等待长退避；连接退避/429 用注入的 `sleep`；hello 超时与 send
  deadline 用注入的 `setTimer`/`clearTimer`（或很小的超时值），并断言 stop 清理
  timer（N9）。
- B1 生命周期测试必须断言 `start` resolve（不 reject），网络失败由后台循环
  按退避继续；B2 入站测试必须覆盖 DM 保留 mention、DM 只 mention 仍进 core。

### 9.5 覆盖矩阵（对照合同）

| 合同要求 | 覆盖测试 |
|---|---|
| 三个导出/缺 logger | `index.test.mjs` |
| start 配置错误/凭据 | `config.test.mjs`、`index.test.mjs` |
| start 网络/握手失败不阻塞、后台退避、鉴权停止 | `runtime-lifecycle.test.mjs` |
| 私聊/群 @ 判定 | `inbound.test.mjs`、`runtime-inbound.test.mjs` |
| allowedUsers/自己/bot/系统过滤 | `inbound.test.mjs`、`runtime-inbound.test.mjs` |
| DM mention 保留/群 @ 剔除/HTML 实体/空正文 | `inbound.test.mjs`、`runtime-inbound.test.mjs` |
| 输出点/thread | `inbound.test.mjs`、`runtime-inbound.test.mjs`、`runtime-send.test.mjs` |
| 去重 | `runtime-inbound.test.mjs` |
| 4000 分段/代理对/CRLF/footer | `segment.test.mjs`、`runtime-send.test.mjs` |
| FIFO/并发顺序/分段连续 | `runtime-send.test.mjs` |
| 429/失败 false/deadline | `api.test.mjs`、`runtime-send.test.mjs` |
| stop 幂等/队列 false/不再 core | `runtime-lifecycle.test.mjs`、`runtime-inbound.test.mjs`、`runtime-send.test.mjs` |
| 不落盘/不回显 token | `config.test.mjs`、`api.test.mjs`、代码评审 |

## 10. 集成

### 10.1 lead 需要改的根文件

1. `src/backends.mjs` 的 `BACKENDS` 表加一行（位置不限，建议放在 `feishu`
   之后）：
   ```js
   slack: new URL('../backends/slack/src/index.mjs', import.meta.url),
   ```
   加完后 `knownBackends()` 包含 `slack`；无需改 `REQUIRED_EXPORTS`。
2. `README.md`：
   - 支持的 backend 列表/表加 `slack`；
   - backend 状态表加一行，例如
     `| slack | Slack Socket Mode + Web API | 私聊 / 频道 @，文本 | 已实现；真机联调进行中 |`；
   - profile 配置说明的 backend 短名列表加 `slack`。
3. `docs/README.md`：真实 IM backend 链接列表加
   `[Slack](../backends/slack/docs/README.md)`。
4. 不需要改 `package.json`：
   - 无新增 dependencies；
   - `engines.node >= 22` 已满足内置 `fetch` / `WebSocket`；
   - `files` 的 `backends/*/src` 通配已覆盖新 backend。

### 10.2 依赖与运行环境

- 新增依赖：**无**。
- 运行时要求：Node ≥22（`WebSocket` 全局）；Node 24 已验证。若宿主 Node
  <22，需要 lead 决策（降级方案是引入 `undici`/`ws`，首版不采用）。
- 不使用代理配置；Node 内置 fetch/WebSocket 的代理行为取决于宿主环境。
- 不修改根 `package.json`、`src/` 核心文件（注册项除外由 lead 做）。

### 10.3 实现阶段还要补的文档

`backends/slack/docs/README.md`：

- Slack app 创建/安装步骤，最小 scopes：
  - bot scopes：`app_mentions:read`、`chat:write`、`im:history`；
  - app-level scope：`connections:write`；
  - bot events：`app_mention`、`message.im`；
  - 打开 Socket Mode；把 bot 邀请进频道。
- 环境变量、YAML 配置、启动命令。
- 行为：`start` 本地校验后立即返回、连接失败后台重试、鉴权失败停止重试；
  DM/频道 @、thread 输出、allowedUsers、纯文本、4000 分段、429、stop、
  link_disabled 停止重试。
- scope 预检：`auth.test` 的 `x-oauth-scopes` 可读时，缺
  `app_mentions:read`/`chat:write`/`im:history` 只 warn；README 列出最小 scopes。
- 反复强调“插件加载成功 ≠ bot 已上线”，鉴权/Socket Mode 失败看 error 日志
  （N13）。
- `allowedUsers` 必须写清是 **Slack member ID（`U…`/`W…`）**，不是 username/
  email/显示名；空数组 = 不限制，生产建议白名单（N5）。
- 明确写“不做引用块、不拉 thread 根、模型看不到被引用原文、不支持
  `outboundQuote`/`last-input`”（N4）。
- 限制：无 streaming/Block Kit/文件/引用/交互/多连接/持久化。
- 测试命令。

`backends/slack/docs/protocol.md`：

- Socket Mode：`apps.connections.open`、hello、envelope ack、disconnect、
  连接循环与 1/3/5/10/30s 退避、鉴权失败停止、`link_disabled` 停止；
- Events API：`event_callback` 字段、DM/app_mention 判定、过滤字段；
  明确 DM 只解码+trim（保留 mention）、群聊 `app_mention` 才剔除 `@bot`；
- Web API：`auth.test`、`chat.postMessage` 请求/响应、错误码、429（含非 JSON
  响应仍按 `Retry-After` 重试一次）；
- 分段规则、4000 依据、转义策略、输出点/thread_ts 规则。

## 11. 调研 openQuestions 的明确取舍

| # | 问题 | 决定 | 理由 |
|---|---|---|---|
| 1 | 4000 vs 38000 分段 | **4000 UTF-16** | 与 Slack 官方建议一致；物理气泡边界可预测，footer/顺序易测；38000 可能被客户端二次拆分 |
| 2 | 是否 `mrkdwn: true` | **`mrkdwn: false`**，纯文本 | 避免模型输出与 Slack markup 的转义差异、误 mention；代价是加粗/代码块不渲染，写入 README 限制 |
| 3 | DM 输出在根部还是强制 thread | **DM 根部 `threadTs=null`**；用户已在 DM thread 内则用其 `thread_ts` | 符合普通 DM 体验；不把每条回答都塞进 thread；频道 @ 仍回复到 thread 以免刷屏 |
| 4 | `allowedUsers` 用什么 | **Slack member ID**（`event.user`，`U…`/`W…`），不用 username | username 可改、事件里没有稳定 username；配置校验 `^[A-Z][A-Z0-9]{4,30}$`（大小写不敏感），空数组不限制 |
| 5 | 是否校验 `api_app_id`/`team_id` | **不校验** | 单 bot/单 workspace；socket 由 app token 鉴权；额外校验增加状态和误杀路径，收益低；`auth.test` 在连接循环中确认身份 |
| 6 | 是否做 `outboundQuote` | **不做** | Slack 事件无引用快照；`thread_ts` 已表达回复关系；合同允许省略引用块 |
| 7 | 启动/连接失败策略 | **start 只对 logger/配置/凭据形状抛错；后台连接循环** | 合同 §1/§10：`start` 返回只保证“已开始”；网络/超时/5xx/429 按 1/3/5/10/30s 后台重试；`invalid_auth`/`token_revoked`/`account_inactive`/`missing_scope` 等鉴权失败记录 error 后停止重试；`link_disabled` 同样停止；配置/凭据形状错误仍抛 |
| 8 | 429 重试 | **deadline 内最多重试一次** | 简单；不做主动预算；超时/仍失败返回 false；HTTP 429 非 JSON 也按 `Retry-After` 重试 |
| 9 | 是否持久化去重/输出点 | **不持久化** | Socket Mode 无 cursor；首版接受重启后去重为空；合同不要求 |
| 10 | 连接数 | **单连接** | 单进程单 bot；多连接会让 payload 落到任意连接，增加复杂度 |
| 11 | 是否订阅 `message.channels/groups` | **不订阅** | 避免全频道消息与额外 history scopes；只靠 `app_mention` 满足“群里真正 @bot” |
| 12 | 是否拉 thread 根做引用 | **不拉** | 需要 history scope + API 延迟/权限降级；首版只送正文 |
| 13 | DM 是否剔除 `<@BOTID>` | **不剔除**，只 HTML 解码 + trim | 合同 §3 “DM 文本不按 mention 处理”；DM 只发 `<@BOTID>` 仍进 core |

补充：`connectTimeoutMs` 默认 15000ms 保留；`sendTimeoutMs` 默认 30000ms
保留；不引入 `stateFile`、`sendLimitPerMinute`、`outboundQuote`。

### 11.1 评审 non-blocking 的吸收

| 项 | 决定 | 设计落点 |
|---|---|---|
| N1：`subtype` 误伤真实消息 | 放行 `thread_broadcast` 作为真实用户文本；`me_message` 首版仍忽略；`message_changed`/`deleted` 等继续丢弃 | §6.2、§6.7、§9.3 |
| N2：429 非 JSON / `Retry-After` | API **先看 HTTP 429**，不依赖 body JSON，直接按 `retry-after` 头构造 `RATE_LIMITED`；非 JSON 也重试一次 | §4.4、§7.6、§9.3 |
| N5：`allowedUsers` 文档措辞 | 统一写“Slack member ID（`U…`/`W…`），不是 username/email/显示名”；大小写/去重规则写入 README/protocol | §3.1、§10.3 |
| N6：stop/start 竞态 | `index` 先赋值 runtime 再 `await start`；`stop` 可取消进行中的 start/连接循环；start 返回后不重新赋值 | §4.2、§5.5、§9.3 |
| N7：`link_disabled` 无限重连 | `disconnect.reason=link_disabled` 记 error 并停止连接循环，不再重试 | §5.3、§5.4、§5.7 |
| N9：deadline timer 不可注入 | runtime 注入 `setTimer`/`clearTimer`；hello 超时、send deadline、stop 清理均使用/覆盖 | §4.5、§4.9、§5.5、§7.3、§9.2–§9.4 |
| N10：永久错误无限重试 | `auth.test` 身份字段不全、`apps.connections.open` 非 `wss:` URL 记 error 并停止连接循环；不无限退避 | §5.1、§5.7、§8.1、§9.3 |
| N3：scope 预检 | 若 `auth.test` 的 `x-oauth-scopes` 可读，缺少 `app_mentions:read`/`chat:write`/`im:history` 时 warn；README/protocol 列出 scopes | §10.3、README/protocol |
| N13：插件加载 ≠ bot 上线 | README 明确网络后台重试、鉴权失败停止且只留日志；修 token/scope/app 后重启 | README、§12.1 #13/#14 |

> B1 修订口径（以 lead 要求为准）：`start` 只对 logger/配置/凭据**形状**错误
> 直接抛；`invalid_auth`/`token_revoked` 等运行时鉴权失败由后台连接循环记录
> error 后停止重试，不再抛给插件加载（评审 B1 原文曾建议鉴权失败继续抛，本
> 设计按 lead 的最终指令执行）。

## 12. 风险、限制与真机验证

### 12.1 已知风险/限制

1. **长回答撞限流**：Slack 约 1 条/秒/频道；分段多时可能在
   `sendTimeoutMs` 内完不成，返回 false；可调大 `sendTimeoutMs` 或用 core 的
   `outputIntervalSec` 聚合。
2. **纯文本格式损失**：`mrkdwn:false` 下加粗、代码块、链接 label 不渲染。
3. **无引用上下文**：模型看不到被引用消息原文；只有 thread_ts 关系。
4. **断线丢事件**：ack 后的事件不补拉；Slack 未 ack 的重试由 LRU 去重；
   进程重启去重为空，可能重复处理窗口内旧事件。
5. **token rotation**：不实现 refresh；强制 rotation 的 workspace 需手工更新
   env 并重启。
6. **Node/代理**：依赖 Node ≥22 全局 WebSocket；企业代理环境可能连不上
   Slack HTTPS/WSS；首版不内建代理。
7. **私有频道 scope**：`app_mention` 在私有频道是否只需 `app_mentions:read`
   需真机核对；bot 必须已在频道内。
8. **免费 workspace 额度**：`message_limit_exceeded` 等按普通 send 失败处理。
9. **`app_mention` 正文可能不含 `<@BOTID>`**：仍按 addressed 处理；清洗后为空
   则丢弃（只 @ 不回复）。
10. **`event.thread_ts` 缺失**：thread 内事件理论上应带；缺失时用 `event.ts`
    作为根，可能在频道主时间线开新 thread。
11. **不校验 app_id/team_id**：单 bot 场景可接受；未来多 workspace 需重新设计。
12. **多播/重连竞态**：旧 socket 的迟到帧用 generation 丢弃；重连期间不
    缓存事件。
13. **连接循环不保证恢复**：`invalid_auth`/`token_revoked`/缺 scope/
    `link_disabled` 会停止重试且没有用户可见提示，只能看日志；修好 token/scope/
    app 后需重启进程。
14. **启动期网络失败不阻塞插件**：`start` 已返回但 `ready=false`，用户可能以为
    bot 已上线；日志是唯一线索，首版接受。
15. **DM mention 保留**：DM 正文里的 `<@BOTID>` 会原样进 core，模型看到 Slack
    mention 语法；这是合同要求，不是故障。

### 12.2 真机联调清单

前置：按 analysis §2.4 创建 app，开 Socket Mode，配 scopes/events，生成
app-level token，安装 bot，邀请进测试频道，导出两个环境变量。

- [ ] 私聊 “hello” → 回答出现在 DM 根部；
- [ ] DM 发 `<@BOTID>`（只 mention）→ 仍进 core/有回复，正文不被改写；
- [ ] DM thread 内回复 → 回答留在该 thread；
- [ ] 频道 `@bot` 根消息 → 回答出现在该消息 thread；
- [ ] thread 内再次 `@bot` → 回答留在同一 thread；
- [ ] 频道只 `@bot` 不带正文 → 不回复、core 无输入；
- [ ] bot 自己/其他 bot/系统消息不触发；
- [ ] `allowedUsers` 外用户被忽略；
- [ ] 超长回答分成多条、顺序正确、footer 在最后一条；
- [ ] 无输出点直接 send 返回 false；
- [ ] stop 后不再回复、未完成 send 以 false 结束；start 未完成时 stop 也能取消；
- [ ] token 形状错 → start 报错可读（不回显 token）；
- [ ] token 形状合法但 invalid/token revoke/app-level scope 缺失 → 插件能加载，日志 error 后停止重试、不回复；bot scopes 缺失只 warn，可能静默；
- [ ] 启动时断网 → 插件能加载，按 1/3/5/10/30s 后台重试，网络恢复后收发恢复；
- [ ] 运行中断网/杀连接 → 按 1/3/5/10/30s 重连，重连后收发恢复；
- [ ] 429（脚本连发）在 deadline 内重试或返回 false。

## 13. 实现顺序与完成定义

建议实现顺序：

1. `config.mjs` + `config.test.mjs`（零网络，先锁配置）；
2. `inbound.mjs` + `segment.mjs` + 两个纯函数测试；
3. `api.mjs` + fake fetch 测试；
4. `runtime.mjs`：先 lifecycle/后台连接循环，再 inbound，再 send；
5. `index.mjs` + 导出/缺 logger/stop 幂等测试；
6. 最后补 `README.md`、`protocol.md`，跑全量测试和真机清单。

完成定义（DoD）：

- [ ] `node --test backends/slack/tests/*.test.mjs` 全绿，无网络/无 SDK；
- [ ] `index.mjs` 只导出三个合同函数，`start` 缺 logger 报固定错误；
- [ ] 配置/凭据**形状**错误在联网前失败，错误不含 token；
- [ ] `auth.test`/`apps.connections.open`/hello 的网络/超时/5xx/429 不导致
  `start` reject；后台按 1/3/5/10/30s 重试；鉴权失败记录后停止重试；
- [ ] 入站过滤、DM 保留 mention、群聊剔除 mention、去重、输出点与 §6 一致；
- [ ] 4000 分段、FIFO、并发顺序、429、stop 行为与 §7 一致；
- [ ] start/stop 竞态可取消；stop 幂等；stop 后无 core 调用/无发送；
- [ ] 无新增依赖、无根文件改动（注册项由 lead 加）；
- [ ] 代码评审可逐条对照本文与合同。

## 14. 证据索引

### 14.1 本仓库

| 位置 | 用途 |
|---|---|
| [analysis.md](analysis.md) | Socket Mode/事件/API/风险/未决问题的调研事实 |
| [design-review.md](design-review.md) | 第 3 阶段评审：B1/B2 与 N1/N2/N5/N6/N7/N9 的修订依据 |
| [backend-contract.md](../../../docs/design/backend-contract.md) | 三导出、过滤、输出点、发送/失败、配置、运行态 |
| [architecture.md](../../../docs/design/architecture.md) | 进程/窗口边界、单 bot/单会话、纯文本 |
| [telegram/src/index.mjs](../../telegram/src/index.mjs) | 三导出、logger 校验、stop 幂等、装配 |
| [telegram/src/config.mjs](../../telegram/src/config.mjs) | env 读取、配置校验/冻结、错误不泄密 |
| [telegram/src/api.mjs](../../telegram/src/api.mjs) | 可注入 fetch、HTTP 错误/超时模型 |
| [telegram/src/inbound.mjs](../../telegram/src/inbound.mjs) | 纯函数过滤/清洗/输出字段 |
| [telegram/src/segment.mjs](../../telegram/src/segment.mjs) | 无损分段算法（本项目复制，常量改 4000） |
| [telegram/src/runtime.mjs](../../telegram/src/runtime.mjs) | FIFO、deadline、stop、输出点先于 core |
| [telegram/docs/README.md](../../telegram/docs/README.md) | 用户文档结构 |
| `src/backends.mjs` | 需要在 `BACKENDS` 注册 `slack` |
| `src/port.mjs` | backend 通过相对路径导入 `imi_core_input` |

### 14.2 dsh-im 参考实现（只读）

| 位置 | 用途 |
|---|---|
| `src/channels/slack/slack-api.mjs:196-204` | `xoxb-` / `xapp-` 形状校验 |
| `src/channels/slack/slack-api.mjs:236-246` | `auth.test` / `apps.connections.open` |
| `src/channels/slack/slack-api.mjs:285-307` | `chat.postMessage` 字段（mrkdwn/unfurl/thread_ts） |
| `src/channels/slack/slack-api.mjs:521-575` | 429 `Retry-After`、`ok !== true` 判断 |
| `src/channels/slack/slack-runtime.mjs:10` | 重连退避 `[1s,3s,5s,10s,30s]` |
| `src/channels/slack/slack-runtime.mjs:40-53` | HTML 实体解码、mention 剔除 |
| `src/channels/slack/slack-runtime.mjs:163-210` | DM/app_mention 归一化、bot/subtype 过滤、thread |
| `src/channels/slack/slack-runtime.mjs:661-762` | open、hello、ack、disconnect、app_id 校验 |
| `src/channels/slack/slack-runtime.mjs:764-804` | 重连调度、stop |
| `test/channels/slack/slack.test.mjs:1239-1359` | Socket Mode 的 hello/ack/stop 测试形态 |

### 14.3 官方文档

- Socket Mode：<https://docs.slack.dev/apis/events-api/using-socket-mode/>
- Events API（3 秒 ack、`event_callback`）：<https://docs.slack.dev/apis/events-api/>
- `chat.postMessage`（4000 建议/40000 硬上限、`thread_ts`、mrkdwn）：<https://docs.slack.dev/reference/methods/chat.postMessage/>
- `apps.connections.open`：<https://docs.slack.dev/reference/methods/apps.connections.open/>
- `auth.test`：<https://docs.slack.dev/reference/methods/auth.test/>
- `message.im`：<https://docs.slack.dev/reference/events/message.im/>
- `app_mention`：<https://docs.slack.dev/reference/events/app_mention/>
