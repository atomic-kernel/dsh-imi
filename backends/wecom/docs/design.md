# 企业微信智能机器人 backend 实现方案

> 状态：方案设计（待评审，未实现）。
> 调研依据：[analysis.md](analysis.md)；core↔backend 合同：
> [backend-contract.md](../../../docs/design/backend-contract.md)；参考模板：
> [`backends/telegram`](../../telegram/docs/README.md)。
>
> 范围：dsh-imi 新增 `wecom` backend，只做**文本 IM 网关**。DSH 会话、命令、
> 审批/问卷、preset、窗口状态全部由 core 负责。

## 0. 结论摘要

| 项 | 决策 |
| --- | --- |
| 接入模式 | 企业微信官方智能机器人 WebSocket 长连接（`wecom-aibot-ws`） |
| SDK | `@wecom/aibot-node-sdk@1.0.7`，**运行时懒加载**，测试可注入 fake |
| 凭据 | `botId` + `secret`，只从环境变量读取；默认 `DSH_IMI_WECOM_BOT_ID` / `DSH_IMI_WECOM_SECRET` |
| 生命周期 | `start` 只做校验/创建 client/注册监听/`connect()` 后立即返回；`ready` 由 `authenticated` 事件维护；网络/认证失败后台重试/日志，不阻塞插件 apply |
| 入站 | 只处理 `cmd=aibot_msg_callback` 的 `text` / `mixed` 文字；群聊依赖平台只投递 @ 消息，剔除前导 `@...` |
| 去重 | `msgid` 内存 LRU（默认 1000 条），不落盘、不做 cursor |
| 引用 | `body.quote` 的 text / mixed text 拼成每行 `> ` 的引用块；图片/文件/语音引用省略 |
| 输出点 | 最后一条有效入站，只保存 `{ chatId }`：私聊 `from.userid`，群聊 `chatid` |
| 出站 | `client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content } })`，等 SDK ack |
| 分段 | UTF-8 字节安全分段，每条物理气泡 ≤ **18000 bytes**，无损、不拆代理对/CRLF、优先按行 |
| 队列 | FIFO 单消费者；同一逻辑消息分片连续；并发调用物理顺序 == 调用顺序；每条逻辑消息有 deadline |
| 失败策略 | 失败返回 `false`，不重试、不做客户端限流；由 core 发失败气泡 |
| 自愈 | SDK 负责断线重连；认证/重连终态只记日志、置 `ready=false`；被踢不自愈；不做 backend 重连 supervisor |
| 持久化 | 无。没有 `stateFile`、cursor、seen 落盘、媒体缓存 |
| 首版不做 | 媒体、卡片、按钮、流式、多 bot、二维码登录、媒体引用、语音、出站引用 |

## 1. 目标与非目标

### 1.1 目标

首版定位是**纯文本 IM 网关**：只接收/发送文本，不承载任何富媒体或交互组件。

1. 用官方智能机器人 WebSocket 接入一个企业微信 bot，单进程单 bot、单窗口。
2. 接收私聊文本、群聊 @bot 的文本，过滤后以**一条用户气泡 = 一次**
   `imi_core_input(text)` 交给 core。
3. 支持 `text` 与 `mixed` 中的文字：`mixed` 只取 `msgtype=text` 的 item，
   按数组顺序用 `\n` 拼接；图片等其它 item 丢弃，不下载、不缓存。
4. 群聊按平台投递行为视为“已 @bot”，backend 只做前导 `@...` 文本剔除；
   正文剔除后再拼引用块。
5. `allowedUsers` 按 `from.userid` 精确过滤（私聊、群聊都生效；空数组不限制）。
6. 维护输出点 `{ chatId }`，在调用 core **之前**更新；发送只发到该输出点。
7. 出站按 UTF-8 字节无损分段，FIFO 单消费者保序，等待 SDK ack；失败返回 `false`。
8. 凭据只从环境变量读取，不写日志/配置/磁盘；SDK 懒加载，缺失时启动报清晰错误。
9. 错误处理从简：启动配置/依赖错误尽早暴露；网络/认证失败后台重试并记录日志；
   运行期断线交给 SDK；终态不自愈。
10. 全部测试可在无网络、无 `node_modules`、无真实 SDK 的环境下通过。

### 1.2 非目标

- **不做媒体**：图片、文件、视频、语音、音频、贴纸、表情包都不下载、不转存、不进入 core。
- **不做语音**：包括 `voice.content` 语音识别文本、`quote.voice.content`。
- **不做卡片**：模板卡片、图文卡片、按钮、菜单、投票、欢迎语、反馈事件。
- **不做流式**：`replyStream` / 流式编辑 / 消息更新 / 撤回 / 已读回执。
- **不做多 bot**：不管理 bot 列表、不做多账号、不做多实例；一个进程只登录一个 bot。
- **不做二维码登录**：不实现 `work.weixin.qq.com/ai/qc/*` 扫码；凭据由用户在管理后台取得后写入环境变量。
- **不做状态落盘**：没有 `stateFile`、cursor、seen 持久化、媒体缓存、断线补发队列。
- **不做媒体引用**：引用图片/文件/语音时直接省略引用块，只送正文。
- **不做 outboundQuote**：不提供 `none`/`last-input` 配置；出站永远不引用上一条消息。
- **不做 DSH 语义**：会话、命令、审批/问卷、preset、窗口状态、权限都不在 backend 内。
- **不做客户端限流/重试/发送预算/断线补发**：失败即 `false`。
- **不做 backend 重连 supervisor**：不监听终态后自己重启 client，避免与 SDK 重连/其它进程互踢形成循环。
- **不做 Markdown 转义/转换**：正文原样放进 markdown 消息，字符不丢，但客户端可能按 Markdown 渲染。
- **不做线程/话题面板**：企业微信没有 Telegram forum topic 的对应物。
- **不做代理/TLS 高级配置**：不暴露 `wsOptions`、代理、心跳、requestTimeout；私有部署自签 CA 用 `NODE_EXTRA_CA_CERTS`。

## 2. 协议与接入基线

本节只固化实现需要的协议事实；完整证据与引用见 [analysis.md](analysis.md)。

| 项 | 事实 / 用法 |
| --- | --- |
| 连接 | `wss://openws.work.weixin.qq.com`，SDK 默认；私有部署可用 `wsUrl` 覆盖 |
| 认证 | SDK 建连后自动发送 `aibot_subscribe`（`bot_id` + `secret`）；成功 emit `authenticated` |
| 入站帧 | `{ cmd: 'aibot_msg_callback', headers, body }`；只处理该 cmd |
| 入站字段 | `body.chattype`（`single`/`group`）、`body.from.userid`、`body.chatid`（群聊）、`body.msgid`、`body.msgtype`、`body.text.content`、`body.mixed.msg_item`、`body.quote` |
| 出站 | `client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content } })`；1.0.7 主动发送类型没有 `text` 分支 |
| ack | SDK 为每个 `aibot_send_msg` 生成 `req_id`，`errcode=0` resolve，否则 reject；内部 ack 超时 5000ms |
| 心跳/重连 | SDK 负责；默认心跳 30s，断线指数退避，`maxReconnectAttempts` 默认 10；认证失败单独计数，默认 5 |
| 被踢 | 同一 bot 新连接建立后，旧连接收服务端断开；SDK 视为手动关闭，**不会自动重连** |
| 群聊 @ | 高置信：平台只把 @bot 的群消息推给长连接；帧里没有结构化 mention 列表 |
| 引用 | `body.quote` 可含 text/mixed/voice/image/file；只有 text/mixed 的 text item 能直接取文字 |

### 2.1 为什么用 markdown 发送

- SDK 1.0.7 的 `SendMsgBody = SendMarkdownMsgBody | SendTemplateCardMsgBody | SendMediaMsgBody`，
  **没有 text 分支**；`msgtype:'text'` 只出现在欢迎语 `WelcomeTextReplyBody`，不是主动发送。
- 参考实现 `dsh-im` 的主动发送同样使用 markdown（`wecom-runtime.mjs:244-247`、`:278-283`）。
- 因此首版固定：

```js
await client.sendMessage(chatId, {
  msgtype: 'markdown',
  markdown: { content: chunk },
})
```

- 正文原样放入 `content`：不转义、不加 `#`/`**` 等前后缀。
- 代价：客户端会把 `*`、`#`、反引号、链接语法等按 Markdown 渲染；字符本身不丢。
  超长代码块跨物理气泡时渲染可能不完整，但内容仍完整。
- 真机验证 `msgtype:'text'` 可用后再作为后续优化，不写进首版实现。

### 2.2 为什么群聊不做正文 @ 匹配

- 平台只为 @bot 的群消息投递回调；这是“是否 addressed”的唯一可靠信号。
- 帧里没有 mention 列表、bot 显示名、`isInAtList` 之类的结构化字段；
  用正文里是否出现 `@xxx` 判断会违反合同“不能用正文出现 @bot 字样冒充 mention”。
- 因此本 backend **信任平台投递**：收到合法 `chattype=group` 文本就视为已 @bot，
  只负责剔除平台附带的前导 `@...`。
- 若企业微信后续提供“接收群内全部消息”的开关，本假设会失效；README 必须写清
  “群聊只支持 @bot 触发”的部署前提。

## 3. 配置

### 3.1 配置表

| 键 | 默认值 | 类型 / 校验 | 说明 |
| --- | --- | --- | --- |
| `botIdEnv` | `DSH_IMI_WECOM_BOT_ID` | 非空字符串 | 读取 botId 的环境变量名 |
| `secretEnv` | `DSH_IMI_WECOM_SECRET` | 非空字符串 | 读取 secret 的环境变量名 |
| `allowedUsers` | `[]` | 字符串数组；每项 trim 后非空；去重 | 发送者 `from.userid` 白名单；空数组 = 不限制 |
| `sendTimeoutMs` | `30000` | 正整数，上限 `600000` | 一条逻辑消息从入队到完成的总 deadline |
| `maxReconnectAttempts` | `10` | 整数，`>= -1`（`-1` = 无限） | 透传给 SDK；其它重连参数用 SDK 默认 |
| `wsUrl` | `null`（不传 SDK，使用 SDK 默认地址） | 可选；非空字符串，必须是 `wss://` URL | 私有部署覆盖连接地址 |

- **不提供 `outboundQuote`**：出站没有引用参数，固定 `none`。配置里写了也会被忽略。
- **不提供 `botId` / `secret` 直写键**：凭据只能来自环境变量。
- **不提供 `stateFile`**：没有需要持久化的状态。
- 未知键（包括 core 的 `provider`/`model`/`permissionPreset` 等）忽略。
- `allowedUsers` 大小写敏感、原样比较；企业微信 userid 是字符串，不接受数字类型。
  生产环境建议填白名单；空数组意味着任何能触达 bot 的用户都能驱动 DSH。
  只有键缺省/`undefined` 才默认 `[]`；显式 `null` 或任何非数组都报配置错误，
  不能把 `null` 当“不限制”（安全边界）。
- 环境变量在 `start` 时读取一次；进程运行期间修改环境变量不会生效，需重启。
- `maxReconnectAttempts` 只是透传 SDK；首版不暴露 `maxAuthFailureAttempts`、
  `heartbeatInterval`、`requestTimeout`、`wsOptions`。

### 3.2 YAML 示例

```yaml
config:
  backend: wecom
  botIdEnv: DSH_IMI_WECOM_BOT_ID
  secretEnv: DSH_IMI_WECOM_SECRET
  allowedUsers: []                 # 企业微信 userid 列表；空 = 不限制
  sendTimeoutMs: 30000
  maxReconnectAttempts: 10
  # wsUrl: wss://openws.work.weixin.qq.com
  # 通用配置由 core 读取
  provider: deepseek-official
  model: deepseek-flash
  permissionPreset: workspace-write
```

```sh
export DSH_IMI_WECOM_BOT_ID='<机器人 ID>'
export DSH_IMI_WECOM_SECRET='<机器人 Secret>'
```

### 3.3 校验规则

- `raw` 必须是普通对象；`null`/数组直接报配置错误。
- 环境变量值为非空字符串，trim 后使用；缺失/空白时报错，只包含变量名，不包含值。
- `allowedUsers` 必须是数组；元素必须是非空字符串（trim 后）；去重保序；空字符串报错。
- `sendTimeoutMs` 必须是正整数且 `<= 600000`（避免 Node `setTimeout` 溢出/截断；
  生产建议 30s 左右，测试可用较小值）。`botIdEnv`/`secretEnv`/`sendTimeoutMs`/
  `maxReconnectAttempts` 的显式 `null` 都是非法值，不触发默认；只有缺省/`undefined`
  才使用默认。`wsUrl` 的 `null` 明确表示“未设置”。
- `wsUrl` 若提供，必须能被 `new URL()` 解析且 `protocol === 'wss:'`；返回规范化字符串；
  未提供时解析结果为 `null`，client 不把该键传给 SDK（使用 SDK 默认
  `wss://openws.work.weixin.qq.com`）。
- 配置对象和 `allowedUsers` 数组 `Object.freeze`。
- 配置错误前缀统一 `dsh-imi wecom:`，例如：
  - `dsh-imi wecom: invalid config "allowedUsers": expected an array of non-empty strings`
  - `dsh-imi wecom: missing bot id in env "DSH_IMI_WECOM_BOT_ID"`
  - `dsh-imi wecom: missing secret in env "DSH_IMI_WECOM_SECRET"`
- 调研文档曾建议 `botSecretEnv` / `DSH_IMI_WECOM_BOT_SECRET`；本方案按本轮约定统一为
  `secretEnv` / `DSH_IMI_WECOM_SECRET`，避免同一概念两套命名。

## 4. 文件与模块

```text
backends/wecom/
  src/
    index.mjs       # 三个公开导出；装配 config + client + runtime + core port
    config.mjs      # 常量、env 读取、默认值、配置校验
    client.mjs      # 懒加载 @wecom/aibot-node-sdk；可注入 loadSdk/factory；终止错误识别
    runtime.mjs     # 生命周期、SDK 事件、输出点、去重、FIFO 发送队列
    inbound.mjs     # 帧校验/归一化、文本提取、@ 剔除、引用拼装、白名单、LRU
    segment.mjs     # UTF-8 字节无损分段
  tests/
    helpers.mjs
    config.test.mjs
    inbound.test.mjs
    segment.test.mjs
    client.test.mjs
    runtime-lifecycle.test.mjs
    runtime-inbound.test.mjs
    runtime-send.test.mjs
    index.test.mjs
  docs/
    analysis.md
    design.md
    # README.md / protocol.md 由实现阶段补充
```

### 4.1 职责与依赖方向

```text
index.mjs ──→ config.mjs
          ──→ client.mjs
          ──→ runtime.mjs ──→ inbound.mjs
                          ──→ segment.mjs
                          ──→ client.mjs（只 import isTerminalSdkError 纯函数，无 SDK 顶层加载）
          ──→ ../../../src/port.mjs   （只 import imi_core_input）
client.mjs ──→ （运行时）@wecom/aibot-node-sdk
config.mjs / inbound.mjs / segment.mjs ──→ 无外部依赖
```

- `index.mjs`：唯一读 `context.logger`、唯一 import core port、唯一做真实装配的地方；
  只导出 `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` 三个函数。
- `config.mjs`：纯函数 `parseBackendConfig(raw, { env = process.env } = {})`；不碰网络、SDK、logger。
- `client.mjs`：`loadWecomSdk(importModule)`、`createWecomClient({ config, loadSdk })`、
  `isTerminalSdkError(error)`、`WECOM_SDK_PACKAGE`/`WECOM_SDK_VERSION`。
  **顶层不得 `import '@wecom/aibot-node-sdk'`**，只能在函数内动态 import。
- `runtime.mjs`：`createRuntime({ config, logger, sendInput, createClient, now = () => Date.now() })`；
  通过 `createClient` 注入 fake；不 import core port、不 import SDK；只从 `client.mjs`
  import 纯函数 `isTerminalSdkError`（不会触发 SDK 加载）。另导出纯状态机
  `createRuntimeSlot({ createRuntime })`，供 index 管理 runtime/pending/starting，
  测试可注入 fake runtime，不碰 SDK。
- `inbound.mjs`：纯归一化 + 小工具（`normalizeInbound`、`msgidOf`、`buildQuoteBlock`、
  `stripLeadingMention`、`isAllowedSender`、`createSeenStore`）；不做 I/O。
- `segment.mjs`：纯函数 `segmentText(text, maxBytes = 18000)`；不 trim、不改写。

### 4.2 为什么没有更多层

- 不单独建 `sdk.mjs`：懒加载与 client 构造强相关，放 `client.mjs` 即可。
- 不建 `state.mjs`：没有 cursor/落盘；`msgid` 去重只是一个内存 Map。
- 不建 `queue.mjs`/`pump.mjs`：队列是 runtime 的一部分，和输出点、ready、stop 紧密耦合，
  单独抽出反而增加状态同步。
- 不建 `quote.mjs`：引用拼装只在入站用一次，放 `inbound.mjs`。
- 不建 `index-state.mjs`：index 的 runtime/pending/starting 只是一个小状态机，
  作为 `runtime.mjs` 的纯导出 `createRuntimeSlot`，既不增加文件，又能用 fake runtime
  测启动中 stop/二次 start。
- 测试注入点：`createClient`/`now`（runtime）、`loadSdk`（client）、
  `createRuntimeSlot({ createRuntime })`（index 状态机，注入 fake runtime）；
  测试不需要启动真实进程或绑定全局 core port。

### 4.3 client 构造

`createWecomClient({ config, loadSdk = loadWecomSdk })` 的职责：

1. `const sdk = await loadSdk()`；缺依赖时抛
   `dsh-imi wecom: missing dependency @wecom/aibot-node-sdk@1.0.7; run "npm install" in the dsh-imi source directory`。
2. 要求 `typeof sdk.WSClient === 'function'`；否则抛清晰错误（不包含凭据）。
3. 构造 options：
   ```js
   {
     botId: config.botId,
     secret: config.secret,
     maxReconnectAttempts: config.maxReconnectAttempts,
     ...(config.wsUrl === null ? {} : { wsUrl: config.wsUrl }),
     logger: { debug() {}, info() {}, warn() {}, error() {} },
   }
   ```
   - `wsUrl` 未配置时**不传该键**，使用 SDK 默认地址。
   - SDK logger 全 silent：SDK 可能打印原始帧/认证细节；对外日志统一由 runtime 的
     `error`/`disconnected`/`reconnecting` 监听器产生。
4. `new sdk.WSClient(options)`；构造函数抛错时抛 sanitize 后的错误
   （只含 `code`/`name`，不带 options、不带 cause、不带 secret）。
5. 校验返回对象至少实现 `on`、`connect`、`disconnect`、`sendMessage`；
   `removeAllListeners` 可选。缺方法抛 `TypeError`。
6. 返回 client；`connect()` 由 runtime 在注册监听后调用。
7. `isTerminalSdkError(error)`：检查 `error.code` 为
   `WS_AUTH_FAILURE_EXHAUSTED` / `WS_RECONNECT_EXHAUSTED`，或 `error.name` 为
   `WSAuthFailureError` / `WSReconnectExhaustedError`。

runtime 的 `createClient` 是注入的 factory：生产由 `index` 绑定到 `createWecomClient`；
测试注入 fake factory，完全不加载真 SDK。

## 5. 生命周期

### 5.1 状态

```text
idle
  └─ start() → running（started=true；连接在后台）
                 ├─ authenticated → ready（可收发）
                 ├─ disconnected / reconnecting → not ready（SDK 自动重试）
                 ├─ terminal error / kicked → degraded（ready=false，不自愈）
                 └─ stop() → stopped
stopped
  └─ start() 拒绝（index 的 closed 守卫）；send() 恒 false
```

- `started`：`start` 在 `connect()` 之前置 true；stop 或启动失败后 false。
- `ready`：`authenticated` 后 true；断线/重连/终态/被踢后 false。
- **`start` 返回不代表 `ready`**：只代表 client 已创建、监听已注册、`connect()` 已调用；
  认证在后台进行。
- 入站要求 `started && ready && !stopped`。
- 出站要求 `started && ready && !stopped && output`；未 ready 时 `send` 直接 false，
  不排队等重连。
- 同一进程只允许一次成功 `start`；stop 后不再 `start`（index `closed` 守卫）。

### 5.2 `imi_backend_start(config, context)`

`index.mjs` 顺序：

1. 校验 `context?.logger`，缺失抛 **精确**错误
   `Error('imi_backend_start: missing context.logger')`；先于任何配置/SDK/网络动作。
2. 模块级状态机（见 5.4）：`closed` 时抛
   `Error('dsh-imi wecom: backend already stopped')`；slot 已运行/启动中时由
   `slot.start()` 抛 `Error('dsh-imi wecom: runtime already started')`。
3. `parseBackendConfig(config)`：校验 env 名、botId/secret、allowedUsers、sendTimeoutMs、
   wsUrl 等；配置错误直接抛，让插件加载失败。
4. 配置成功后：若 `slot` 为空，创建
   `slot = createRuntimeSlot({ createRuntime: () => createRuntime({ ... }) })`。
5. `await slot.start()`：
   - slot 在内部创建 `next`、设置 `pending = next`、调用 `next.start()`；
   - `next.start()` 入口先检查 `started`/`starting`/`stopped`：已启动/启动中/已停止
     直接拒绝，不再创建 client；直接并发调用第二次 `start` 抛 `runtime already starting`。
   - `next.start()` 内部：依赖校验 → `await createClient` → 检查 stopped → 校验 client →
     注册监听 → `started = true` → `client.connect()` → 立即返回；
   - slot 在 `next.start()` 返回后检查 `pending` 是否仍是 next；若启动中被 stop 清空，
     `await next.stop()` 并抛 `STOPPED`；否则 `runtime = next`。
6. `start` 返回只保证“已开始”，**不保证已认证、不保证能发消息**：
   - `ready` 仍为 false 时 `send` 返回 false；
   - 没有输出点时 `send` 返回 false；
   - 认证成功后才可能收发；连接可能在返回后立刻断开；
   - 平台仍可能对某次发送返回业务错误，`send` 返回 false。

#### 启动网络/认证失败的处理（合同 §1/§10）

- `start` **不等待** `authenticated`/`connected`，也不设置连接超时；网络/DNS/服务端不可达
  不会让插件 apply 失败。
- SDK 在后台认证/重连：`error` 事件只记日志；`disconnected`/`reconnecting` 把 `ready`
  置 false；`authenticated` 成功后再置 true。
- 认证失败重试由 SDK 负责（默认 5 次，退避 1+2+4+8…，约 31s 才到终态）；这段时间
  `ready=false`、`send=false`，日志记录错误 code/摘要。
- 终态 `WS_AUTH_FAILURE_EXHAUSTED` / `WS_RECONNECT_EXHAUSTED` 只记 error、`ready=false`，
  不重启 client；用户检查网络/凭据后重启进程。
- 被踢下线同样只 warn + `ready=false`；不自愈（一个 bot 一个进程）。
- 只有配置错误、SDK 缺失、client 构造/方法非法、`connect()` 同步抛错、启动中 stop
  会让 `start` 失败；**网络/认证错误不是 start 失败**。

### 5.3 SDK 事件处理

| SDK 事件 | backend 动作 | 日志 |
| --- | --- | --- |
| `authenticated` | `ready=true`；重连后再次置 true | info：`connected` |
| `disconnected` | `ready=false` | warn：`disconnected; SDK will reconnect` |
| `reconnecting(attempt)` | `ready=false` | warn：`reconnecting (attempt=N)` |
| `error(error)` | 只记录；终态时 `ready=false`；**不 reject start** | error：`code`/`name`；无 code/name 且明确认证失败时记固定 `auth-failed`，不打印原始 message/frame |
| `message(frame)` | 交给入站处理 | 不记录正文 |
| `event.disconnected_event` | 被新连接踢下线：`ready=false`；SDK 不会重连，本 backend 也不重连 | warn：`connection replaced by another client; restart required` |
| `connected` | 忽略（尚未认证，不改 ready） | 无 |
| `event.*` 其它 | 不注册/忽略 | 无 |
| `message.text` / `message.mixed` | 不监听；只监听 `message` 自行判断 cmd/msgtype | 无 |

- 终态识别不依赖 SDK 类身份：`isTerminalSdkError` 检查
  `error.code` ∈ `{ WS_AUTH_FAILURE_EXHAUSTED, WS_RECONNECT_EXHAUSTED }`，
  或 `error.name` ∈ `{ WSAuthFailureError, WSReconnectExhaustedError }`。
- 认证错误诊断（N4）：1.0.7 的普通认证失败 `Error` 可能没有 `code`；日志只记
  `codeOf(error)`；当 code/name 都缺失且 `message` 以 `Authentication failed` 开头时，
  记固定摘要 `auth-failed`，**不打印 message**。这样既区分“认证失败”和“普通连接错误”，
  又不泄露原始帧/凭据。
- 终态错误只记 error 日志、`ready=false`，不重启 client、不重建连接；用户重启进程。
- 被踢下线：不打 kick loop，不自愈；部署前提是“一个 bot 只跑一个进程”。
- 运行期异常不让进程崩溃：`error` 监听必须存在；所有 logger 调用包 try/catch。
- 事件处理器先检查 `stopped` 和“事件来自当前 client”（闭包捕获的 client === 当前 client），
  避免 stop/重启/清理后旧连接的迟到事件改变 ready 或调用 core。

### 5.4 `imi_backend_stop()` 与 index 状态机

`runtime.mjs` 导出纯状态机 `createRuntimeSlot({ createRuntime })`；index 只持有 slot
和 `closed`，避免把启动/停止竞态逻辑散落在入口：

```js
// index.mjs
let slot = null
let closed = false      // stop 后置 true；start 在配置校验前拒绝

// runtime.mjs 的 createRuntimeSlot 内部
let runtime = null      // 已成功 start 的实例
let pending = null      // 正在 start 的实例
let starting = false

async function start() {
  if (runtime || pending || starting) throw new Error('dsh-imi wecom: runtime already started')
  starting = true
  let next = null
  try {
    next = createRuntime()
    pending = next
    await next.start()
    if (pending !== next) throw stoppedError()   // 启动中 stop 已清空 pending；catch 统一停止
    runtime = next
  } catch (error) {
    if (next) await next.stop().catch(() => {})
    throw error
  } finally {
    starting = false
    if (pending === next) pending = null
  }
}

async function stop() {
  const current = runtime ?? pending
  runtime = null
  pending = null
  if (current) await current.stop()
}

function send(text) {
  return runtime ? runtime.send(text) : Promise.resolve(false)
}
```

- index `start`：logger → `closed` 检查（抛 `backend already stopped`）→ 配置校验 →
  创建 slot（若为空）→ `await slot.start()`。
- index `stop`：`closed = true`；`if (slot) await slot.stop()`；重复调用安全。
- index `send`：`slot ? slot.send(text) : Promise.resolve(false)`。
- 启动中 stop：`slot.stop()` 抓到 `pending`，调用其 stop；`next.start()` 若随后返回，
  slot 发现 `pending !== next`，抛 `STOPPED`，由 catch 统一 `next.stop()`；不会把已停实例赋给 runtime。
- stop 后再次 start：`closed` 在配置校验前拒绝，不会新建 runtime。
- start 失败（SDK 缺失/构造/同步 connect 抛错）：slot catch 清理 next，
  `runtime/pending/starting` 复位；index 直接 rethrow，`closed` 不变。
- `slot` 是纯状态机，可注入 fake `createRuntime`，测试无需 SDK/网络。

runtime stop 顺序：

1. `stopped = true`、`started = false`、`ready = false`；
2. 当前 item（`currentItem`）和队列中所有 item 以 `false` settle，清除 deadline timer；
   `currentItem = null`；
3. `client.disconnect()`（SDK 清理 pending ack、重连定时器、socket）；抛错只记 warn，不阻断 stop；
4. `client.removeAllListeners()`（可选，失败忽略）；
5. `client = null`、`output = null`、seen 清空。

- runtime `start` 可能在 `await createClient` 中；stop 置 stopped 后，start 在继续时检查并
  走清理/`STOPPED` 路径，不会留下已连接 client。
- 不等待 pump 无限结束：disconnect 会使 SDK pending send reject；即使底层 promise 不
  settle，`send` 的 Promise 也已经以 false 结束，不会让 core 永久等待。
- stop 返回后：入站 guard + 监听已移除，**不再调用 `imi_core_input`**；未完成 send 均为 false。
- 不删除/不修改任何 DSH 会话、窗口、偏好状态。

### 5.5 启动失败清理

- 只有以下 `start` 失败路径需要清理：SDK 缺失/client 构造失败、client 方法非法、
  `connect()` 同步抛错、启动中 stop。清理动作：
  - `disconnect()`；
  - `removeAllListeners()`；
  - 清空 client、ready、started；
  - 不留下定时器/监听器/队列 item。
- `slot.start` 的 catch 调用 `next.stop()`（幂等）后 rethrow；`runtime/pending/starting`
  复位，保证不残留；index 直接向上抛，`closed` 不变。
- **网络/认证失败不是启动失败**：start 已返回并保持 started=true；runtime 只把 ready
  置 false、记录日志，由 SDK 后台重试；终态需用户重启进程。
- 正常生命周期只 `start` 一次；stop 后 start 被 `closed` 守卫拒绝，不依赖失败重试。

## 6. 入站

### 6.1 帧与字段

```js
{
  cmd: 'aibot_msg_callback',
  headers: { req_id: '...' },
  body: {
    msgid: '...',
    aibotid: '...',
    chatid: '...',            // 仅群聊
    chattype: 'single' | 'group',
    from: { userid: '...' },
    msgtype: 'text' | 'mixed' | 'image' | 'voice' | 'file' | 'video',
    text: { content: '...' },
    mixed: { msg_item: [
      { msgtype: 'text', text: { content: '...' } },
      { msgtype: 'image', image: { url: '...' } },
    ] },
    quote: { msgtype: 'text' | 'mixed' | 'voice' | 'image' | 'file', ... },
  },
}
```

只处理 `cmd === 'aibot_msg_callback'`；`aibot_event_callback` 等其它帧直接忽略。

### 6.2 归一化顺序

`runtime.onMessage(frame)`：

1. 若 `!started || stopped || !ready` 直接返回。
2. `msgidOf(frame)`：`body.msgid` 必须是非空字符串；否则忽略。
3. `normalizeInbound(frame)` 做结构校验、文本提取、群聊 @ 剔除、引用拼装；
   返回 `null` 表示忽略。
4. `seen.remember(msgid)`：重复 msgid 忽略（LRU，见 6.6）。
5. `allowedUsers` 过滤：非空时要求 `allowedUsers.includes(inbound.senderId)`；拒绝则忽略。
6. **先更新输出点**：`output = { chatId: inbound.chatId }`。
7. 记录 info 日志（只记 `single`/`group`，不记正文/chatId/发送者）。
8. `callCore(inbound.text)`：同步调用 `sendInput(text)`；若返回 Promise，挂
   `.catch` 记录 `core input failed (CODE)`，不 rethrow。

顺序要点：

- 去重在 allowedUsers 之前：被拒绝的消息也记住，避免平台重推时反复处理/刷日志。
- 输出点必须在调用 core **之前**更新：core 可能在输入处理里同步触发 `send`。
- 先剔正文 @，再拼引用；引用内容不做 @ 剔除。
- 一条用户气泡只调用一次 core；引用块和正文在同一个字符串里。

### 6.3 文本提取

`inbound.mjs` 的 `extractText(body)`：

- `msgtype === 'text'`：取 `body.text.content`，必须是字符串；否则返回 `null`。
- `msgtype === 'mixed'`：
  - `body.mixed.msg_item` 必须是数组；
  - 只保留 `item.msgtype === 'text'` 且 `item.text.content` 是字符串的 item；
  - 按数组顺序用 `\n` join；
  - 一个 text item 都没有 → `null`。
- 其它 `msgtype`（`image`/`voice`/`file`/`video` 等）→ `null`，不处理 `voice.content`。
- 提取后 `trim()`；空字符串 → `null`。
- 不把一条消息拆成多次 core 输入；`mixed` 文字 + 图片只送文字，图片丢弃。
- 正文中的换行原样保留（除首尾 trim），不按换行拆分 core 输入。

### 6.4 群聊前导 @ 剥离

- 仅 `chattype === 'group'` 执行；`single` 不剥。
- 在文本提取、`trim()` 之后，用参考实现同款启发式正则剔除**开头一个** mention：

```js
text = text.replace(/^\s*@\S+(?:\s+|$)/u, '').trim()
```

- 剔除后为空 → 整条消息忽略（即使带引用，也不只送引用块）。
- 在“平台总是把机器人 mention 放在开头 `@机器人 `”的前提下，其他用户的 `@` 保留；
  引用块里的 `@` 不剥。
- 已知限制（README/protocol 必须写）：
  - 机器人显示名含空格时，`\S+` 只能吃掉第一段，可能残留名字后半段；
  - 若首个 token 不是机器人 mention（如 `@alice @bot 文本`），正则可能**误删别人的
    `@alice` 并保留机器人的 `@bot`**；这不是“剔不掉”，而是内容错误；
  - mention 后没有空白（如 `@机器人,你好`）时，`\S+` 会把后续整段当作 token，
    可能误删正文；平台正常格式是 `@机器人 ` 前缀；
  - **只剔开头一个，不是所有出现**；合同 §3 要求“剔除所有出现”，但 WeCom 帧没有
    bot 名/mention 列表，首版只能按前导启发式，属于已知合同偏差；
  - 首版不提供 `botName` 精确剔除配置；真机确认有问题再作为后续增强。
- 群聊不校验正文是否 `@bot`：平台只投递 @ 消息，这是地址判定依据（见 2.2）；
  该行为是**平台假设，不是 SDK/协议保证**。

### 6.5 引用拼装

`buildQuoteBlock(body.quote)`：

1. 从 quote 提取文字：
   - `quote.msgtype === 'text'` → `quote.text.content`；
   - `quote.msgtype === 'mixed'` → `quote.mixed.msg_item` 中 `msgtype === 'text'` 的
     `item.text.content`，按 `\n` join；
   - `quote.msgtype` 为 `image`/`file`/`voice` 或没有可用文字 → 返回空串，不拼引用块。
2. `\r\n?` 统一为 `\n`。
3. 去掉末尾空行（`lines.at(-1).trim() === ''` 时反复 pop）。
4. 每行前加 `> `，行间 `\n`，块尾加一个 `\n`。
5. 块内空行变成 `> `（以 `> ` 开头），符合合同“不要出现不以 `> ` 开头的空行”。
6. 引用块后直接接正文，中间不空行。

示例：

```text
> 被引用的第一行
> 被引用的第二行
用户本次正文
```

- 顺序：先对正文做群聊 @ 剔除和 trim，再 prepend 引用块。
- 引用帧没有发送者/时间/msgid，引用块不带“某某说”。
- 首版不截断引用：引用来自单条消息，平台侧已有长度约束；若真机发现超长引用影响
  prompt，再增加 `maxQuoteChars`（默认如 2000）作为后续优化。
- quote-only（正文剔除 @ 后为空）不调用 core。

### 6.6 `msgid` 去重

- `inbound.mjs` 提供 `createSeenStore(max = 1000)`：
  - `remember(id)`：首次返回 true；重复返回 false，并把该 id 移到 Map 末尾（LRU）；
  - 超过 `max` 淘汰最旧；
  - `clear()` 供 stop 使用。
- `MAX_SEEN_IDS = 1000`；纯内存，不落盘，不跨重启。`max` 必须是正整数。
- 平台重推同一 `msgid` 时只处理一次；断线重连后平台是否补推未验证，首版不依赖补推。
- 去重范围是“通过结构校验且文本非空的合法气泡”；图片/事件/畸形帧不进入 LRU，
  重复到达也只是反复忽略，无副作用。
- 1000 条是经验值；淘汰后同一 msgid 再出现会被当作新消息，属于有界内存的已知取舍。

### 6.7 输出点

- 输出点 = **最后一条有效入站**，只保存 `{ chatId }`：
  - `chattype === 'single'` → `chatId = from.userid`；
  - `chattype === 'group'` → `chatId = chatid`（必须非空）。
- 在 `sendInput` 之前更新；发送本身不改变输出点。
- `send` 入队时快照目标，后续输出点移动不影响已入队消息。
- 没有输出点时 `send` 返回 false，不缓存到下一次输入，避免发过期消息。
- 不持久化；进程重启后等第一条有效输入。
- 不做按 turn 来源路由；并发/异步场景下输出可能发到后来移动过的输出点，这是单窗口模型的
  既定取舍。

### 6.8 忽略清单

以下情况不调用 core：

- `cmd` 不是 `aibot_msg_callback`；
- `chattype` 不是 `single`/`group`；
- 群聊缺 `chatid`；私聊缺 `from.userid`；
- `from.userid`、`msgid` 缺失/非字符串/空白；
- `msgtype` 不是 `text`/`mixed`（图片、文件、视频、语音等）；
- `mixed` 没有 text item；
- 正文 trim 后为空；
- 群聊剔除前导 mention 后为空；
- `allowedUsers` 非空且不含 `from.userid`；
- `msgid` 重复；
- 已 stop / 未 ready / 未 start；
- 机器人自己发的消息：平台通常不会作为 msg callback 回推，帧里也没有 bot 标志，
  首版不做额外判断；这是平台假设，不是协议事实。若真机确认
  `from.userid === body.aibotid`（或等于 config botId）可用于自消息识别，再考虑加廉价防御。

### 6.9 调用 core

- `runtime` 注入的 `sendInput` 就是 `index` 传入的 `imi_core_input`。
- 调用形式：`callCore(text)`，内部 `try { sendInput(text) } catch`，并对 thenable 挂
  `.catch`；日志只记错误 code，不打印正文。
- 一条气泡一次调用；不得在 `send` 的同步栈内调用 core（入站走 SDK 事件回调，天然分离）。
- `imi_core_input` 自身不会 reject；fake 测试可能抛错，runtime 必须吞掉并记录。

## 7. 出站

### 7.1 payload 与目标

- 固定 payload：

```js
await client.sendMessage(chatId, {
  msgtype: 'markdown',
  markdown: { content: chunk },
})
```

- `chatId` 来自输出点快照，字符串：
  - 私聊 = `from.userid`；
  - 群聊 = `chatid`。
- 不使用 `reply`/`replyStream`/`response_url`：输出点是“最后一条有效输入”，
  core 的 send 可能在任何时候发生；主动 `sendMessage` 与输出点模型一致。
- 不传引用/回复参数；企业微信主动发送没有引用参数。
- 群聊主动发送的时效/会话活跃要求需真机验证（见 13）；平台拒绝就返回 false。

### 7.2 UTF-8 字节安全分段

`segmentText(text, maxBytes = 18000)` 必须满足：

1. `join('') === text`：不 trim、不丢字符、不改写；空串返回 `[]`。
2. **每个 chunk 非空**；空输入除外，不允许产生空物理气泡。
3. 每个 chunk 的 `Buffer.byteLength(chunk, 'utf8') <= maxBytes`。
4. 不拆多字节字符：按 Unicode code point 迭代，代理对整体处理。
5. 不拆 CRLF：硬切时若切点前是 `\r`、切点后是 `\n`，切点前移一位。
6. 优先按行切：在当前 chunk 的字节预算后半段有换行时，切在换行之后。
7. 保护最后一行（footer 所在行）：最后一行字节数 <= `maxBytes` 时，把它整体留给最后一个
   chunk；前面的 chunk 不侵入该行。
8. 单行超长：硬切，仍保证前进（`maxBytes >= 4`，一个 code point 最多 4 字节）。
9. `maxBytes` 必须是 >= 4 的整数，否则 `TypeError`。

实现要点（伪代码，不是实现）：

```text
if text === '' → []
if !int(maxBytes) || maxBytes < 4 → throw

lastNL = text.lastIndexOf('\n')
tailStart = lastNL + 1
tailBytes = byteLength(text.slice(tailStart))
protectTail = lastNL >= 0 && tailStart > 0 && tailBytes > 0 && tailBytes <= maxBytes

start = 0
while start < text.length:
  if protectTail && tailStart > start
     && byteLength(text.slice(start, tailStart)) <= maxBytes:
    cut = tailStart
  else:
    scan code points from start, accumulating bytes until maxBytes
    candidate = end of last fitting code point
    if last newline in the second half of the budget: cut = after that newline
    else cut = candidate
    if cut > start && text[cut-1] === '\r' && text[cut] === '\n': cut -= 1
    if cut <= start: cut = candidate   // 至少前进一个 code point
  chunks.push(text.slice(start, cut))
  start = cut
// 关键：最后一段只在还有剩余时追加，避免短文本产生 ['原文', '']
if start < text.length:
  chunks.push(text.slice(start))
```

- 反例（B3）：旧伪代码无条件 `chunks.push(text.slice(start))`，短文本
  `segmentText('hello', 18000)` 会得到 `['hello', '']`，多发一个空 markdown 气泡；
  现在必须返回 `['hello']`。
- 所有测试都断言 `chunks.every(chunk => chunk.length > 0)`；空输入单独返回 `[]`。

- 采用 18000 bytes 而不是字符数：企业微信是 UTF-8 字节约束；中文/emoji 下字符数与字节数
  差异很大。
- 18000 是参考实现验证过的安全预算（`MAX_REPLY_BYTES = 18_000`），低于 SDK 注释的
  20480 bytes stream 上限；主动 markdown 的精确上限未在 1.0.7 文档写明，真机再确认。
- 不 trim：空白和换行也是内容；与参考实现的 `splitUtf8` 不同。
- 不保证 Markdown 结构完整：超长代码块/列表可能被切到两个气泡，客户端分别渲染；
  内容不丢，但显示可能不理想。首版不做 markdown-aware 分段。

### 7.3 发送队列、顺序与并发

- 队列状态（runtime 内部）：
  - `queue`：item 数组；
  - `pumping`：是否已有 pumpLoop 在跑；
  - `currentItem`：当前正在发送的 item；
  - `item = { text, target: { chatId }, deadline, settled, resolve, timer }`。

- `send(text)` 立即做前置检查：
  - 未 `started`、已 `stopped`、`ready !== true`、无 `output` → `Promise.resolve(false)`；
  - `typeof text !== 'string'`、`text.trim() === ''` → false；
  - 否则快照 `{ chatId }`、计算 `deadline = now() + sendTimeoutMs`，创建 item 入队，
    设置 deadline timer，调用 `pump()`，返回 Promise。
  - deadline timer 到点：记录 warn，`settleItem(item, false)`；timer 用 `unref()`，
    `settleItem` 时清除。
- `settleItem(item, ok)` 幂等（deadline/stop/pump 三方都可能 settle）：
  ```text
  if (!item || item.settled) return
  item.settled = true
  clearTimeout(item.timer); item.timer = null
  item.resolve(ok)
  ```
- `pump()` 是唯一启动入口，负责单消费者守卫：
  ```text
  if (pumping || stopped) return
  pumping = true
  pumpLoop().catch(error => log('warn', `send queue failed (${codeOf(error)})`))
  ```
- `pumpLoop()` 按 FIFO 取 item，**退出前必须补泵**：
  ```text
  try {
    while (!stopped && queue.length > 0) {
      const item = queue.shift()
      if (item.settled) continue          // deadline 已 settle 的 item 直接跳过
      currentItem = item
      let ok = false
      try {
        await deliver(item)
        ok = !stopped && !item.settled
      } catch (error) {
        if (!item.settled && !stopped) log('warn', `send failed (${codeOf(error)})`)
        ok = false
      } finally {
        currentItem = null
        settleItem(item, ok)
      }
    }
  } finally {
    pumping = false
    if (!stopped && queue.length > 0) pump()   // 消除“判断为空→新入队”的丢唤醒
  }
  ```
- `deliver(item)`：`chunks = segmentText(item.text, 18000)`；空数组按失败处理（防御）；
  每个 chunk 发送前检查 `ready`，但最终 `ok` 不再叠加 `ready`（避免最后一个 ack 后刚好
  断开把已送达消息标成 false，复审 N1）；
  每个 chunk 发送前检查：
  - `stopped` 或 `item.settled` → 抛 `STOPPED`；
  - `ready !== true` → 抛 `NOT_READY`（断线期间不继续发剩余分片）；
  - `now() >= item.deadline` → 抛 `TIMEOUT`；
  - 然后 `await client.sendMessage(...)`，检查 resolved 的非 0 `errcode`；
  - 所有 chunk 成功才返回。
- 顺序保证：
  - `send` 的入队是同步的，调用顺序 == 入队顺序；
  - `pump()` 的 `pumping` 守卫保证同一时刻只有一个消费者，不会因并发 `send` 启动多个
    pumpLoop；
  - 同一 item 的所有 chunk 在 `deliver` 内连续 `await`，不会被其它 item 插队；
  - `finally` 补泵保证 pumpLoop 退出边界新入队的 item 不会丢唤醒；
  - 不依赖 SDK 的 `req_id` 调度顺序。
- stop 与 pump 的交互：
  - stop 先置 `stopped=true`，再 settle 当前 item 和队列全部 item（false）、清 timer；
  - pumpLoop 的 `finally` 看到 `stopped` 后不再补泵；
  - 当前 `await sendMessage` 返回后，`deliver` 在下一个检查点看到 `stopped/settled`
    抛错，不再发后续 chunk；
  - stop 不等待 pumpLoop 结束；`send` 的 Promise 已由 settleItem 结束。
- 队列无长度上限：每个 item 都有 deadline，过期 item 会被 settle false 并由 pump 跳过；
  由 core 的输出流控控制气泡量。
- `now` 可注入（默认 `Date.now`），便于测试 deadline 检查；deadline timer 仍是真实
  `setTimeout`，测试用较小 `sendTimeoutMs` + `waitFor`，不依赖毫秒级精确顺序。

### 7.4 ack、超时、失败

- `client.sendMessage` 的 Promise 由 SDK 根据 ack 决定：
  - resolve（errcode 0）→ 该 chunk 成功；
  - reject（errcode != 0、ack 超时 5s、socket 断开）→ 该逻辑消息失败。
- backend 额外防御：若 `await` 得到的对象带非 0 的数值 `errcode`，按失败处理（记录 code）。
- 每条逻辑消息的 deadline 覆盖排队 + 分段 + 所有 chunk；默认 30000ms，可配置。
  deadline 到了：
  - timer 把 item settle 为 false；
  - pump 在下一个检查点停止发送剩余 chunk；
  - 已发出的物理气泡不回滚（可能部分送达），返回 false 符合合同。
- 不重试、不做客户端限流、不做发送预算、不做断线补发：
  - SDK ack 已给出明确成功/失败；
  - 重试会引入重复发送、顺序和幂等复杂度；
  - 平台 45009（频率限制）等错误码只记录 code，返回 false；
  - core 收到 false 后自己发 `[发送失败] 消息未送达。`。
- 失败日志只记 `errcode`/`code`/`name`，不打印 ack frame、消息内容、chatId。
- `send` 永不 reject：所有异常在 pump 内捕获并 settle false。
- **deadline 不能取消在途的 `client.sendMessage`**（N5）：timer 只把逻辑消息 settle false，
  已 await 的 SDK 请求无法撤回；正常由 SDK 自身 5s ack 超时 reject。若 fake/SDK 的 Promise
  永不 settle，pump 会停在该 await，后续 item 只能各自 deadline false；stop 仍能返回。
  首版不额外 race/取消在途请求，也不期望“挂住后后续 item 继续发送”。

### 7.5 stop 与在途发送

- stop 时：
  - 当前 item 立即 settle false；
  - 队列所有 item settle false 并清 timer；
  - disconnect 使 SDK pending send reject；
  - pump 在下一次检查点看到 `stopped`/`settled` 后退出，不再调用 `sendMessage`。
- stop 不等待 pump 完成：即使某个 fake/SDK promise 永不 settle，`send` 的 Promise 已经
  false，core 不会挂起。
- stop 返回后不再有新的 `sendMessage` 调用；晚到的 `send` 直接 false。

## 8. 错误与安全

### 8.1 凭据

- `botId`/`secret` 只从环境变量读取，变量名可配置；不写 YAML、不写状态文件、不写磁盘。
- 错误信息只包含变量名，不包含变量值。
- 不把 `secret` 传给日志、错误 message、`cause`（client 构造错误会被 sanitize）。
- 不提供直接写 `botId`/`secret` 的配置键。
- `wsUrl` 必须是可信地址：SDK 会向该地址发送 bot secret；不要在 URL 中带 userinfo
  或把不可信网关填进来。README 要提醒。
- 运行期不在日志中打印 client options。

### 8.2 日志

- 统一使用 `context.logger`；不 `console.log`。
- 前缀：`[dsh-imi:backend:wecom] `。
- 允许记录：连接/认证/重连/断线/踢下线/发送失败等事件，以及 `code`/`name`/`errcode`/
  `attempt`/超时毫秒数/固定摘要 `auth-failed` 等诊断字段。
- 禁止记录：`secret`、完整 client options、原始 SDK frame/body、用户正文、引用内容、
  `msgid`、`chatid`、`from.userid`、ack frame 原文。
- SDK 内部 logger 使用全 silent（`debug/info/warn/error` 均 no-op），避免 SDK 把原始帧
  或认证细节打进日志；所有对外日志由 backend 自己控制。
- 所有 logger 调用包 try/catch，日志失败不能影响 backend。

### 8.3 错误归类

| 场景 | 行为 |
| --- | --- |
| 缺 `context.logger` | 抛精确合同错误，插件加载失败 |
| 配置/env 缺失/非法 | `start` 抛 `dsh-imi wecom: ...`，不触发 SDK/网络 |
| SDK 未安装 | `start` 抛缺依赖错误（含包名/安装提示），不泄露凭据 |
| SDK client 构造失败 | 抛 sanitize 后的错误（code/摘要），不带 options/cause |
| 启动时网络/认证失败 | **不失败 start**；`ready=false`，error 日志（code/摘要），SDK 后台重试 |
| 启动时认证/重连终态 | error 日志；`ready=false`；插件保持加载；用户检查网络/凭据后重启进程 |
| 运行期断线 | `ready=false`，warn；SDK 自动重连；不重启 client |
| 认证/重连终态 | error 日志（code）；`ready=false`；不自愈，需重启进程 |
| 被踢下线 | warn；`ready=false`；不自愈；一个 bot 一个进程 |
| 发送 ack 失败/超时 | warn（code）；`send=false`；不重试 |
| 未 ready/无输出点/未启动/已 stop | `send=false`，不排队等重连 |
| core input 回调异常 | warn（code），不冒泡、不影响后续入站 |

### 8.4 明确的自愈边界

- **网络抖动**：SDK 重连；backend 只更新 `ready`/日志。
- **认证临时失败**：SDK 在自己的 `maxAuthFailureAttempts` 内重试；超过后 emit 终态，
  backend 不再启动第二套循环。
- **重连耗尽**：终态，`ready=false`，需用户重启进程。
- **被踢**：不自动重连（会再次互踢）；需确认没有第二个进程使用同一 bot 后重启。
- **发送失败**：不重试；由 core 展示失败气泡，用户可重发。
- **断线期间的消息**：长连接没有 cursor/补拉；首版接受可能丢失，不做补发。

## 9. 与 backend 合同的逐项映射

| 合同项 | wecom 首版实现 |
| --- | --- |
| 三个导出 | `index.mjs` 只导出 `imi_backend_start/stop/send` |
| 零 DSH import | 只相对 import `../../../src/port.mjs`；不 import DSH/cordis/SDK 顶层 |
| `start` 校验 logger | 精确错误 `imi_backend_start: missing context.logger`，先于配置 |
| `start` 配置错误 | 缺 env/非法 allowedUsers/非法 `sendTimeoutMs`/非法 wsUrl 直接抛 |
| `start` 不阻塞 apply | 配置校验后懒加载 SDK、创建 client、注册监听、`connect()` 后立即返回；不等待 authenticated |
| `start` 网络语义 | 网络/认证失败后台重试/日志，`ready=false`；不让插件加载失败 |
| `start` 返回状态 | 只保证已开始；`ready` 由 `authenticated` 事件维护；未 ready 时 send false |
| `stop` 幂等 | 是；settle 队列 false；disconnect；返回后不再 core |
| index 启动/停止竞态 | `pending` 可被 stop 停掉；`closed` 守卫 stop 后不再 start；start 返回后不安装已停实例 |
| `send` 返回 boolean | ack 成功 true；失败/超时/无输出点/未 ready/已 stop 为 false |
| `send` 并发安全 | FIFO 单消费者；`pumping` 守卫 + finally 补泵 + settled 跳过；物理顺序 == 调用顺序；分片连续 |
| `send` 有限时间 | 每条逻辑消息 deadline（默认 30s）；timer settle false |
| `send` 不回 core | 入站走 SDK 事件回调，`send` 内不同步触发 core |
| 分段 | UTF-8 字节，18000 bytes/条，无损、每段非空，不拆代理对/CRLF，保护最后一行 |
| 入站一次气泡一次调用 | text/mixed 合成一个字符串，只调用一次 |
| 私聊 | 所有 text/mixed 文字消息；媒体/空正文忽略 |
| 群聊 @ | 依赖平台只投递 @；backend 剔前导 `@\S+`；无结构化 mention |
| allowedUsers | `from.userid` 精确匹配；空 = 不限制；core 看不到被拒消息 |
| 剔除 @bot | 只剔群聊开头一个 mention；引用内容不剔 |
| 引用拼装 | text/mixed text → 每行 `> `；图片/文件/语音引用省略 |
| 输出点 | 最后有效入站 `{ chatId }`；调用 core 前更新；不持久化 |
| `outboundQuote` | 不提供；出站永远不引用 |
| 状态 | 无 cursor/stateFile/媒体缓存；只有内存 seen |
| 日志 | `[dsh-imi:backend:wecom]`；不打印 secret/正文/完整帧 |
| 单进程单 bot | 是；一个 bot 不能同时跑两个进程 |

## 10. 测试计划

### 10.1 运行方式与约束

```sh
node --test backends/wecom/tests/*.test.mjs
```

- 不访问网络、不安装/不 import `@wecom/aibot-node-sdk`、不绑定全局 core port。
- runtime 测试注入 fake `sendInput`、fake `createClient`、可选 `now`；
  client 测试注入 fake `loadSdk`；index 测试用配置失败/closed 守卫和 `createRuntimeSlot`
  注入 fake runtime，不进入真实 SDK。
- 不写文件、不读 agent 状态；只使用 `node:test`、`node:assert/strict`、`node:events`。
- deadline/短超时用 20–50ms 真实 timer，配合 `waitFor` 宽限轮询；断言“最终 false/被调用”
  而不是毫秒级精确顺序；必要时用注入的 `now` 推进 deadline 检查。
- 每个测试 stop runtime，避免悬挂；所有日志断言用 `silentLogger` 的 entries。
- 新增测试会被根 `npm test` 的 `backends/*/tests/*.test.mjs` 自动收集。

### 10.2 fake 设计

`tests/helpers.mjs`：

- `silentLogger()`：记录 `{ level, args }`，提供 `debug/info/warn/error`；用于日志脱敏断言。
- `FakeClient extends EventEmitter`：
  - `connect()`：默认**不发任何事件**（让 start 立即 resolve，模拟后台认证）；可传
    `autoAuthenticate: true` 时 `queueMicrotask(() => emit('authenticated'))`；
    返回 `this`（与 1.0.7 一致）；
  - `disconnect()`：标记 disconnected，拒绝所有 pending 的 send deferred；
  - `sendMessage(chatId, body)`：记录 `{ chatId, body }`，默认 resolve `{ errcode: 0 }`；
    可切换为 reject、永不 resolve、按调用返回 deferred；
  - 支持测试主动 emit `error`/`disconnected`/`reconnecting`/`authenticated`/
    `event.disconnected_event`。
- `deferred()`、`waitFor(predicate)`、`textFrame()`/`groupFrame()`/`singleFrame()` 构造器。
  runtime 仍支持注入 `now` 供 deadline 测试使用，但不需要独立的 clock helper。
- 除 lifecycle 的“未认证”用例外，runtime-inbound/runtime-send 测试统一先 `start`、
  再 emit `authenticated`，然后注入入站/调用 `send`。

### 10.3 用例清单

#### config.test.mjs

1. 默认值：env 名、`allowedUsers=[]`、`sendTimeoutMs=30000`、
   `maxReconnectAttempts=10`、`wsUrl=null`、对象/数组 frozen。
2. 自定义 env 名 + 自定义值；allowedUsers trim/去重；wsUrl 规范化；maxReconnectAttempts=-1。
3. 未知键/key 乱序忽略。
4. 缺 botId / 缺 secret：错误包含 env 名，不包含值。
5. 非法 allowedUsers：`null`、非数组、数字项、空字符串项；`{}`/`undefined`（键缺省）分别报错/默认 `[]`。
6. 非法 `sendTimeoutMs`：0、负数、小数、字符串、`null`、`> 600000`；`600000` 边界接受。
   显式 `null` 的 `botIdEnv`/`secretEnv`/`maxReconnectAttempts` 报错。
7. 非法 wsUrl：http、乱码、空字符串。
8. 非法 maxReconnectAttempts：-2、小数、字符串。
9. raw 为 null/数组。
10. secret 不出现在任何错误 message 中。

#### inbound.test.mjs

1. 私聊 text：字段归一化，`chatId=senderId`。
2. 群聊 text：`chatId=chatid`；前导 `@机器人 ` 剔除；多个空格/制表符。
3. 群聊缺 `chatid`、私聊缺 `from.userid`、缺 `msgid`、非法 `chattype` → null。
4. `mixed`：text item 按顺序 `\n` 拼接；image item 忽略；只有 image → null。
5. `image`/`voice`/`file`/`video` msgtype → null（不处理 voice.content）。
6. 空正文/纯空白/群聊只 `@bot` → null。
7. 在“平台前置 `@机器人 `”前提下，正文中间/后面的 `@其他用户` 保留；单聊正文不剥 `@`；
   补 `@alice @bot 文本` 用例，确认当前启发式会误删 `@alice`（记录为已知限制）。
8. quote text：多行、CRLF、末尾空行 → 每行 `> `；quote mixed text；quote image/file/voice 省略。
9. 正文 @ 先剔除，再拼引用；引用里的 `@` 保留。
10. 带引用但正文剔除后为空 → null。
11. `allowedUsers`：空数组放行；精确匹配放行；不匹配拒绝；大小写敏感。
12. `createSeenStore`：首次 true、重复 false、超限淘汰最旧、命中续期（LRU）、max 校验。
13. `msgidOf` / `stripLeadingMention` 边界。

#### segment.test.mjs

1. 空串 → `[]`；短文本 `segmentText('hello', 18000)` → `['hello']`，不是
   `['hello', '']`；所有 chunk 非空。
2. 多行文本按行切；每 chunk 字节数 <= max；`join('') === input`；
   `chunks.every(chunk => chunk.length > 0)`。
3. 中文 + emoji：不拆多字节 code point，chunk 可正常解码。
4. 代理对：不出现半个代理对/替换字符；join 不变。
5. CRLF：不出现前 chunk 以 `\r` 结尾且后 chunk 以 `\n` 开头；join 不变。
6. 超长单行：硬切、始终前进、每 chunk 不超限。
7. 末尾行（footer）保护：最后一行 <= max 时完整出现在最后一个 chunk。
8. 不 trim：首尾空白/换行保留，join 不变。
9. 边界：总字节恰好等于 max → 单 chunk；末尾是 `\n` 或 `\r\n` 时没有空 chunk；
   单字符 `'a'`、max=4 等短文本边界。
10. max 非整数/<4 → TypeError。
11. 18000 生产预算下的大文本冒烟（无网络），无空 chunk。

#### client.test.mjs

1. import `client.mjs` 本身不加载 SDK（测试文件能直接运行即证明）。
2. `loadWecomSdk` 注入失败 importer：错误包含包名/版本/安装提示，不含 secret。
3. `createWecomClient` 注入 fake `WSClient`：options 正确（botId/secret/
   maxReconnectAttempts/wsUrl 有/无）；SDK logger 为 silent。
4. SDK 没有 `WSClient`、client 缺 `connect`/`disconnect`/`sendMessage` → 清晰错误。
5. 构造函数抛错 → sanitize，不含 options/secret。
6. `isTerminalSdkError` 识别两个 code/name，其它返回 false。

#### runtime-lifecycle.test.mjs

1. **start 不等待认证**：fake `connect()` 不发任何事件；`start()` 直接 resolve；
   `createClient`/`connect` 各调用一次；`started=true` 但 `ready=false`，`send` false。
2. 认证事件后台到达：start 已 resolve 后 emit `authenticated`；`ready=true`；
   此时有输出点才可发送（先注入一条入站再 send true）。
3. 启动期间发 `error`/`disconnected`/`reconnecting`：start 不 reject、不抛；
   `ready=false`、日志记录；之后 emit `authenticated` 恢复 ready。
4. 启动期间终端 error：start 仍已 resolve（不因认证失败 reject）；`ready=false`、
   error 日志含 code；不重启 client；send false。
5. stop 打断启动：`createClient` 用 deferred 挂起；调用 start 后立即 stop；
   stop 后 resolve createClient；start 以 `STOPPED`/清理结束，不留下 client/监听；
   send false；不调用 core。
6. `connect()` 同步抛错（N5）：start reject；disconnect + removeAllListeners；
   send false；stop 安全。
7. stop 幂等；stop 后 start 拒绝（runtime already stopped）；stop 前 send false；
   正常 start 后再 stop。
8. 断线/重连：`disconnected`→ready false；`reconnecting`→ready false；
   `authenticated`→ready true；send 可用性随之变化。
9. 运行期 terminal error：ready false、error 日志、`connect` 不再调用（无 supervisor）；
   send false。
10. `event.disconnected_event` 被踢：ready false、warn、不重连、send false。
11. 日志脱敏（N6）：start 失败、error 事件、stop、core input 抛错期间，
    `JSON.stringify(logger.entries)` 不含测试 secret、botId、正文、chatId、msgid。
12. stop 后旧 client 再 emit `authenticated`/`message`：ready 仍 false、不调用 core、
    send false。
13. 普通 `Error('Authentication failed: ...')`：日志记 `auth-failed`，不打印原始 message（N1）。
14. runtime 直接并发 `start()`：第二次抛 `runtime already starting`（N5）；
    非数组 `allowedUsers` 构造 runtime 直接 TypeError（fail closed）。

#### runtime-inbound.test.mjs

1. 私聊 text → core 收一次；回复发到 sender。
2. 群聊 text → 回复发到 chatid。
3. allowedUsers：允许的进；拒绝的不进；输出点不因拒绝而移动（send false）。
4. msgid 去重：同一帧两次 → 只进一次。
5. quote 拼装 → core 收到的字符串是 `> ...\n正文`。
6. 群聊 `@机器人` 剔除后再拼引用；引用里的 @ 保留；只 @bot → 不进 core。
7. mixed 文字/图片：只送文字；只有图片 → 不进 core。
8. 非 text/mixed、event 帧、错误 cmd、畸形 body → 不进 core。
9. 输出点在 core 之前更新：`sendInput` 内同步调用 `runtime.send`，fake 记录到正确 chatId。
10. stop 后 emit message → 不进 core。
11. `sendInput` 抛错/reject → 记录 warn，不崩溃；后续消息仍可处理。
12. 日志不包含正文/quote/chatId/sender。

#### runtime-send.test.mjs

1. 未 ready（尚未 authenticated）/无输出点/未 start/已 stop → false；
   空串、空白、非字符串 → false 且不调用 SDK。
2. payload 形状：`{ msgtype:'markdown', markdown:{ content } }`；chatId 正确。
3. 大文本分段：每个 content 字节 <= 18000；拼接等于原文；至少 2 个非空分片；
   分片连续。
4. 并发顺序：同时发 A（多分片）、B、C；fake `sendMessage` 用 deferred 控制完成顺序；
   断言物理调用顺序为 A 全部分片 → B → C，且 A 的 chunk 连续；三个 Promise 最终 true。
5. 无丢唤醒：pump 退出后立即连续 `send`（多轮边界）第二个消息被及时处理并 true，
   不依赖它的 deadline 到期；用 fake send 的 microtask/deferred 控制边界。
   补 N1：最后一个 ack resolve 后立刻 emit `disconnected`，断言该条 send 仍为 true。
6. settled item 跳过：第一条 send 挂起，第二条入队后 deadline 到期 settle false；
   放行第一条后，pump 跳过第二条，第二条不产生 `sendMessage` 调用。
7. stop 在途：第一条多分片，第一个 chunk 挂起时 stop → send false；disconnect 调用；
   队列 item 全 false；放行第一个 chunk 后不再发后续 chunk；stop 再调用幂等。
8. ack 失败：某分片 reject（带 errcode）→ 该条 false；日志只有 code；下一条仍可成功；
   失败消息不重试；resolved 但 errcode 非 0 也 false。
9. deadline 不取消在途请求（N5）：fake 永不 resolve，`sendTimeoutMs` 小值 → send 有限时间
   false；stop 不悬挂；不期望后续 item 继续发送；无 unhandled rejection。
10. 断线：emit `disconnected` 后 send false（不排队等重连）。
11. SDK 同步抛错 → send false，不冒泡；后续 send 仍可成功。
12. 日志脱敏（N6）：ack 失败/超时/stop 的日志 entries 不含 secret、正文、chatId、msgid、
    ack frame 原文。

#### index.test.mjs

1. `Object.keys(backend).sort()` 恰好三个合同函数。
2. stop before start 安全；send false；stop 幂等；stop 后 start 在配置校验前抛
   `backend already stopped`（缺 env 也成立，证明 closed 守卫先于 SDK）。
3. 缺 `context.logger`（空对象/undefined）抛精确错误，且不进入配置/SDK。
4. 缺凭据（自定义 env 名未设置）→ 错误包含 env 名、不包含 secret；不加载 SDK。
5. 非法配置（allowedUsers/sendTimeoutMs/wsUrl）→ 配置错误，不加载 SDK。
6. **slot 状态机**（import `createRuntimeSlot`，注入 fake runtime，不碰 SDK）：
   - start 创建 runtime 并 await start；成功后 slot.send 转发到 runtime；二次 start 拒绝；
   - start 挂起（deferred）时 slot.send 立即 false；stop 打断 start：
     start 以 STOPPED/清理结束，fake runtime 的 stop 被调用，slot.send false；
   - start 失败：slot reject、fake stop 被调用、不残留；之后可再 start（slot 本身无 closed）；
   - stop 后 slot.send false；stop 幂等。
7. 所有日志不包含 secret；配置错误/缺依赖错误信息不包含 env 值。

> index 的成功连接路径没有 SDK 注入 seam；slot 状态机用 `runtime.mjs` 的
> `createRuntimeSlot` 注入 fake runtime 覆盖（同一实现被 index 使用）。
> index 自身测 closed 守卫、配置失败、日志脱敏；真实连接路径由 runtime 测试覆盖。

### 10.4 不做自动化测试的部分

- 真实企业微信连接、认证、群 @ 投递、主动发送时效——需要 botId/secret 和真机，
  不进入 `node --test`；按 13 节清单联调。
- Markdown 客户端渲染效果。
- 代理/TLS 私有部署。
- index 的成功连接路径没有 SDK 注入 seam；它由 runtime/slot 测试和 code review 覆盖，
  不在 index.test 里启动真实 SDK/网络。

## 11. 需要 lead 集成的事项

实现子agent只写 `backends/wecom/**`；以下根文件由 lead 修改：

1. **`src/backends.mjs`**：静态表在 `feishu` 后增加
   ```js
   wecom: new URL('../backends/wecom/src/index.mjs', import.meta.url),
   ```
   路径为 `backends/wecom/src/index.mjs`；`knownBackends()` 顺序变为
   `['fake-tui', 'qq', 'wechat', 'telegram', 'feishu', 'wecom']`。
2. **`tests/foundation-backends.test.mjs`**：
   - 第 13 行 `knownBackends()` 期望数组加 `'wecom'`；
   - 第 38 行 `known: fake-tui, qq, wechat, telegram, feishu` 正则/断言加 `wecom`；
   - 把 `wecom` 加入 **`telegram and feishu backends load without their runtime
     SDKs installed`** 同一循环（或新建同样断言的 wecom 用例），断言三导出；
     不要只改 known 数组。`client.mjs` 顶层不 import SDK，满足该测试。
3. **`package.json`**：
   - `dependencies` 增加 `"@wecom/aibot-node-sdk": "1.0.7"`（精确版本，不加 `^`/`~`）；
   - `files` 的 `backends/*/src` 已覆盖新目录，不需改；
   - `scripts.test` 的 `backends/*/tests/*.test.mjs` 已覆盖新测试；
   - `keywords` 可加 `wecom`（可选）。
4. **根 `README.md`**（有多处列表，逐处加，避免只改一处）：
   - 渠道介绍/能力列表（约 :51、:62、:199、:234、:267）加 WeCom；
   - backend 表（约 :277）加一行：企业微信智能机器人 / WebSocket 长连接 /
     私聊 + 群聊 @ / 纯文本；
   - `backend` 配置枚举（约 :371）加 `wecom`；
   - 已实现 backend 说明（约 :404）和文档链接（约 :433）加 WeCom；
   - 依赖安装说明按现有风格补 “WeCom 需要 `@wecom/aibot-node-sdk`”。
5. **`docs/README.md`**：真实 IM backend 列表加
   [WeCom](../backends/wecom/docs/README.md) 链接。
6. 实现阶段产出 `backends/wecom/docs/README.md` 和 `protocol.md`（本设计只写
   `design.md`）；README/protocol 必须写清下面的“文档口径”。
7. 真实运行前在开发环境 `npm install` 安装 SDK；**测试不需要**安装。

### 11.1 README/protocol 必须写清的文档口径

- **平台假设**：群聊只支持 @bot 触发，“平台只投递 @ 消息”是部署前提，不是 SDK/协议
  保证；若平台行为变化，普通群消息会被当成输入，当前无运行时兜底。
- **前导 @ 启发式**：只剔开头一个 `@\S+`，不是合同要求的“所有出现”；机器人名含空格、
  mention 后无空白、首个 `@` 是别人时可能残留/误删/保留机器人 mention；真机验证
  `@alice @bot`、`@bot @alice`、`@all`、`@bot,文本`、回复 bot 不 @、普通群消息。
- **allowedUsers**：填企业微信 **userid**，不是显示名/昵称；空数组 = 不限制，
  生产建议填白名单。
- **outboundQuote**：WeCom 出站永远不引用，不消费 `outboundQuote` 配置。
- **未 ready 的 send**：断线/重连/未认证期间 `send` 直接 false，不排队等重连；
  失败由 core 显示失败气泡。
- **markdown**：出站用 markdown 消息承载原样文本；客户端可能按 Markdown 渲染，
  字符不丢但显示可能变化。
- **群聊主动发送时效**：`aibot_send_msg` 是否受“最近一次 @”时间窗限制需真机确认；
  失败即 false。
- **自消息**：平台通常不回推 bot 自己的 msg callback；这是假设，不是协议事实。
- **单 bot 单进程**：同一 bot 只能部署一个进程；被踢/终态不自愈，需重启。
- **网络失败**：启动时网络/认证失败不会阻止插件加载；看日志，SDK 自动重试；
  终态后检查网络/凭据并重启。
- **去重边界**：只对相同 `msgid` 去重；不同 `msgid` 的重推/重连补推可能重复，
  平台是否补推未验证。
- **测试命令**：`node --test backends/wecom/tests/*.test.mjs`。

## 12. 调研 openQuestions 的取舍

| # | 问题 | 首版取舍 | 理由 / 风险 |
| --- | --- | --- | --- |
| 1 | 主动发送是否支持 `msgtype:'text'`？ | **用 markdown**，不用 text | 1.0.7 `SendMsgBody` 无 text 分支；text 只用于欢迎语；参考实现主动发送用 markdown |
| 2 | 主动 markdown 上限 20480 还是 18000？ | **每物理气泡 ≤ 18000 UTF-8 bytes** | 参考实现验证过的预算，低于 20480 stream 注释；真机再确认 |
| 3 | 群聊是否绝对只投递 @bot？ | **信任平台只投递 @**，不做正文判断 | 无结构化 mention；平台行为假设，非协议保证；README 必须写清 |
| 4 | mention 文本格式？ | **只剔开头一个 `@\S+`**（启发式） | 与参考实现一致；名字含空格/无空白/首个 @ 是别人时可能残留或误删；只剔一个 |
| 5 | `chatid` 是否跨会话稳定？ | 只作为**不透明输出点**，不解析、不持久化 | 群解散/重建后即使复用也不影响内存输出点 |
| 6 | 平台是否重推 `msgid`？ | **内存 LRU 1000 条去重**，不落盘 | 有界内存；淘汰后重复无法识别；不依赖重连补推 |
| 7 | 外部联系人 `from.userid` 形态？ | 当作**字符串**，`allowedUsers` 原样精确匹配 | 不需要额外解析；README 提醒用真实 userid 填白名单 |
| 8 | 45009/48002 等 errcode 语义？ | **不映射**，只记 code，返回 false | 首版不区分限流/权限；由 core 显示失败气泡 |
| 9 | 被踢/多进程如何处理？ | **不自愈**，warn + ready=false；部署前提“一 bot 一进程” | 重连会互踢；不做 kick loop |
| 10 | 引用 voice 是否取 `voice.content`？ | **不取**，语音整体非目标 | 首版纯文本；后续可加 |
| 11 | ack 成功是否等于用户收到？ | **是**，ack 0 = 已发送 | 不做已读回执；发送失败才 false |
| 12 | 群聊主动发送是否有时效？ | 统一用 `sendMessage(chatid, ...)`，失败即 false | 输出点模型决定不能依赖被动回复；真机验证时效 |
| 13 | 私有部署 `wsUrl`/TLS？ | 暴露 `wsUrl`；自签 CA 用 `NODE_EXTRA_CA_CERTS` | 不暴露 `wsOptions`；首版保持简单 |

补充：

- **markdown 发送**：见 2.1；不做转义，接受渲染副作用。
- **18000 bytes**：见 7.2；常量集中放在 `segment.mjs`，真机需要调整时只改一处。
- **群聊只 @**：见 2.2；没有“接收全部群消息”的开关。
- **前导 @ 启发式**：见 6.4；首版不引入 `botName` 配置。
- **不做重连 supervisor**：见 5.3/8.4；SDK 负责网络重连，终态需重启。
- **不做客户端限流**：见 7.4；失败 false，不重试。

## 13. 风险、限制与真机联调

### 13.1 已知风险

1. **`sendMessage` 的 text 分支未证实**：首版 markdown 是唯一有证据的选择；
   若平台升级支持 text，可作为后续优化。
2. **主动 markdown 的精确字节上限未证实**：18000 是参考实现预算；超限时平台可能报错，
   需要真机确认，必要时降低常量。
3. **群聊 @ 依赖平台投递行为**：若平台推出“接收全部群消息”或对 `@all`/回复 bot 不 @
   也投递，backend 无法区分，会把普通群消息当输入；这是平台假设，不是协议保证，
   README 写清且无运行时兜底。
4. **前导 mention 剥离是启发式**：机器人名含空格、mention 后无空白时可能残留或误删；
   若首个 token 是别人的 `@alice`，可能误删 `@alice` 并保留机器人 mention；只剔前导
   一个，不是合同要求的“所有出现”。首版接受并写入 README。
5. **被踢/终态不自愈**：同一 bot 被另一个进程连接后，旧进程不再回复；需要确认没有
   第二个进程并重启。
6. **群聊主动发送时效未验证**：长 turn 结束后、距最后一次 @ 很久时，`aibot_send_msg`
   是否仍能送达群聊，需要真机确认；失败时返回 false。
7. **Markdown 渲染副作用**：`*`、`#`、反引号、链接语法可能被渲染；字符不丢但显示可能
   与纯文本预期不同；超长代码块分段后渲染可能不完整。
8. **限流无客户端预算**：平台返回 45009 时直接 false；多工具回合可能连续失败。
9. **断线期间消息可能丢失**：没有 cursor/补拉；重连后平台是否补推未验证。
10. **代理**：SDK 用 `ws`，不保证读取 `HTTP_PROXY`/`HTTPS_PROXY`；首版不内建代理。
11. **私有部署 TLS**：自签 CA 需要 `NODE_EXTRA_CA_CERTS`；`wsUrl` 只接受 `wss://`。
12. **SDK 未安装**：当前仓库没有 `node_modules`；测试全部 fake；真实运行前 `npm install`。
13. **LRU 有界**：淘汰后同一 msgid 重推会被当新消息；1000 条是经验值。
14. **启动后可能长时间 not ready**：start 不再等待认证；认证失败重试约 31s 才到终态，
    期间插件已加载但 `send` 全 false。日志是唯一诊断入口；终态需重启进程。
15. **认证错误普通 Error 可能无 code**：日志只能记 `auth-failed` 固定摘要或 `ERROR`；
    不打印原始 message，诊断信息有限。

### 13.2 真机联调清单

- 管理后台创建智能机器人，取得 botId/secret；测试账号可用。
- 运行环境 Node >= 22，可访问 `openws.work.weixin.qq.com:443`，已安装 SDK 1.0.7。
- 私聊：text、mixed（文字+图片）、引用文字、引用图片（应只送正文）。
- 群聊：@bot / 非 @ / @all / 回复 bot 但不 @，确认平台投递行为；确认前导 mention 文本。
- 前导 @：`@alice @bot 文本`、`@bot @alice 文本`、`@bot,文本`、机器人名含空格、
  `@bot` 后多空白，记录实际文本与是否误删/残留。
- 启动网络：断网/错误凭据启动，确认插件仍加载、日志有 error、`send` false；
  恢复网络后 SDK 重连成功；终态后重启进程恢复。
- 长文本：>18000 bytes、超长单行、中文、emoji、CRLF、代码块、footer 结尾。
- 并发：连续/并发 send，确认物理顺序、分片连续、无插队、无空气泡。
- 断线：断网/杀连接，观察 `disconnected`/`reconnecting`/`authenticated` 和 ready；
  重连后继续收发。
- 被踢：同一 bot 再起一个客户端，确认旧进程收到断开且不重连。
- 错误：错误 chatId、无权限群、超长消息、限流，记录 ack errcode 和 send=false 行为。
- 停止：stop/进程退出后不再调用 core；未完成 send 返回 false。
- 凭据：日志/错误/配置文件中没有 secret。

## 14. 实现顺序与验收

建议顺序：

1. `config.mjs` + `config.test.mjs`。
2. `segment.mjs` + `segment.test.mjs`。
3. `inbound.mjs` + `inbound.test.mjs`。
4. `client.mjs` + `client.test.mjs`。
5. `runtime.mjs` + 三个 runtime 测试。
6. `index.mjs` + `index.test.mjs`。
7. 全量测试、README/protocol（实现阶段）、lead 集成。

验收标准：

- `node --test backends/wecom/tests/*.test.mjs` 在无网络、无 `node_modules` 时全绿。
- `index.mjs` 恰好导出三个合同函数；无顶层 SDK import。
- **B1**：start 不等待 authenticated；网络/认证失败不让 start 失败；未 ready 时 send false。
- **B2**：pump 有 `pumping` 守卫、finally 补泵、settled 跳过、幂等 settle；
  并发/交错测试通过。
- **B3**：`segmentText` 短文本返回单 chunk，所有 chunk 非空，join 无损。
- **N2**：index 的 pending/stop/closed 状态机有测试；启动中 stop 不悬挂、不残留。
- 全仓库搜索不到 secret 被写入日志/错误/测试断言的路径。
- 合同第 9 节映射表逐项有测试或设计依据。
- 根集成后 `npm test` 通过；`foundation-backends` 的 known 列表/SDK-less 列表已更新。
