# 钉钉（DingTalk）backend 实现方案

> 状态：已按 [design-review.md](design-review.md) 修订（B1–B3，吸收 N4/N5/N7–N10/N12/N13），
> 待复审。本文是 `backends/dingtalk` 首版（纯文本 IM 网关）的实现方案，依据：
>
> - [backend 合同](../../../docs/design/backend-contract.md)
> - [调研文档 analysis.md](analysis.md)
> - `backends/telegram`（生命周期 / 分段 / 发送队列模板）、`backends/feishu`（平台 SDK 懒加载模板）
> - 参考实现 [`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im)（只读；只核对 Stream / 回调 / sessionWebhook / token 细节）
>
> 本文只做设计，不含实现代码；实现阶段按本文产出 `src/*.mjs`、`tests/*.test.mjs`、
> `docs/README.md`、`docs/protocol.md`。**不改根文件**，根文件集成项见第 9 节。

## 0. 决策摘要

- 接入方式：钉钉企业内部应用 + 机器人 + **Stream Mode**（`dingtalk-stream@2.1.4` 懒加载，
  可注入 factory）。
- 首版只做**纯文本**：一条用户气泡一次 `imi_core_input`；出站只走被动 `sessionWebhook`。
- 模块 7 个：`index` / `config` / `stream` / `api` / `runtime` / `inbound` / `segment`；
  不引入 state、login、quote、card 等额外分层。
- 群聊 @ 判定只用平台字段 `isInAtList === true`；正文最多剔除**开头一个** `@token`。
- 文本上限硬编码 **4000 个 UTF-16 单元**，采用 Telegram 式**无损**分段。
- 保持 SDK `autoReconnect:false`；初始连接与断线恢复由 backend 的**最小连接循环**负责
  （不是多层 supervisor），退避 1/3/5/10/30s（见 4.3/4.6）。
- `start` 只校验 logger/配置/凭据/依赖、注册 listener、启动后台连接循环，**立即返回**；
  `ready=false`，网络失败/超时后台重试，不阻塞插件 apply（见 4.2）。
- webhook 过期：入站已知过期就丢弃；出站发送前已知过期直接 `false`；不做刷新、不降级到主动 API。
- 去重只在内存（LRU 1000），不落盘。
- 测试全部用 fake Stream client / fake fetch，不联网、不安装 SDK、不绑定全局 core 端口。

## 1. 目标与非目标

### 1.1 目标

1. 实现合同规定的三个导出：`imi_backend_start(config, context)`、`imi_backend_stop()`、
   `imi_backend_send(text)`；`index.mjs` 只导出这三个函数。
2. 用一个 DingTalk 企业内部应用机器人接入 Stream Mode：收私聊文本、收群里真正 @bot 的文本。
3. 入站完成：ACK、JSON 解析、群聊 @ 判定、`allowedUsers`、自消息/系统消息/非文本过滤、
   前导 `@bot` 剔除、引用文本拼装、`msgId` 去重、输出点更新。
4. 出站完成：access token 获取与缓存、`sessionWebhook` 文本发送、4000 UTF-16 无损分段、
   FIFO 单消费者、并发保序、发送 deadline、失败返回 `false`。
5. 生命周期满足：`start` 只校验/注册/启动后台连接循环并立即返回，不阻塞 apply；初始连接
   与断线恢复都在后台完成；`stop` 幂等、取消循环、断开连接、清空队列、返回后不再调用
   `imi_core_input`。
6. 安全：`clientSecret` / access token / 完整 webhook URL 不进日志、不进错误文案、不落盘。
7. 可测试：平台 SDK 与 HTTP 均可注入；离线测试覆盖合同关键行为。

### 1.2 非目标（首版明确不做）

- **AI Card / 互动卡片**：不订阅 `TOPIC_CARD`，不做卡片创建、更新、流式编辑、卡片回调。
- **流式输出**：不做草稿、增量编辑、打字机效果；一条逻辑消息只发最终文本。
- **媒体**：不做图片、文件、语音、视频、富文本（`richText`）的收发；纯附件气泡忽略，
  引用附件不下载，只尝试拼引用中的文本。
- **多 bot**：一个进程只加载一个 backend、只登录一个机器人；不做扫码注册、凭据存储、
  bot 管理、多账号 profile 内切换。
- **主动 robot API**：不调用 `groupMessages/send`、`oToMessages/batchSend`，不保存稳定目标，
  不做 webhook 过期后的主动兜底。
- **持久化去重**：不写 state 文件；重启后去重表为空。
- **可靠性附加功能**：连接恢复只做单层连接循环，不做 supervisor/监控面板；不做发送重试、
  断线补发、webhook 刷新、跨 turn 队列、消息重放。
- **DSH 语义**：不实现会话、命令、审批/问卷解析；只把文本交给 core。
- **出站引用 / @发送者**：不提供 `outboundQuote`，不发送 `at` 字段，不渲染 Markdown。

## 2. 配置

### 2.1 配置表

| 键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `clientIdEnv` | string | `DSH_IMI_DINGTALK_CLIENT_ID` | 读取 Client ID（AppKey）的环境变量名；非空字符串 |
| `clientSecretEnv` | string | `DSH_IMI_DINGTALK_CLIENT_SECRET` | 读取 Client Secret（AppSecret）的环境变量名；非空字符串 |
| `allowedUsers` | string[] | `[]` | 发送者白名单；空数组 = 不限制；每项为非空字符串（数字会转成字符串），去重 |
| `sendTimeoutMs` | integer | `30000` | 一条逻辑消息从 `send()` 入队到结束的总预算（毫秒） |
| `connectTimeoutMs` | integer | `15000` | **单次**连接尝试（`connect()` + 等 socket open）的预算（毫秒）；失败后后台退避重试 |
| `apiBaseUrl` | string | `https://api.dingtalk.com` | access token 接口根地址；可选；只允许 **HTTPS + `dingtalk.com`/子域 + 443 + 无凭据/query/hash**（token 请求体含 secret，不能指向任意主机） |

明确不提供 / 明确拒绝的键：

- `outboundQuote`：首版行为恒为 `none`。为避免静默忽略，`parseBackendConfig` 对
  `outboundQuote` **存在且不等于 `'none'`** 的值直接抛错；`none` 或不写均可。
- `stateFile` / `requestTimeoutMs` / `reconnectMs` / `botName` / `maxChars`：首版不提供，
  分别由「无持久化」「send 剩余预算」「硬编码退避表」「无稳定机器人显示名」「硬编码 4000」替代。

硬编码常量（不放配置）：

| 常量 | 值 | 位置 |
|---|---|---|
| `DINGTALK_TEXT_MAX` | `4000` UTF-16 单元 | `segment.mjs` |
| `MAX_QUOTE_CHARS` | `2000` UTF-16 单元 | `inbound.mjs` |
| `MAX_SEEN_IDS` | `1000` | `runtime.mjs` |
| `READINESS_POLL_MS` | `25` ms | `runtime.mjs`（测试可注入更小值） |
| `RECOVERY_POLL_MS` | `5000` ms | `runtime.mjs`：连接正常时发现断线的轮询间隔 |
| `RETRY_DELAYS_MS` | `[1000, 3000, 5000, 10000, 30000]` | `runtime.mjs`：连接失败退避表，封顶 30s |
| `STOP_WAIT_MS` | `2000` ms | `runtime.mjs`：stop 等待 loop 退出的上限 |
| `TOKEN_REFRESH_SKEW_MS` | `60000` ms | `api.mjs` |
| `MIN_TOKEN_TTL_MS` | `1000` ms | `api.mjs` |

### 2.2 校验规则

`parseBackendConfig(raw, { env = process.env } = {})`：

1. `raw` 必须是普通对象（非 `null` / 非数组），否则
   `Error('dsh-imi dingtalk: invalid config: expected an object')`。
2. `clientIdEnv` / `clientSecretEnv`：缺省用默认名；显式给值时必须是非空字符串，trim 后使用。
3. 从 `env[clientIdEnv]` / `env[clientSecretEnv]` 读取；trim 后为空按缺失处理，直接抛：
   - `dsh-imi dingtalk: missing clientId in env "<name>"`
   - `dsh-imi dingtalk: missing clientSecret in env "<name>"`
   错误里**只出现变量名，不出现值**。
4. `allowedUsers`：必须是数组；每项是 trim 后非空的字符串，或安全正整数（转字符串）；
   其他类型、空字符串、纯空白、含 NUL 的项都抛
   `dsh-imi dingtalk: invalid config "allowedUsers": expected an array of user ids`；
   保序去重。
5. `sendTimeoutMs` / `connectTimeoutMs`：必须是正整数（`Number.isInteger` 且 `> 0`），否则抛
   `dsh-imi dingtalk: invalid config "<key>": expected a positive integer (milliseconds)`。
6. `apiBaseUrl`：可选；用 `api.mjs` 的 `normalizeApiBaseUrl` 校验：`https:`、无
   username/password、无 query/hash、端口空或 443、host 为 `dingtalk.com` 或其子域；
   规范化为带结尾 `/` 的字符串。非法/非钉钉域时抛
   `dsh-imi dingtalk: invalid config "apiBaseUrl": expected a trusted DingTalk HTTPS URL`。
7. `outboundQuote`：不写或 `"none"` → 忽略；写其他值（尤其 `last-input`）→ 抛
   `dsh-imi dingtalk: invalid config "outboundQuote": only "none" is supported`，
   避免“配置了但被静默忽略”。
8. 未知键忽略（与仓库其他 backend 一致）。
9. 返回冻结对象，形状固定为：
   ```js
   Object.freeze({
     clientId, clientSecret,                 // 只在内存；不落盘、不日志、不 stringify 到错误
     allowedUsers: Object.freeze([...]),     // 内部数组也冻结
     sendTimeoutMs, connectTimeoutMs, apiBaseUrl,
   })
   ```
10. 凭据只存在内存配置/API 闭包里；不写日志、不写文件、不回显。

### 2.3 YAML 示例

```yaml
config:
  backend: dingtalk
  clientIdEnv: DSH_IMI_DINGTALK_CLIENT_ID
  clientSecretEnv: DSH_IMI_DINGTALK_CLIENT_SECRET
  allowedUsers: []          # 建议生产环境填写，空 = 任何人都能驱动本机 agent
  sendTimeoutMs: 30000
  connectTimeoutMs: 15000
  apiBaseUrl: https://api.dingtalk.com
```

## 3. 文件与模块

```text
backends/dingtalk/
├── docs/design.md            # 本文
└── src/
    ├── index.mjs             # 装配：三导出 + 单例 + logger 校验
    ├── config.mjs            # 环境变量/键校验，返回 frozen config
    ├── stream.mjs            # 懒加载 dingtalk-stream、DWClient 工厂、ready 判定
    ├── api.mjs               # access token 缓存、sessionWebhook 校验、文本 POST
    ├── inbound.mjs           # 纯函数：字段归一化、@ 剔除、引用拼装
    ├── segment.mjs           # 纯函数：4000 UTF-16 无损分段
    └── runtime.mjs           # 生命周期、入站落点、输出点、去重、FIFO 发送队列
```

### 3.1 模块职责与依赖

| 文件 | 职责 | 依赖 |
|---|---|---|
| `index.mjs` | 校验 `context.logger`；解析配置；创建 api/runtime；只导出三个合同函数；`start` 失败时清理 | `src/port.mjs`、`config`、`api`、`runtime`、`stream` |
| `config.mjs` | 读 env、校验键、冻结配置；不回显 secret | `api.mjs`（只复用 `normalizeApiBaseUrl`） |
| `stream.mjs` | **唯一**动态 `import('dingtalk-stream')` 的地方；`createStreamClient` 工厂；`streamIsOpen` / `waitForStreamOpen` / `classifyConnectError`（安全错误分类） | `dingtalk-stream`（仅运行时动态 import） |
| `api.mjs` | 纯网络层：token 获取/缓存、URL 白名单校验、`{msgtype:text}` POST、错误分类；不依赖 logger | 全局 `fetch`（可注入） |
| `inbound.mjs` | 纯函数：`data` 对象 → 归一化候选；群 chat @/前导 mention；引用内容归一化与引用块 | 无 |
| `segment.mjs` | 纯函数：无损分段 | 无 |
| `runtime.mjs` | 状态机、连接循环（初始 + 断线恢复）、回调 ACK 顺序、白名单/去重/输出点、队列、deadline、失败语义 | `inbound`、`segment`、`api.normalizeSessionWebhook`、`stream.streamIsOpen/classifyConnectError` |

`index.mjs` 不承载业务逻辑；`api` 不感知 DSH；`inbound`/`segment` 不发起 I/O。

依赖方向：

```text
index ──► config
  │        └──► api (normalizeApiBaseUrl)
  ├──► api
  ├──► stream
  └──► runtime ──► inbound / segment / api (normalizeSessionWebhook) / stream (streamIsOpen)
```

### 3.2 模块接口（实现时保持这些签名）

```js
// config.mjs
export function parseBackendConfig(raw, { env = process.env } = {})
  // -> Object.freeze({ clientId, clientSecret, allowedUsers: Object.freeze([]),
  //                    sendTimeoutMs, connectTimeoutMs, apiBaseUrl }) | throw

// stream.mjs
export const STREAM_PACKAGE = 'dingtalk-stream'
export async function loadStreamModule(importModule = (s) => import(s))
  // -> { DWClient, TOPIC_ROBOT } | throw 清晰缺依赖错误
export async function createStreamClient({ clientId, clientSecret, loadModule = loadStreamModule })
  // -> { client, topic }；DWClient 选项 autoReconnect:false, keepAlive:true, debug:false
export function streamIsOpen(client)
  // connected===true -> true；connected===false -> false（SYSTEM disconnect 也可靠）；
  // connected 未知时才回退 socket.readyState===1
export function classifyConnectError(error)
  // -> { code, status?, auth }；只读数字 status 和 code/name，不携带原始错误
export async function waitForStreamOpen(client, { deadline, now, sleep, pollMs, signal })

// api.mjs
export const DEFAULT_API_BASE_URL = 'https://api.dingtalk.com'
export function normalizeApiBaseUrl(value) // -> string | throw
export function normalizeSessionWebhook(value) // -> canonical URL string | throw
export function createDingtalkApi({ clientId, clientSecret, apiBaseUrl, fetchImpl = fetch, now = Date.now })
  // apiBaseUrl 必须经 normalizeApiBaseUrl（可信钉钉 HTTPS）；返回 sendText(...)

// inbound.mjs
export function normalizeInbound(message)
  // -> { msgId, conversationType: 'direct'|'group', senderId, text, sessionWebhook, webhookExpiresAt } | null
export function buildQuote(message, { maxChars = 2000 } = {})
export function stripLeadingMention(text)

// segment.mjs
export const DINGTALK_TEXT_MAX = 4000
export function segmentText(text, max = DINGTALK_TEXT_MAX) // -> string[]

// runtime.mjs
export function createRuntime({
  config, logger, sendInput, api, streamFactory,
  now = () => Date.now(), sleep = defaultSleep, pollMs = 25,
  recoveryPollMs = 5000, retryDelaysMs = [1000, 3000, 5000, 10000, 30000],
  stopWaitMs = 2000,
}) // -> { start(), stop(), send(text) }
```

### 3.3 为什么保留 `segment.mjs`，不再拆 `quote.mjs` / `state.mjs`

- `segment.mjs` 只有约 50 行，是无状态纯函数，但「不拆代理对/CRLF、保 footer 尾行、无损 join」
  规则容易写错，独立模块便于单测；把它内联进 runtime 只会让队列代码更难读。它不是抽象层。
- 不单独拆 `quote.mjs`：引用拼装与入站过滤共享 `message.text.repliedMsg` 的归一化，
  放 `inbound.mjs` 一个纯函数即可，避免为 30 行代码增加模块。
- 不建 `state.mjs`：首版无持久化、无 cursor、无 seen 落盘；去重表就是 runtime 里的数组 + Set。

## 4. 生命周期

### 4.1 状态与标志

runtime 内部标志：

- `started`：listener 已注册、允许入站；`start` 成功后到 `stop` 前一直为 true。
- `ready`：Stream socket 当前是否可用；只用于日志/诊断，不暴露给 core，也不作为 `send` 门禁。
- `stopped`：终态；一旦置位，不再 ACK、不再调 core、不再发起 connect。
- `loopController` / `loopPromise`：后台连接循环及其 AbortController。
- `connectPending`：当前那次 `client.connect()` 是否仍在途；保证同一 client 上不并发 connect。
- `retryIndex`：退避下标；连接成功后归零。
- `output` / `seen` / `queue` / `pumping` / `currentItem`：与 5/6 节一致。

| 状态 | 进入条件 | 行为 |
|---|---|---|
| `idle` | 进程启动 / 未 start | `send` → false |
| `starting` | `index.start` 已进入、`runtime.start` 尚未返回 | runtime 已发布；只做校验/注册，立即返回；`send` → false |
| `connecting` | listener 已注册、后台循环尚未成功 | `started=true`、`ready=false`；连接失败按退避重试；回调若到达正常处理 |
| `connected` | 循环观察到 `streamIsOpen(client)` | `ready=true`；入站/出站正常；循环每 `recoveryPollMs` 检查一次断线 |
| `stopped` | `stop` 或 start 失败清理 | 不再 ACK/不调 core；`send` → false |

`ready=false` 不阻塞 `send`：出站只依赖最后一条入站的 `sessionWebhook`，走独立 HTTP，
与 Stream socket 无关；断线重连期间只要 webhook 未过期，`send` 仍可能成功。
`start` 返回时不保证 `ready=true`，这是 B2 的明确取舍。

### 4.2 `start` 流程（不等待连接）

```text
imi_backend_start(config, context)
1. logger = context?.logger；缺失 -> throw Error('imi_backend_start: missing context.logger')
2. runtime 已存在或 starting -> throw Error('dsh-imi dingtalk: backend already started')
3. starting = true
4. parsed = parseBackendConfig(config)            // 配置/凭据错误直接抛
5. api = createDingtalkApi({ clientId, clientSecret, apiBaseUrl })
6. next = createRuntime({ config: parsed, logger, sendInput: imi_core_input, api,
                          streamFactory: createStreamClient })
7. runtime = next     // 先发布：握手窗口内到达的入站消息若触发 core send，不会落到 null
8. await next.start()                            // 只做校验/注册 + 启动后台循环，不等待网络
9. finally starting = false；catch 时 runtime = null、await next?.stop()，再原样抛出
```

`runtime.start()`：

1. `started` / `stopped` 守卫。
2. `const created = await streamFactory({ clientId, clientSecret })`：
   - `stream.mjs` 动态 `import(STREAM_PACKAGE)`；缺失时抛
     `dsh-imi dingtalk: missing dependency dingtalk-stream; run "npm install" in the dsh-imi source directory`。
   - 校验 SDK 导出 `DWClient`（function）与 `TOPIC_ROBOT`（非空 string）。
   - `new DWClient({ clientId, clientSecret, autoReconnect: false, keepAlive: true, debug: false })`。
     **显式 `debug:false`**：SDK 在 debug 模式会打印含 `clientSecret` 的 config；不能依赖默认值。
   - 工厂返回 `{ client, topic: TOPIC_ROBOT }`。
   - **绝不在模块顶层 import `dingtalk-stream`**：没装依赖时，未选中该 backend 的进程和
     本 backend 的全部离线单测都必须能正常 import。
3. 校验 client 具备 `registerCallbackListener` / `connect` / `disconnect` /
   `socketCallBackResponse`，topic 非空；否则抛
   `dsh-imi dingtalk: stream factory returned an invalid client`。
4. `client.registerCallbackListener(topic, onCallback)`。**必须在 `connect()` 前注册**：
   SDK 在换 gateway endpoint 时一次性上报 `subscriptions`，connect 之后注册的 topic 不会生效；
   重连后 listener 仍保留（同一个 client）。
5. `started = true`；`ready = false`。若此时已 `stopped`（极端的 start 期间 stop），
   按失败路径 best-effort `disconnect()` 并抛 `dsh-imi dingtalk: runtime stopped during start`，
   不启动连接循环。
6. 创建 `loopController = new AbortController()`；
   `loopPromise = connectionLoop(loopController.signal)`，**不 await**；
   `loopPromise.catch(...)` 只 log，避免 unhandled rejection。
7. `log info('started; connecting in background')`，立即返回。

`start` 的 fail-fast 范围**仅限**：logger 缺失（index）、配置/凭据非法（config）、SDK 缺失/
导出非法、client 形状非法、listener 注册抛错。**连接/网络/ready 超时绝不抛给 index**，
由后台循环重试。`start` 不做任何网络 I/O，因此不会阻塞插件 apply。若第 3/4 步抛错，
对已创建的 client 做一次 best-effort `disconnect()` 再抛出。

### 4.3 连接循环（初始连接 + 运行期恢复）

连接循环是首版**唯一**的重连机制，只有 `while + 退避`，不引入 supervisor/状态机分层。

```text
connectionLoop(signal):
  retryIndex = 0
  while (!stopped && !signal.aborted):
    if (streamIsOpen(client)):
      if (!ready) { ready = true; retryIndex = 0; log info('connected') }
      await sleep(recoveryPollMs, signal)       // 连接正常时周期检查
      continue
    if (ready) { ready = false; log warn('stream disconnected; reconnecting') }
    if (connectPending):
      await sleep(recoveryPollMs, signal)       // 上一轮 connect 未 settle，不并发发起
      continue
    try:
      if (client.socket): try client.disconnect() catch log warn   // 清理半开/陈旧 socket
      deadline = now() + connectTimeoutMs        // 单次尝试的总预算，不拆成两段
      task = Promise.resolve().then(() => client.connect())
      connectPending = trackConnect(task)        // settle 后按约定 4 清理，再清空
      await withDeadline(task, deadline, signal)
      await waitForStreamOpen(client, { deadline, signal, now, sleep, pollMs })
      ready = true; retryIndex = 0; log info('connected')
    catch (error):
      if (signal.aborted || stopped) break       // stop 打断 sleep/connect，不再退避
      failure = classifyConnectError(error)      // { code, status?, auth }
      ready = false
      if (failure.auth):
        log error('stream authentication failed; reconnect stopped')
        break                                    // 认证错误不无限重试
      delay = retryDelaysMs[min(retryIndex, retryDelaysMs.length - 1)]
      retryIndex += 1
      log warn(`stream connect failed (${failure.code}); retrying in ${delay}ms`)
      await sleep(delay, signal)
```

实现约定（N7）：

1. `streamIsOpen` 判定：`client.connected === true` → true；`client.connected === false` → false
   （**优先于** `socket.readyState`，这样 SDK 的 `SYSTEM disconnect` 只把 `connected=false`、
   socket 仍 OPEN 时也能触发恢复）；只有 `connected` 未知时才回退 `socket.readyState === 1`。
2. `client.connect()` **一结束就 resolve、早于 socket open**，所以必须再等 `streamIsOpen`。
3. **同一 client 上最多一个在途 `connect()`**：`connectPending` 未清空时循环只 sleep 观察，
   不发起新连接。超时不算 settle：底层 SDK 调用不可取消，`connectPending` 保持到它真正
   resolve/reject；这段时间循环只做周期检查，避免两个 socket 互相覆盖。
4. 超时/中止后的迟到 settle：一旦本次尝试已判定失败（`withDeadline` 超时或 signal
   abort），该 `connect()` 真正 settle 后**统一做一次 best-effort `disconnect()`**——无论
   socket 是否已打开，都不接管这个半途连接；清理完成后才清空 `connectPending`，循环下一轮
   重新 `connect()`。迟到回调只做清理，不重新进入业务逻辑，不抛错；所有分支都 `catch`，
   不允许 unhandled rejection。stop 期间的迟到 settle 同样只做这个清理。实现上用
   `attemptAbandoned` 标志区分「正常 settle」与「已超时/被 abort 后 settle」。
5. `withDeadline` / `sleep` 的 timer 全部 `unref`；`withDeadline` 同时监听 `signal`，
   `sleep(ms, signal)` 必须可被 stop 中断。监听器在 settle 后移除。
6. 首次尝试立即执行；失败后退避依次 `1s / 3s / 5s / 10s / 30s`，之后固定 30s；
   任意一次成功（`streamIsOpen`）后 `retryIndex` 归零。退避表硬编码，测试通过注入
   `retryDelaysMs` 控制。
7. 连接正常后每 `recoveryPollMs`（默认 5000ms）检查一次 `streamIsOpen`。SDK socket close
   会把 `connected` 置 false；`keepAlive:true` 在连续无 pong 时 `terminate()` 半死连接，
   随后 close；两种情况都在一个轮询周期内被发现并进入重连。**不 hook SDK 内部 socket
   事件**（避免依赖其私有实现）：close / `SYSTEM disconnect` 都通过 `connected` 状态统一识别。
8. 重连前若 `client.socket` 存在，先 best-effort `disconnect()` 清理陈旧 socket
   （尤其 `SYSTEM disconnect` 不会自动关 socket）；首次连接没有 socket，跳过。
9. **认证错误策略**：connect 失败若是 HTTP 401/403（axios error 的 `response.status`），
   `classifyConnectError` 标记 `auth=true`；循环记一次 `error` 日志后 `break`，不再重试。
   凭据错误不是瞬态，无限重试只会刷日志；用户修 env 后重启进程。其他网络/超时错误无限重试。
10. 错误日志只使用 `classifyConnectError` 产出的安全 `code` / `status`；**不打印**原始
    SDK/axios error（其 config 可能带 `clientSecret`），也不把原始错误挂到对外错误对象。

`classifyConnectError(error)` 约定（`stream.mjs`）：

- `status = Number(error?.response?.status ?? error?.status)`；有限整数才保留；
- `auth = status === 401 || status === 403`；
- `code` 取 `error.code`/`error.name` 中和 `/^[A-Za-z0-9_.:-]{1,80}$/` 匹配的字符串，
  否则 `'CONNECT_FAILED'`；本地超时错误为 `'ETIMEDOUT'`；
- 不读取/不返回 `message`、`config`、`cause`。

### 4.4 `stop` 流程

```text
imi_backend_stop()
1. current = runtime; runtime = null       // 之后的 send 立即 false
2. if (!current) return
3. await current.stop()

runtime.stop():
1. if (stopped) return                     // 幂等
2. stopped = true; started = false; ready = false   // 同步；之后回调入口直接 return
3. loopController?.abort()                 // 打断 sleep / waitForStreamOpen
4. currentItem?.controller.abort(); settle(currentItem, false)
5. queue.splice(0) 全部 settle(false)，清 timer
6. output = null；seen/seenSet 可清空
7. const loop = loopPromise; loopPromise = null; loopController = null
8. try { await client?.disconnect() } catch { log warn }
9. 最多等待 loop 退出 stopWaitMs（默认 2000ms）；超时不阻塞进程退出
```

- 先置 `stopped` 再 abort/disconnect：stop 返回后到达的 SDK 回调在入口直接返回，不 ACK、不调 core。
- 未完成 send 全部以 `false` resolve；`stop` 不等待网络请求自然结束（abort 后立即 settle）。
- 不碰 DSH 会话、不写状态文件。
- SDK 的 `disconnect()` 是同步方法（内部 `socket.close()`），`await` 兼容 thenable 即可。
- 如果 stop 时 SDK `connect()` 仍在途且不可取消：loop 不会再发起新的 connect；
  该调用迟到 settle 时只做 4.3 第 4 条的 socket 清理（一次 `disconnect`），不进入重连循环、
  不调 core。这是 SDK 没有取消 API 时的收尾，不是恢复活动。
- 已 `stop` 后再调 `stop` 是 no-op；`start` 失败路径复用同一套清理。

### 4.5 为什么没有入站队列

入站回调在 SDK 的 EventEmitter 同步栈里完成：ACK → JSON parse → 过滤/拼装 → 更新输出点 →
同步调用 `sendInput`（`void imi_core_input(text)`，返回的 Promise 只挂 `.catch`）。
中间没有 `await`，因此 `stop()` 不可能插在「检查 stopped」和「调用 core」之间，
满足「stop 返回后不再调用 `imi_core_input`」。`imi_core_input` 自身串行处理排队/followup。

### 4.6 重连语义与边界

- **保持 SDK `autoReconnect:false`**：如果开启 SDK 托管，2.1.4 的 close handler 只做
  `setTimeout(connect, 1000)` 一次性 best-effort 重试，且没有 catch 该 Promise 的 rejection；
  网络仍不可用时 `getEndpoint()` reject 可能变成 unhandled rejection（Node 22 默认可能退出进程），
  并且失败后不会再调度。它也不能覆盖 `SYSTEM disconnect`（只置 `connected=false`）。
  因此重连统一由 4.3 的后台循环负责，SDK 的重连路径保持关闭。
- `keepAlive:true`：SDK 每约 8s 发 WS ping，连续无 pong 会 `terminate()`；这负责发现半死连接，
  close 后 `connected=false`，交给后台循环恢复。
- 断线来源统一视为 `streamIsOpen(client) === false`：socket close、`SYSTEM disconnect`、
  keepAlive terminate、服务端重启等；循环在 `recoveryPollMs` 内发现并重连。
- 连接循环只有**一层**：`while + 固定退避表`；没有状态机、监控面板、手动重连 API、
  多级 supervisor、持久化连接状态。
- 认证错误停止重试并记 error 日志；网络/超时错误无限重试（封顶 30s）。两种策略都写进
  README/protocol。
- `start` 已返回不代表已连接：`ready` 只写日志，core 无感知；入站消息只有真正到达时才处理。

## 5. 入站

### 5.1 回调信封与 ACK

listener 收到的对象形状：

```json
{
  "headers": { "messageId": "stream-callback-id", "topic": "/v1.0/im/bot/messages/get" },
  "data": "{\"msgId\":\"...\",\"conversationType\":\"1\",...}"
}
```

处理顺序（同步，不 await）：

1. `if (!started || stopped) return`（stop 后不 ACK、不处理）。
2. `headers.messageId` 是 **Stream 传输层 id**，不是业务 `msgId`。存在就立即
   `client.socketCallBackResponse(messageId, { success: true })`；整段包 `try/catch`，
   失败只 `log warn`，继续处理。
3. `data`：字符串 → `JSON.parse`；对象 → 直接用；数组/`null`/解析失败 → `log warn` +
   丢弃（坏包不能中断连接）。ACK 已经在解析前完成。
4. 进入 `normalizeInbound` / 过滤 / core；任何未预期异常用 listener 最外层 `try/catch` 捕获，
   只 log，不把异常抛回 SDK EventEmitter。

> ACK 必须在业务处理之前：服务端约 60s 收不到响应会重推；先跑 core 再 ACK 会产生重复输入。
> 重复回调再由 `msgId` 去重兜底。

### 5.2 字段与过滤顺序

`data` 解析后的机器人消息字段：

| 字段 | 用途 | 首版处理 |
|---|---|---|
| `msgId` | 业务消息 id | 必填；内存 LRU 去重 |
| `conversationType` | `"1"` 私聊 / `"2"` 群聊（也见 number） | `String()` 归一化；只接受 1/2 |
| `isInAtList` | 群聊是否 @ 了机器人 | 群聊必须 `=== true` |
| `senderStaffId` | 企业内部发送者 id | 白名单首选 |
| `senderId` | 发送者 id | `senderStaffId` 缺失/空时兜底 |
| `chatbotUserId` | 机器人自己的用户 id | 防御性自消息过滤 |
| `conversationId` | 会话 id | **首版不使用**（无主动 API，不作为输出点） |
| `sessionWebhook` | 被动回复地址 | 必填；可信 URL 校验；输出点 |
| `sessionWebhookExpiredTime` | webhook 过期时间（ms） | 接受 number/数字字符串；缺失/非法按未知（`null`）；已知过期则丢弃 |
| `msgtype` | 消息类型 | 只接受 `text`（大小写归一化） |
| `text.content` | 正文 | 字符串；群聊先剔除前导 mention |
| `text.isReplyMsg` | 是否引用回复 | 仅 `=== true` 时尝试拼引用 |
| `text.repliedMsg` | 引用快照 | 先归一化 `content`（对象/JSON 字符串/普通字符串），只提取文本，不下载附件 |

`normalizeInbound(message)` 过滤顺序（返回 `null` 即丢弃）：

1. `message` 是普通对象；`msgId` 非空字符串。
2. 发送者 id = trim 后的 `senderStaffId || senderId`；缺失丢弃。
3. `chatbotUserId` 存在且等于发送者 id → 丢弃（自消息防御）。
4. `conversationType` 归一化为 `"1"` / `"2"`；其他丢弃。
5. 群聊：`message.isInAtList === true` 才继续；否则丢弃。**不扫描正文里的 `@` 字样**。
6. `String(msgtype).toLowerCase() === 'text'`；否则丢弃（`picture`/`file`/`richText` 等
   即使有 `text` 字段也不混入）。
7. `text.content` 必须是字符串。
8. 群聊：剔除**开头一个** mention token；私聊不剔除。
9. `trim()` 后为空 → 丢弃（只 @、纯空白、纯表情）。
10. 引用块（见 5.4）与正文拼接；返回候选对象（还不做白名单/去重/输出点）。

`runtime` 继续：

11. `allowedUsers` 非空且不包含 `senderId` → log info + 丢弃；不移动输出点、不调 core。
12. `normalizeSessionWebhook(sessionWebhook)` 失败 → log warn + 丢弃（无可信回复地址）。
13. `webhookExpiresAt !== null && webhookExpiresAt <= now()` → log info + 丢弃。
    `webhookExpiresAt` 由 `normalizeExpiry` 得到：数字或数字字符串 → 有限数字；其他 → `null`
    （未知，仍尝试发送）。本地时钟偏差可能误判过期，首版接受并在 README 提示。
14. `msgId` 已 seen → 丢弃（ACK 已完成）。
15. 记住 `msgId`（LRU 1000），更新输出点，同步调用 `sendInput(text)`。

### 5.3 群聊 @ 与前导 mention 剔除

- 私聊（`"1"`）：所有文本都算 addressed。
- 群聊（`"2"`）：只认 `isInAtList === true`；@all 是否置 true 未真机确认，首版会按 true 处理。
- 剔除只在群聊、且只在 `isInAtList === true` 时执行：
  ```js
  body = body.replace(/^\s*@[^\s@]+\s*/u, '')
  ```
  只删开头**一个** `@非空白串` 及其后空白；不全局替换，避免误删正文里其他人的 `@`；
  引用块里的 `@` 不删。
- 已知偏差：合同要求「群里剔除 bot 的 mention（所有出现）」，钉钉回调没有稳定的机器人显示名，
  首版只能做前导 token 启发式。若正文不含 mention，正则不会命中，是无害的；若真机发现
  mention 不在开头，再评估可选 `botName`（首版不做）。

### 5.4 引用拼装

仅当 `message.text.isReplyMsg === true` 且 `message.text.repliedMsg` 是对象时处理。
`text.repliedMsg` 是运行时字段，`content` 可能是对象、JSON 字符串或普通字符串，必须先
**归一化再取文本**（B3）：

```js
// inbound.mjs 纯函数
function normalizeRepliedContent(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  if (candidate.startsWith('{') || candidate.startsWith('[')) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* 不是合法 JSON，按普通字符串处理 */ }
  }
  return { text: value } // 普通字符串按文本处理；JSON 数组/原始值不做对象归一化
}
```

取文本优先级（全部作用于归一化后的对象）：

1. `content.text` 是非空字符串；
2. `content.richText` 是数组：逐条取
   - `entry` 本身是字符串；
   - `entry.text` 是字符串；
   - `entry.text.content` 是字符串；
   - `entry.type` 为 `text` 且 `entry.content` 是字符串；
   按 `\n` 连接；不下载图片/文件条目；
3. 兜底 `content.summary` / `content.title`（非空字符串）；
4. 都没有 → 引用为空，省略引用块（纯附件引用不影响正文）。
   外层 `msgType/msgtype` 不再作为“是否尝试提取”的硬门禁；只要归一化后能拿到上述文本
   就拼引用，`richText` 的 JSON 字符串形态因此也能提取。

处理细节：

- `CRLF` 归一化为 `\n`；超过 `MAX_QUOTE_CHARS`（2000 UTF-16）截断并保留代理对边界，尾部加 `…`。
- 去掉尾部空行；每行前加 `> `，行间 `\n`，块尾追加一个 `\n`。
- 先剔除正文前导 `@bot`，再拼引用（引用内容里的 `@` 不剔除）。
- 引用为空 → 只送正文；正文为空 → 整个气泡丢弃（纯附件/纯引用无正文不调 core）。
- `isReplyMsg` 缺失或不是布尔 true → 按无引用处理（N1：参考实现同样严格，先保留；
  真机采样后再决定是否放宽为「`repliedMsg` 是对象且 `isReplyMsg !== false`」）。

必须覆盖的测试 fixture（`inbound.test.mjs`）：

| fixture | 期望 |
|---|---|
| `content: { text: 'quoted body' }` | `> quoted body` |
| `content: JSON.stringify({ text: 'quoted body' })` | `> quoted body`，**不出现 JSON 语法** |
| `content: JSON.stringify({ richText: [{ text: 'a' }, { type: 'text', content: 'b' }] })` | `> a` / `> b` 两行 |
| `content: 'plain text'` | `> plain text` |
| `content: '{bad json'` | `> {bad json`（普通字符串兜底） |
| `content: { summary: 'card summary' }` | `> card summary` |
| `content: { downloadCode: '...' }`（纯附件） | 无引用块，只送正文 |
| `isReplyMsg` 缺失 / `false` | 无引用块 |

输出示例：

```text
> 被引用的第一行
> 被引用的第二行
用户本次正文
```

### 5.5 白名单、自消息、去重

- `allowedUsers` 为空 = 不限制；非空时精确匹配 `senderStaffId || senderId`。
  外部联系人可能没有 `senderStaffId`，用 `senderId` 兜底；文档需说明匹配的是两个字段。
- 自消息：`chatbotUserId` 等于发送者 id 时丢弃（正常机器人 topic 不下发自己的消息，属防御）。
- 系统事件：非 text、非 1/2 会话、缺字段的包全部丢弃；不订阅卡片/事件 topic。
- 去重：业务 `msgId`，内存数组 + Set，上限 1000，超出淘汰最旧；只在「校验全部通过、
  即将进入 core」时记住。进程重启丢失去重表，极端情况下可能重复一次，首版接受。
- 被拒绝的消息不更新输出点、不打印正文、不调用 core。

### 5.6 输出点

- 结构：`{ webhook, expiresAt }`，来自最后一条通过全部校验的入站消息。
- 在调用 `imi_core_input` **之前**同步赋值；发送本身不移动输出点。
- `expiresAt` 为 `null` 表示过期时间未知（仍尝试发送）；已知 `<= now()` 时：
  - 入站阶段丢弃该消息；
  - 出站阶段 `send` 直接 `false`（不发 HTTP）。
- `stop` 清空；没有输出点/未 start/已 stop 时 `send` 返回 `false`。
- 不持久化，重启后等第一条有效入站。

### 5.7 入站伪代码

```text
onCallback(response):
  if not started or stopped: return
  messageId = response?.headers?.messageId
  if messageId: try socketCallBackResponse(messageId, {success:true}) catch log
  data = parse(response?.data); if invalid: log; return
  inbound = normalizeInbound(data); if !inbound: return
  if allowedUsers and not includes(inbound.senderId): log; return
  webhook = normalizeSessionWebhook(inbound.sessionWebhook)   // throw -> log; return
  if inbound.webhookExpiresAt != null and <= now(): log; return
  if seen.has(inbound.msgId): return
  rememberSeen(inbound.msgId)
  output = { webhook, expiresAt: inbound.webhookExpiresAt }
  log info accepted <conversationType>
  callCore(inbound.text)    // sync; void sendInput(...).catch(log)
```

## 6. 出站

### 6.1 `api.mjs` 概览

```js
createDingtalkApi({ clientId, clientSecret, apiBaseUrl, fetchImpl = fetch, now = Date.now })
  -> {
       sendText({ sessionWebhook, text, signal, timeoutMs }) // -> true | throw
     }
```

- 纯网络模块：不接收 logger，不写状态，不 import DSH。
- `apiBaseUrl` 由 `normalizeApiBaseUrl` 限制为**可信钉钉 HTTPS 地址**（见 6.2 与配置表）：
  token 请求 body 含 `clientSecret`，不能让 YAML 把它指到任意主机（N4）。
- 只有 `sendText` 暴露；token 获取是内部函数（测试通过 fake fetch 的调用序列观察）。
- `sendText` 内部把 `timeoutMs` 当总预算：先取 token、再 POST webhook，每一步使用
  `deadline - now()` 的剩余时间；预算耗尽抛 `TIMEOUT`。
- 所有失败抛 `DingtalkApiError`（`code`/`status`/`providerCode`），由 runtime 捕获并转成
  `false`；错误 message 不含 URL、token、secret、请求体。`providerCode` 只保留安全字符
  （见第 7 节），不携带原始 body/message。

### 6.2 access token

```http
POST <apiBaseUrl>/v1.0/oauth2/accessToken
Content-Type: application/json

{"appKey":"<clientId>","appSecret":"<clientSecret>"}
```

- 响应：`{"accessToken":"...","expireIn":7200}`。
- `accessToken` 必须是非空字符串；`expireIn ?? expiresIn` 取正数（秒），缺失/非法按 7200。
- 缓存：`expiresAt = now() + max(1000, (expireIn - 60) * 1000)`；命中缓存直接复用。
- 单进程单 bot：一个缓存槽即可，不做按 appKey 的 Map。
- 发送队列是单消费者串行，正常不会并发取 token；**不做 in-flight 请求合并**（避免把第一个
  请求的 `signal` 传染给共享请求的复杂度）。
- webhook 发送返回 HTTP 401/403 时清空 token 缓存；当前逻辑消息仍 `false`，不重试；
  下一次 `send` 重新取 token。
- token 只放内存；stop 后随 runtime/api 闭包丢弃，不落盘、不打印。

### 6.3 `sessionWebhook` 校验与发送

`normalizeSessionWebhook(value)`：

- 非空字符串，`new URL` 可解析；
- 协议必须 `https:`；
- host 必须是 `dingtalk.com` 或其子域（如 `oapi.dingtalk.com`）；
- 不允许 username/password；
- 端口为空或 `443`；
- 去掉 hash，保留 query（session ticket 在 query 里；**绝不打印完整 URL**）。

请求：

```http
POST <sessionWebhook>
Content-Type: application/json
x-acs-dingtalk-access-token: <accessToken>
redirect: error

{"msgtype":"text","text":{"content":"..."}}
```

- 不发送 `at` 字段，不做 Markdown，不引用出站。
- 响应判定：
  - 非 2xx → 失败（`code: 'HTTP_ERROR'`，只带 status / 安全 providerCode）；
  - 2xx：空 body 或非 JSON → **按成功处理**（钉钉可能返回空 body）；
  - 2xx JSON 且 `errcode` 存在且非 0，或 `code` 存在且非 0 → 失败（`SEND_REJECTED`）；
  - 其他 2xx JSON → 成功。
- 超时 / 网络错误 / 非 2xx / 业务拒绝 → 当前逻辑消息 `false`；不重试、不换主动 API。
- `fetch(..., { redirect: 'error' })`，避免把凭据 header 带去重定向目标。

### 6.4 文本分段

- 硬编码 `4000` 个 UTF-16 单元（与参考实现一致；官方字节上限本轮未确认，4000 是保守值）。
- 采用 `backends/telegram/src/segment.mjs` 的算法思想，独立复制到本 backend（backend 之间
  不互相 import）：
  - `chunks.join('') === input`；不 trim、不丢字符（合同要求无损）；
  - 每段 `<= max`；单行超长才硬切；
  - 不拆代理对；不拆 `\r\n`；
  - 优先在换行处切；
  - 最后一行（core 的 footer 所在行）放得下就整体保留到最后一个物理气泡。
- 空字符串在 `send` 入口直接 `false`，不进入分段。

### 6.5 FIFO、并发与 deadline

`send(text)`：

1. `!started || stopped || !output` → `Promise.resolve(false)`。
2. 非字符串或空字符串 → `false`（whitespace-only 也 false；不 trim 正文）。
3. 取当前 `output` 快照；已知过期（`expiresAt !== null && <= now()`）→ log warn + `false`。
4. 创建 item：`{ text, target, deadline: now() + sendTimeoutMs, settled, controller, timer, resolve }`；
   deadline timer 到点时 abort + settle(false)（timer `unref`，可被 stop 清理）。
5. FIFO 入队，启动单消费者 pump，返回 promise。

单消费者 `pump`：

- 同一时刻只有一个逻辑消息在发；一条逻辑消息的所有 chunk 连续发完，不被其他 `send` 插队。
- `deliver(item)`：`segmentText` 后逐段：
  - 每次发前检查 stopped / settled / deadline / webhook 过期；
  - `api.sendText({ sessionWebhook: target.webhook, text: chunk, timeoutMs: remaining, signal })`；
  - 任一段失败 → 整个逻辑消息 `false`，后续段不再发。
- 全部成功且未 stop → `true`；`stop` 时 current/queue 全部 `false`。
- 并发 `send` 的物理气泡顺序 == 调用顺序；逻辑消息之间不交错。
- `send` 内部**绝不**调用 `imi_core_input`，不重入 core。
- 无自动重试；失败由 core 发固定失败气泡 `[发送失败] 消息未送达。`。

### 6.6 出站失败矩阵

| 场景 | 行为 |
|---|---|
| 未 start / 已 stop / 无输出点 | `false`，无 I/O |
| 空文本 | `false` |
| 已知 webhook 过期 | `false`，不发 HTTP |
| token 获取失败（网络/HTTP/无 accessToken） | 当前消息 `false` |
| webhook HTTP 非 2xx / 业务 errcode 非 0 | 当前消息 `false` |
| 发送超时（单段或总 deadline） | 当前消息 `false`；可能已发出前面分段 |
| webhook 在分段中途过期 | 剩余分段不发，当前消息 `false` |
| stop 时正在发送/排队 | 全部 settle(false)，不再调用 API |
| 2xx + 空/非 JSON body | 视为成功（避免误判） |

## 7. 错误与安全

- 日志统一前缀 `[dsh-imi:backend:dingtalk]`，只使用 `context.logger`；记录 `info/warn/error`，
  不抛到 core。
- `log()` 按 telegram 的写法 `try { logger?.[level]?.(...) } catch {}` 包裹：logger 自身
  抛错绝不能打断 ACK、入站处理、发送队列或连接循环（N9，用 throwing logger 测试覆盖）。
- **永远不打印**：`clientSecret`、access token、完整 `sessionWebhook`（含 query ticket）、
  消息正文、完整发送者 id（可选省略）。错误只记录 `code` / `name` / HTTP status /
  安全 providerCode。
- SDK 的 connect/axios 原始错误对象可能带请求配置（含 secret），只提取 code/status 生成新错误，
  不把原始错误 JSON.stringify 到日志或挂到对外错误对象。
- `providerCode` 只接受 `/^-?[A-Za-z0-9_.:-]{1,160}$/` 的字符串或安全整数，其他一律丢弃（N11）。
- SDK 显式 `debug:false`（见 4.2）：debug 模式会打印含 `clientSecret` 的 config（N10）。
- 错误对象污染测试：`String(error)` / `JSON.stringify(error)` 不得出现 `clientSecret`、
  access token、`sessionWebhook` query；API 错误和 start 阶段 connect 包装错误都要测（N11）。
- `start` 配置错误直接抛，让插件加载失败；错误文案包含变量名/键名，不包含值。
- `send` 的任何失败都转成 `false`，不向 core 抛异常；ACK 失败只记 warn，不影响业务处理。
- 入站坏包/非法 URL/过期 webhook 只记 warn/info 并丢弃，不中断 Stream 连接。
- `disconnect()` 失败只记 warn；stop 仍返回。
- SDK 自身会向 `console` 打少量日志（connect success / socket error 等），backend 不接管；
  这不是 backend 的日志通道。

## 8. 测试计划

### 8.1 原则

- 命令：`node --test backends/dingtalk/tests/*.test.mjs`。
- 不访问网络；不 `import('dingtalk-stream')`；不安装任何依赖；不绑定全局 core 端口。
- 每个 runtime 测试注入 fake `sendInput` / fake `api` / fake `streamFactory`；api 测试注入
  fake `fetchImpl`；config 测试注入 fake `env`。
- 时间相关测试使用可注入 `now` / `sleep`；runtime 测试注入很小的 `recoveryPollMs` /
  `retryDelaysMs` / `stopWaitMs`（如 1/5/10ms），不 sleep 5s/15s/30s。
- 连接循环测试用可控 `sleep`（记录 delay、响应 abort）或 `waitFor(条件)`，不靠固定
  `setTimeout` 猜时序；测试结束必须 `stop`，确认没有遗留 timer/loop。
- 用 `process.on('unhandledRejection')` 守卫（或 Node test 的 diagnostics）断言连接超时/
  迟到 settle/ack 失败路径没有 unhandled rejection。

### 8.2 测试文件与用例

| 文件 | 覆盖点 |
|---|---|
| `tests/helpers.mjs` | `silentLogger`、`throwingLogger`（N9）、`fakeClock`、可控 `sleep`（记录 delay、可被 abort）、`waitFor`/`flush`、`createFakeStreamClient`/`createFakeStreamFactory`（记录 register/connect/disconnect/ACK；可脚本化多次 connect 的成功/失败/挂起/401；可控制 `connected`/`readyState`/`socket`）、`createFakeApi`（可挂起、可失败、记录调用）、`fakeFetch`（token + webhook 路由、记录 body/header） |
| `tests/config.test.mjs` | 默认值；自定义 env 名；env 缺失/空白；secret 不出现在错误中；`allowedUsers` 非数组/非法项/数字转换/去重/冻结；两个 timeout 的 0/负数/浮点/字符串；`apiBaseUrl` 默认、可信钉钉域接受、http/带凭据/query/非钉钉域拒绝；`outboundQuote: last-input` 拒绝、`none` 接受；未知键忽略；返回对象与内部 allowedUsers 均冻结 |
| `tests/inbound.test.mjs` | 私聊 text；群 `isInAtList` true/false/缺失；`conversationType` 字符串/数字；非 text（picture/file/richText）；空正文/纯空白/只 @；前导 `@token` 剔除（群）与私聊不剔除；mention 在开头/中间/多个；`senderStaffId` 优先、`senderId` 兜底；`chatbotUserId` 自消息；缺 msgId/sender；`webhookExpiresAt` number/数字字符串/非法值；引用对象/JSON 字符串/JSON richText/普通字符串/坏 JSON/summary/纯附件/`isReplyMsg` 缺失或 false（B3 fixture 见 5.4）；多行 `> `、CRLF、截断、代理对；正文为空的引用消息丢弃 |
| `tests/segment.test.mjs` | 空串；短文本；恰好 4000；>4000 中文；emoji 代理对（边界处不拆）；CRLF 不拆；单行超长硬切；多行优先按行切；footer 尾行保护；所有 chunk `<=4000`；`join('')===input` |
| `tests/api.test.mjs` | token URL/body `{appKey,appSecret}`；token 缓存（连续两次 send 只取一次 token）；`expireIn` 到期刷新（注入 now）；`expireIn` 缺失默认 7200；token 缺失字段报错；webhook URL 白名单（http/伪造域/凭据/端口 80 拒绝；`oapi.dingtalk.com` 接受）；header `x-acs-dingtalk-access-token`；body `{msgtype:'text',text:{content}}`；`redirect:'error'`；`{errcode:0}`/`{code:0}`/空 body/非 JSON 2xx 成功；`{errcode:400}` 失败；HTTP 500 失败；网络/超时失败；`providerCode` 白名单净化；`String(error)` / `JSON.stringify(error)` 不含 token/secret/完整 webhook URL；401 清 token 缓存后下次重取 |
| `tests/stream.test.mjs` | 注入 `importModule` 抛 `MODULE_NOT_FOUND` → 清晰缺依赖错误；注入 fake `{DWClient,TOPIC_ROBOT}` → 构造参数 `{clientId,clientSecret,autoReconnect:false,keepAlive:true,debug:false}`、返回 `{client,topic}`；`streamIsOpen`：`connected=true` 真；`connected=false` + `readyState=1` 假（SYSTEM disconnect）；`connected` 缺失时回退 `readyState`；`classifyConnectError` 的 code/status/auth 与无 message/config 泄漏；`waitForStreamOpen` 超时抛 `ETIMEDOUT`、abort 可中断 |
| `tests/runtime-lifecycle.test.mjs` | `start` **不等网络**：fake `connect()` 挂起时 `start` 仍立即 resolve；`registerCallbackListener` 在 `connect` 前；factory/依赖/client 形状/注册错误 → 抛；`connect()` 第一次 reject、第二次成功 → `start` 已返回、后台重试并进入 ready；stop 取消退避 sleep、之后不再 connect；退避序列 1/3/5/10/30s（注入 sleep/retryDelaysMs 记录）；运行期 `connected=false` → 重连并恢复；`connect()` 超时 + 迟到 resolve → disconnect、无 unhandled rejection；认证错误（401/403）→ 记 error 后停止重试；`stop` 幂等、`stop` 后回调不 ACK/不调 core、current/queue send 全部 false；`send` 在 start 前/stop 后 false |
| `tests/runtime-inbound.test.mjs` | fake stream 触发回调：ACK 使用 `headers.messageId` 且发生在 JSON parse/core 之前（坏 JSON 也 ACK；记录事件顺序 `ack` → `parse`/`core`）；`data` 字符串/对象；ACK 抛错仍处理；群未 @ 不调 core；私聊全接受；allowedUsers 拒绝；重复 msgId 只调一次 core；引用拼装进入 core；输出点先于 core 更新（在 fake `sendInput` 内同步调 `runtime.send('probe')` 断言 true）；stop 后回调不 ACK/不处理 |
| `tests/runtime-send.test.mjs` | 无输出点 false；过期输出点 false 且无 API 调用；正常分段发送顺序；并发 `send(A 长)、send(B)、send(C)` 的物理顺序 A1,A2,B,C；单消费者不交错；api 抛错 → false；中途 webhook 过期 → false 且不再发；超时（小 sendTimeoutMs + hang api）→ 有限时间 false；stop 时挂起 send → false；`send` 不调用 core |
| `tests/index.test.mjs` | 恰好三个导出；`stop` before start 安全；`send` before start false；`start` 缺 logger 抛固定文案；缺 env 配置失败（不触网、不装 SDK）；非法配置失败；失败后 `stop` 可调用 |

### 8.3 合同覆盖矩阵

| 合同要求 | 测试 |
|---|---|
| 三导出 / 缺 logger / 幂等 stop | `index.test.mjs`、`runtime-lifecycle.test.mjs` |
| start 不阻塞 apply / 网络失败后台重试 / stop 取消 | `runtime-lifecycle.test.mjs`、`index.test.mjs` |
| 断线重连 / 退避 / 认证失败停止 / 无 unhandled rejection | `runtime-lifecycle.test.mjs`、`stream.test.mjs` |
| 一次气泡一次 core / 私聊 / 群 @ | `runtime-inbound.test.mjs`、`inbound.test.mjs` |
| allowedUsers / 自消息 / 空文本 | `runtime-inbound.test.mjs`、`inbound.test.mjs` |
| 剔除@ / 引用 `> ` / JSON 引用内容归一化 | `inbound.test.mjs`、`runtime-inbound.test.mjs` |
| 输出点在 core 前更新 | `runtime-inbound.test.mjs` |
| 分段无损 / 4000 | `segment.test.mjs` |
| FIFO / 并发顺序 / 分段连续 | `runtime-send.test.mjs` |
| 无输出点 / 过期 / 失败 false | `runtime-send.test.mjs` |
| 凭据不回显 | `config.test.mjs`、`api.test.mjs` |
| SDK 懒加载 / 缺依赖 | `stream.test.mjs`（index 不顶层 import） |

### 8.4 离线验收命令

```sh
node --test backends/dingtalk/tests/*.test.mjs
# 确认没有顶层 import SDK / 没有 DSH import：
grep -rn "from 'dingtalk-stream'\|import('dingtalk-stream')" backends/dingtalk/src
grep -rn "from '.*\(dsh\|cordis\)" backends/dingtalk/src
```

## 9. lead 集成项（实现子agent不改根文件）

1. `package.json` 的 `dependencies` 增加：
   ```json
   "dingtalk-stream": "2.1.4"
   ```
   （与参考实现同版本；精确版本，不加 `^`，与现有依赖风格一致。）
2. `src/backends.mjs` 的 `BACKENDS` 增加一行：
   ```js
   dingtalk: new URL('../backends/dingtalk/src/index.mjs', import.meta.url),
   ```
   位置放在 `telegram` / `feishu` 之后即可。
3. 根 `README.md`：
   - `Backends` 表格增加 dingtalk 行（连接方式：钉钉 Stream 模式；场景：私聊 / 群聊 @机器人，
     文本 + 引用；状态：已实现，真机联调进行中）；
   - 正文里的 backend 列表（约 `README.md:62`、`:199`、`:217`、`:234`、`:267`、`:278`、
     `:285-287`）补上 dingtalk；
   - 顶部/凭据段落提到 `DSH_IMI_DINGTALK_CLIENT_ID` / `DSH_IMI_DINGTALK_CLIENT_SECRET`。
4. `docs/README.md`（约 `:12-14`）的真实 IM backend 列表补 DingTalk 文档链接：
   `backends/dingtalk/docs/README.md`。
5. `package.json` 的 `keywords` 可加 `dingtalk`（可选，非功能项）。
6. **不需要**改 `exports` / `files`：`files` 已用 `backends/*/src` 通配；
   `npm test` 已用 `backends/*/tests/*.test.mjs` 通配。
7. 不新增全局配置、不改 `cordis.patch.yml` 结构；profile 由用户自行添加 `backend: dingtalk`。

## 10. 对 analysis.md openQuestions 的取舍

### 10.1 任务书明确要求回答的 5 项

| 问题 | 首版决策 | 理由 / 影响 |
|---|---|---|
| `sessionWebhook` 过期怎么办 | 入站已知过期直接丢弃；出站已知过期直接 `false`；不刷新、不降级主动 API | 没有输出点的 core 输入无法回复，越早失败越简单；长 turn 结束时过期 → core 收到 false 并发失败气泡。README 明示。 |
| 群聊正文的 `@bot` 怎么剔除 | 仅群聊、`isInAtList === true` 时，用 `/^\s*@[^\s@]+\s*/u` 删除**开头一个** token；不全局替换；不做 `botName` 配置；引用内不删 | 平台没有稳定的机器人显示名；参考实现与第三方实现都有「正文可能带 @ token」的证据；启发式漏删/误删概率低，真机确认后再增强。与合同「所有出现」的偏差写进 README/protocol。 |
| 文本长度上限 | 硬编码 4000 UTF-16 单元，无损分段 | 与参考实现一致；官方字符 vs 字节上限未确认，4000 是保守值；不暴露配置，避免用户改坏。 |
| 去重是否持久化 | 不持久化；内存 LRU 1000 | 服务端在快速 ACK 后重复窗口很小；进程重启极端重复一次可接受；符合「不做恢复/重放/持久化」的首版原则。 |
| 是否做主动 robot API | 不做 | 单窗口模型下最后一条入站就是输出点；主动 API 需要稳定目标、机器人可见范围、限流配额，超出纯文本网关首版；也不支持原生引用。 |

### 10.2 analysis.md 其余 openQuestions 的首版处理

| 问题 | 决策 |
|---|---|
| @all 时 `isInAtList` 的值 | 未确认；若为 true 首版会响应 @all，记录为已知限制；不额外解析 `atUsers`。 |
| `isInAtList` 缺失但机器人真被 @ | 未确认；首版按「缺失 = 未 @」丢弃；真机样本补充后再决定兼容字段。 |
| `sessionWebhookExpiredTime` 的 TTL/刷新 | 不依赖固定 TTL；只比较字段与当前时间；不做刷新。 |
| 官方文本字节上限 / 限流配额 | 未确认；用 4000 保守分段、串行发送、失败 false 不重试；真机压测后再考虑退避。 |
| 主动 API 的 `robotCode` / 目标稳定性 | 首版不涉及。 |
| 外部联系人的 sender 字段 | 用 `senderStaffId` 优先、`senderId` 兜底；文档说明白名单匹配这两个字段。 |
| ACK body | 固定 `{ success: true }`，与服务端/SDK 示例一致。 |
| `connect()` 成功但未 REGISTERED | 不作为门禁；后台循环只看 socket ready；回调能到就处理。 |
| 是否需要持久化去重 | 不需要（见上）。 |
| `outboundQuote=last-input` | 明确拒绝：配置存在且不是 `none` 时 `parseBackendConfig` 抛错；出站恒为纯文本。 |
| 断线重连 / 认证失败 | 保持 SDK `autoReconnect:false`，backend 最小循环负责初始连接与恢复；网络错误按 1/3/5/10/30s 重试；HTTP 401/403 记 error 后停止重试。 |
| 图片/文件/richText 入站 | 首版不支持 richText 入站（即使带文字也忽略）；引用只从 `repliedMsg` 提取现成文本。 |

## 11. 风险与已知限制

| # | 风险/限制 | 首版处理 |
|---|---|---|
| R1 | `sessionWebhook` 有时效，长 turn 最终回复可能失败 | 入站/发送前检查；过期 `false`；README 明示；不做主动 API 兜底 |
| R2 | 群正文 mention 形态不统一，前导启发式可能漏删/误删 | 只删开头一个；真机采样后决定是否加 `botName`；文档写明偏差 |
| R3 | `repliedMsg` 是运行时字段，形态可能变化 | 全可选链；只取文本；无文本省略引用；夹具覆盖常见形态 |
| R4 | `isInAtList` / @all 语义未真机确认 | 群聊只看该字段；@all 响应属已知限制；记录验证矩阵 |
| R5 | 4000 是否始终低于官方上限未确认 | 保守值；失败 false；真机压测 |
| R6 | 断线重连的复杂度/定时器泄漏风险 | 只做一层 `while + 退避`；所有 timer `unref`、sleep 可 abort；stop 取消循环并最多等 2s；在途 `connect()` 迟到 settle 只做一次 socket 清理 |
| R7 | ACK 丢失导致服务端重推 | 先 ACK；内存 msgId 去重；重启窗口接受重复 |
| R8 | 无 webhook 的消息被丢弃 | 正常回调都有 webhook；异常包 warn；不影响正常场景 |
| R9 | 单进程单 bot、无持久化 | 合同即如此；文档说明 |
| R10 | SDK 自身 console 日志 | backend 不接管；不向其中传 secret（SDK 打印 connect success 等）；显式 `debug:false` |
| R11 | `start` 立即返回，首次连接可能尚未可用 | 网络失败后台重试；无输出点时 `send` 返回 false；日志记录连接状态 |
| R12 | 认证错误（401/403）后不自动恢复 | 记 error 并停止重试；用户修 env 后重启；README 写明 |

## 12. 与 backend 合同逐项映射

| 合同项 | 本设计 |
|---|---|
| 三个导出，`index.mjs` 只导出这三个 | `index.mjs`；常量/工具在各自模块导出供测试 |
| `start(config, context)` 先校验 logger | 固定文案 `Error('imi_backend_start: missing context.logger')` |
| 配置错误 fail fast | `parseBackendConfig` 缺凭据/非法键直接抛 |
| `start` 返回只保证「已开始」，网络错误后台重试 | 只做校验/注册，启动后台连接循环后立即返回；连接失败/超时不抛；配置/依赖错误才抛 |
| 断线重连由 backend 负责 | SDK `autoReconnect:false`；runtime 单层连接循环负责初始连接与恢复，1/3/5/10/30s 退避；认证错误停止重试 |
| `stop` 幂等、停止队列、返回后不再 core | `stopped` 同步置位；abort 连接循环；settle 队列；disconnect；handler 入口检查 |
| `send` 返回 Promise<boolean>、并发安全、保序 | FIFO 单消费者 + 分段连续；失败 false；无输出点 false |
| 一条气泡一次 core | `normalizeInbound` 后一次 `sendInput(text)`；不拆不合并 |
| 私聊全部、群真正 @ | conversationType 1/2 + `isInAtList === true` |
| allowedUsers / 自消息 / 空正文 | runtime 白名单；chatbotUserId；trim 后空丢弃 |
| 剔除 @bot | 群聊前导一个 token 启发式（偏差见 R2） |
| 引用 `> ` 块 | `buildQuote`；先归一化 `repliedMsg.content`（对象/JSON 字符串/普通字符串）；每行 `> `；块尾换行；无文本省略 |
| 输出点 = 最后有效入站，core 前更新 | runtime 同步赋值；发送不移动 |
| 平台限长分段 | 4000 UTF-16 无损 |
| 失败不抛、有限时间返回 | timer deadline + abort；false |
| 凭据只从 env、不落盘/不回显 | config 读 env；api 只在请求体；日志只 code |
| 零 DSH import | 唯一相对 import `../../../src/port.mjs` |
| 依赖可注入、测试离线 | `streamFactory` / `fetchImpl` / `now` / `sleep` / fake api |

## 13. 实现顺序与 Definition of Done

建议实现顺序（后续编码子agent）：

1. `segment.mjs` + `segment.test.mjs`（纯函数，最快闭环）。
2. `config.mjs` + `config.test.mjs`。
3. `inbound.mjs` + `inbound.test.mjs`。
4. `api.mjs` + `api.test.mjs`。
5. `stream.mjs` + `stream.test.mjs`。
6. `runtime.mjs` + 三个 runtime 测试；`index.mjs` + index 测试。
7. `docs/README.md` / `docs/protocol.md`（用户配置、行为、限制、真机联调矩阵）。
8. 交 lead 做第 9 节根文件集成。

### 13.1 README/protocol 必须写清楚（N13）

- `sessionWebhook` 有时效；长 turn 最终回复可能失败；没有主动 API 兜底。
- `allowedUsers` 匹配 `senderStaffId`/`senderId`；空 = 不限制（生产建议填写）。
- 群聊只认 `isInAtList === true`；@all/字段缺失的已知风险。
- `@bot` 只剔除**开头一个** token 的偏差；正文后置 mention 可能保留。
- 4000 UTF-16 单元（官方字节上限未确认）。
- `richText`/图片/文件/卡片入站不支持（纯附件忽略；引用只取现成文本）。
- 连接/重连行为：`start` 立即返回、后台连接循环、1/3/5/10/30s 退避、认证错误停止重试、
  `stop` 取消循环。
- 单进程单 bot、去重仅内存、无持久化、无出站引用。
- 测试命令 `node --test backends/dingtalk/tests/*.test.mjs`。

完成定义：

- `node --test backends/dingtalk/tests/*.test.mjs` 在无网络、无 `node_modules` 下全绿。
- `import('./backends/dingtalk/src/index.mjs')` 在无 `dingtalk-stream` 时也能成功。
- `src` 下没有顶层 `dingtalk-stream` import，没有 DSH/cordis import（只允许 `src/port.mjs`）。
- 三导出齐全；`start` 缺 logger/缺凭据给出固定、无 secret 的错误。
- `start` 不做网络 I/O、不在 `connect()` 挂起时阻塞；连接失败由后台循环重试（测试覆盖）。
- 所有 `connect()` / sleep / deadline 路径都有 rejection 处理，测试观察不到 unhandled rejection。
- 代码 review 通过（`docs/code-review.md`），README/protocol 与本文（含 N13 清单）一致。
