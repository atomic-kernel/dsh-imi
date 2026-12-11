# WhatsApp backend 实现方案（design）

> 本文是 `backends/whatsapp` 的实现方案，依据：
> [analysis.md](analysis.md)（第 1 阶段调研）、
> [backend-contract.md](../../../docs/design/backend-contract.md)（core↔backend 合同）、
> [architecture.md](../../../docs/design/architecture.md)、
> [telegram backend](../../telegram/src/)（最完整的 backend 模板）、
> [wechat backend](../../wechat/src/)（QR/凭据文件先例）、
> 以及 [`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im) 的 `src/channels/whatsapp/`（只读参考实现）。
>
> **protocolMode：`whatsapp-web-baileys`** —— Baileys 7.0.0-rc14 的 WhatsApp Web
> 多设备关联（手机扫码登录、长连接收发），不是 Meta Cloud API。
>
> 范围：**纯文本 IM 网关**。只实现连接、登录、过滤、引用、输出点、分段和发送队列；
> 不实现 DSH 会话/命令/审批语义。本文件只做设计，不包含实现代码。

## 0. 结论摘要

| 决策 | 结论 |
|---|---|
| 接入方式 | Baileys + WhatsApp Web 多设备关联（QR 登录），不选 Cloud API |
| 账号形态 | 用户**本人**的 WhatsApp 账号被关联为一台设备；没有独立 bot 账号 |
| 默认访问 | `self-only`：只响应“Message yourself / 给自己的消息” |
| 可选访问 | `allowlist`（`allowedUsers` 必须非空）与 `open`（`allowedUsers` 必须为空，全开放） |
| 群聊触发 | 只看 `contextInfo.mentionedJid` 是否包含本账号；不做 reply-to-bot |
| 登录 | 独立 `login/login.mjs` 打印终端 QR；runtime 不打印、不等待扫码 |
| 入站 | 只处理 `messages.upsert` 的 `type=notify`；文本 + caption；引用拼 `> ` 块 |
| 出站 | `sock.sendMessage(jid, { text })`；4000 UTF-16 无损分段；FIFO 单消费者；超时按连接损坏关闭+退避 |
| 回声 | self-chat 出站先登记 `messageId` 再发送，入站命中集合即丢弃 |
| 生命周期 | `start` 建 socket/挂监听后立即返回，不等 open/网络；401/405/440/QR 后台 fatal；其余后台退避重连 |
| 状态 | 无状态文件；只保留内存 LRU、输出点、队列、socket |
| 依赖 | **方案 C**：`@whiskeysockets/baileys@7.0.0-rc14` 不写入 package.json；README 要求手动安装；懒加载 + 可注入；`qrcode-terminal` 已有 |
| 模块 | `index/config/session/runtime/inbound/segment` + `login/login.mjs`，不做 `state.mjs` |
| 测试 | 全部注入 fake session/socket/authState；不联网、不 import SDK、不绑定全局 core |

一句话：把用户自己的 WhatsApp 当作 IM 窗口，默认只在自己给自己的聊天里工作；
用 Baileys 长连接替代 webhook，首版只搬文本。

## 1. 目标与非目标

### 1.1 目标

1. 一个进程内连接一个 WhatsApp 账号（一个 auth 目录、一个关联设备）。
2. 文本入站：self-chat、白名单/开放私聊、群里真正 `@` 本账号的消息。
3. 文本出站：发到最后一个有效输入点；长文本自动分段、保序、有限时间返回。
4. 引用：入站引用快照拼成每行 `> ` 的引用块；纯媒体引用省略。
5. 生命周期符合合同：三个导出、`start` 只做本地装配并立即返回（不等登录/网络）、
   配置/凭据错误即抛、`stop` 幂等、`send` 返回 `Promise<boolean>` 且不向 core 抛错。
6. 登录与运行分离：QR 只在独立终端脚本出现，不污染 dsh TUI、不写日志。
7. 凭据安全：auth 目录 `0700`、文件 `0600`；日志不出现 QR、原始 auth、消息正文。
8. 测试完全离线：不联网、不安装/import Baileys、不绑定全局 core 端口。

### 1.2 非目标

- **不做媒体**：不下载/上传图片、文件、语音、视频、贴纸；纯附件忽略；
  文字 + 附件只把 caption 当正文。
- **不做 poll**：不创建、不投票、不处理 `pollUpdateMessage`。
- **不做编辑/撤回**：不处理 `protocolMessage` 的 edit/revoke，不发编辑。
- **不做已读**：不调 `readMessages`，不发 read receipt。
- **不做 typing/presence**：不调 `sendPresenceUpdate`，不显示“正在输入/在线”。
- **不做 Markdown 转换**：正文原样发送，不转 WhatsApp 方言。
- **不做 reaction**：不处理、不发送表情回应。
- **不做离线补投/历史回填**：只处理 `notify`，不处理 `append`，不补发断线消息。
- **不做多账号/多实例**：一个进程一个 auth 目录一个账号。
- **不做 reply-to-bot 触发**：群里只认 `mentionedJid`，不持久化 bot 消息 id。
- **不做群历史/群记录**：不缓存群消息给模型做上下文。
- **不做 outbound quote**：首版不引用出站消息（`outboundQuote` 不提供，
  `none` 兼容容忍）。
- **不做 Web 版本自动刷新**：405 直接终止并提示升级/设置 `webVersion`。
- **不做进程内扫码**：`start` 不显示 QR、不等扫码。
- **不做 Meta Cloud API**：账号/凭据/回调/模板模型不同，不混用。
- **不做 DSH 会话/命令/审批语义**：只调用 `imi_core_input(text)`。
- **不做状态持久化**：不写 seen id、输出点、队列到磁盘。
- **不提供 `--reset`**：不自动删除 auth 目录；重新配对由用户显式删除。

## 2. 配置

配置是插件 YAML 的扁平对象；backend 只读下表键，未知键（含 core 键）忽略。
解析结果在内存中冻结（`Object.freeze`）；没有 token/密码，没有环境变量凭据。

| 键 | 类型 | 默认值 | 校验与语义 |
|---|---|---|---|
| `authDir` | string | `~/.dsh-imi/whatsapp-auth` | 非空路径；支持 `~` 展开、相对路径按 cwd 解析；不允许 NUL；不在此处做 IO |
| `accessMode` | `'self-only' \| 'allowlist' \| 'open'` | `'self-only'` | 其他值报配置错误 |
| `allowedUsers` | string[] | `[]` | 手机号或完整 JID；**仅 `allowlist` 可用且必须非空**；其他模式必须为空 |
| `sendTimeoutMs` | positive integer | `30000` | 一条逻辑消息从入队到完成的总预算（含排队、分段、发送）；到点按连接损坏处理 |
| `webVersion` | `[number, number, number]`，可选 | 不设置 | 仅当显式配置时传给 `makeWASocket({ version })`；否则用 Baileys 内置版本 |
| `outboundQuote` | 不提供 | `none` | 首版无出站引用。配置为 `none` 时忽略；其他值报配置错误（防误配） |

> 不再提供 `connectTimeoutMs`：`start` 不等待 `open`/网络（§4.1）。网络连接、401/405/440、
> QR 都在后台处理；插件 apply 不被网络状态阻塞。

### 2.1 `authDir`

- 默认 `~/.dsh-imi/whatsapp-auth`，与分析建议一致。
- `expandPath` 规则复用 Telegram/WeChat：`~` → home；相对路径 → `process.cwd()`；
  trim 后为空或含 `\0` 报错。
- 路径存在性、`creds.json`、权限不在 config 里检查（config 是纯函数），
  由 `session.start()` 做 fail-fast，见 §4.1。
- auth 目录是**凭据材料**，不是普通状态目录；一份目录同时只允许一个进程/登录脚本使用。
- 这是共同说明“凭据只从环境变量读取、不写磁盘”的**已知例外**：WhatsApp 多设备协议
  要求客户端持久化噪声密钥/会话密钥；backend 自己不读取、不复制、不打印凭据，
  只允许 Baileys 在该目录内写，并在写入后收紧权限（§8.3）。README 必须写明。

### 2.2 `accessMode` 与 `allowedUsers`

三种模式的行为：

| `accessMode` | `allowedUsers` | self-chat | 其他私聊 | 群聊（必须真正 @） |
|---|---|---|---|---|
| `self-only`（默认） | 必须为空 | ✅ | ❌ | ❌ |
| `allowlist` | **必须非空** | ✅ | 发送者在白名单 | 发送者在白名单 |
| `open` | 必须为空 | ✅ | ✅ | ✅ |

**配置期消除歧义（B2）**：

- `accessMode === 'allowlist'` 且 `allowedUsers.length === 0` →
  配置错误：
  `dsh-imi whatsapp: invalid config "allowedUsers": required when accessMode is "allowlist"`。
- `accessMode !== 'allowlist'` 且 `allowedUsers.length > 0` →
  配置错误：
  `dsh-imi whatsapp: invalid config "allowedUsers": only valid with accessMode "allowlist"`。
- 因此不存在“配了白名单但被静默忽略”的状态：
  - `self-only` 是显式的“只允许 self-chat”；
  - `open` 是显式的“全开放”，必须空 `allowedUsers`；
  - `allowlist` 必须给至少一个发送者。
- 错误信息只出现键名和期望格式，不回显号码/JID。

模式语义：

- **self-chat 始终放行**，不受 `allowedUsers` 限制（owner 自己）。
- **群聊始终要求 `contextInfo.mentionedJid` 包含本账号**，即使是 `open`；
  只回复 bot 但不 `@` 不算输入。
- `allowlist` **同时覆盖私聊和群聊的发送者**（对齐本阶段任务书对
  `participant/participantAlt` 的要求）；群聊仍必须 @。这是相对 analysis §8.1
  “allowlist 只管私聊”的一处有意扩大，**本设计决定保留，不回退私聊-only**；
  理由与风险见 §11 Q12 和 README 要求。
  - 启动时打一条 warn：白名单覆盖群成员，bot 回复/审批提示对全群可见；
  - 群成员每次回复审批/问卷仍必须真正 `@bot`（不做 reply-to-bot）；
  - README 必须写清“审批提示全群可见、多个白名单成员都可能批准”。
- `open` 不按任何用户过滤（`allowedUsers` 必须为空）；启动 warn 和 README 必须
  明确：任何能给这个账号发私聊的人、或群里任何能 @ 的成员都能驱动 agent，
  并可能自行回复审批提示。
- 合同 §3 的“`allowedUsers` 空 = 不限制”在 WhatsApp 这里由 `accessMode` 显式表达：
  只有 `open` 是“空 = 全开放”；`self-only` 是“空 = 仅自聊”；`allowlist` 不允许空。

`allowedUsers` 的格式与归一：

- 手机号：`8613800138000` 或 `+8613800138000` →
  `8613800138000@s.whatsapp.net`。
  - 只接受字符串；YAML 里必须加引号，避免数字精度/前导零问题。
  - 规则：去掉可选前导 `+` 后匹配 `^[1-9]\d{4,14}$`。
- 完整 JID：`<digits>@s.whatsapp.net`、`<digits>@lid`，`<digits>@c.us` 作为
  `s.whatsapp.net` 的别名接受（统一小写）；不接受 `@g.us`、`@broadcast`、
  `@newsletter`。
- `@hosted` / `@hosted.lid` 首版不支持；README 写清“只支持 PN/LID（及 `c.us` 别名）”。
- `allowedUsers` 只有**缺省/undefined** 才默认为 `[]`；显式 `null`、字符串、对象等
  非数组一律报配置错误，不能被 `?? []` 静默转成空数组（否则 open/allowlist 语义会被绕过）。
- 去重后保持首次出现顺序；非法条目直接报配置错误，不静默丢弃。
- 匹配时同时看发送者的主 JID 与备用 JID：
  - 私聊：`key.remoteJid` / `key.remoteJidAlt`；
  - 群聊：`key.participant` / `key.participantAlt`；
  - 因为 LID 会话里主地址可能是 `@lid`，手机号在备用地址。
- 白名单是“尽力匹配”，不是强身份认证：手机号会回收，LID/PN 可能不一致；
  群聊按成员 JID 过滤，不按群 JID。
- 错误信息不回显配置值（手机号/JID 是 PII）；`authDir` 是路径、不是 token，
  可以出现在可行动错误里（§8.1）。

### 2.3 发送超时

- `sendTimeoutMs`：从 `send(text)` 入队时刻起算，覆盖排队 + 全部分段 + 单段发送。
  默认 30000；必须是正整数。
- 到点后该逻辑消息以 `false` 结束。若它正是**当前在途投递项**，同时视为本次连接
  已损坏：关闭当前 socket、失败当前及排队项、进入退避重连（§7.5）。排队中到期
  的项只 settle(false)，不因此关闭连接。
- 这样不会出现“A 超时后在同一 socket 上继续发 B，A 的底层发送稍后才到”的乱序；
  代价是超时消息可能仍到达（部分送达 UB），README 说明。

### 2.4 `webVersion`

- 可选三整数数组，例如 `[2, 3000, 1023223821]`；每项非负安全整数，第一项 `> 0`。
- 仅在显式配置时传给 `makeWASocket({ version })`；默认不传，使用 Baileys 内置版本。
- 不查询/不刷新远端版本；405 时终止并提示升级 Baileys 或设置本键。
- login 脚本不读取本键（独立 CLI，只使用 Baileys 内置版本）；README 说明这一点。

### 2.5 `outboundQuote`

- 首版**不提供**出站引用；核心也不传 replyTo。
- 为兼容从 Telegram 配置复制过来的 `outboundQuote: none`，解析时容忍 `none`；
  任何其他值（`last-input` 等）报配置错误，避免“看起来配了但不生效”。
- 返回的配置对象不包含 `outboundQuote` 键。

### 2.6 配置示例

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: whatsapp
    authDir: ~/.dsh-imi/whatsapp-auth
    accessMode: self-only          # self-only | allowlist | open
    allowedUsers: []               # self-only/open 必须为空；allowlist 必须非空
    sendTimeoutMs: 30000
    # webVersion: [2, 3000, 1023223821]  # 仅在 405 时尝试
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    outputIntervalSec: 0
```

`allowlist` 示例（必须加引号、必须非空）：

```yaml
accessMode: allowlist
allowedUsers:
  - '8613800138000'
  - '123456789012345@lid'
```

### 2.7 校验与冻结

- `parseBackendConfig` 只做纯校验，不读环境变量、不读磁盘、不打印配置。
- 错误统一为：
  `dsh-imi whatsapp: invalid config "<key>": expected <...>`；
  配置对象不是普通对象时为 `dsh-imi whatsapp: invalid config: expected an object`。
- 返回对象及数组均冻结；未知键忽略。
- `webVersion` 返回冻结副本；未配置时该键不存在。
- `allowedUsers` 归一为 JID 字符串数组；`self-only`/`open` 下必为空，
  `allowlist` 下必为非空。

## 3. 文件与模块

```text
backends/whatsapp/
  login/
    login.mjs        # 独立终端 QR 登录；动态 import qrcode-terminal/Baileys
  src/
    index.mjs        # 三个合同导出；装配 config/session/runtime
    config.mjs       # 纯配置校验：authDir/accessMode/allowedUsers/sendTimeout/webVersion
    session.mjs      # 单次连接适配：懒加载 Baileys、auth state、socket、事件、sendText、close
    runtime.mjs      # 生命周期、退避重连、输出点、LRU、FIFO 发送队列、deadline
    inbound.mjs      # 纯函数：JID、self-chat、mention、过滤、正文、剥 @、引用拼装
    segment.mjs      # 4000 UTF-16 无损分段
  tests/
    helpers.mjs
    config.test.mjs
    inbound.test.mjs
    segment.test.mjs
    session.test.mjs
    runtime-lifecycle.test.mjs
    runtime-inbound.test.mjs
    runtime-send.test.mjs
    index.test.mjs
    login.test.mjs   # 可后置；至少覆盖参数/脱敏
  docs/
    README.md
    protocol.md
```

| 模块 | 职责 | 明确不做 |
|---|---|---|
| `index.mjs` | 唯一公共导出；校验 `context.logger`；`runtime/starting` 守卫；读配置；注入真实 `createWhatsappSession`；`stop` 先置空再停 | 不写协议细节、不碰 socket |
| `config.mjs` | 解析/校验/冻结配置；路径展开；`allowedUsers` 归一 | 不做 IO、不读 env、不打印值 |
| `session.mjs` | 一次 socket 生命周期：auth 检查/收紧、懒加载、`useMultiFileAuthState`、`makeWASocket`、事件归一、`sendText`、`close` | 不重连、不做业务过滤、不维护队列/输出点 |
| `runtime.mjs` | `start/stop/send`；连接编排与退避；输出点；seen/outbound LRU；FIFO + 分段 + deadline | 不直接 import Baileys、不解析消息字段 |
| `inbound.mjs` | 纯函数：形状/JID/self-chat/fromMe/系统事件/access/mention/剥 @/正文/引用 | 不维护 LRU、不调 core、不 IO |
| `segment.mjs` | 纯函数：无损分段 | 不知道 WhatsApp 业务 |
| `login/login.mjs` | 独立 CLI：参数、QR 渲染、open/close 状态机、权限收紧、退出码 | 不 import runtime/core、不写普通状态 |

### 3.1 为什么没有 `quote.mjs` / `state.mjs`

- 引用逻辑只服务入站归一化，放进 `inbound.mjs` 可保持“一条气泡一个纯函数”的测试边界；
  不再为 20 行逻辑增加文件。
- 没有游标、去重、输出点持久化需求；auth 目录由 Baileys 维护，backend 不写自己的
  state 文件。内存 LRU 足够。

### 3.2 设计级接口

```js
// config.mjs
parseBackendConfig(raw, { home = homedir(), cwd = process.cwd() }) -> frozen config
expandPath(value, { home, cwd }) -> absolute path
normalizeAllowedUser(entry) -> canonical JID | null

// session.mjs
createWhatsappSession({
  authDir, webVersion, logger,
  onOpen(user), onClose({ fatal, code, statusCode }), onMessage(rawMessage),
  checkAuth = assertLinkedAuthDir,
  loadBaileys = defaultLoadBaileys,
  loadAuthState, makeSocket,
  hardenAuthDir = hardenAuthDirectory,
}) -> {
  start(): Promise<void>,           // 建 socket/挂监听后立即返回；不等 open/网络
  sendText(jid, text, { messageId }): Promise<object>,
  close(): Promise<void>,           // 幂等；end，不 logout
}

// session.mjs 导出的可复用 helper（login 也用）
assertLinkedAuthDir(authDir)
hardenAuthDirectory(authDir)
wrapAuthStateHarden(state, { authDir, hardenAuthDir, logger })  // 包 state.keys.set
defaultLoadBaileys()
disconnectStatusCode(error)

// runtime.mjs
createRuntime({
  config, logger, sendInput, createSession,
  now = Date.now,
  setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout,
  reconnectBaseMs = 1000, reconnectMaxMs = 30000, stopWaitMs = 2000,
}) -> { start(), stop(), send(text), debugState() }
// debugState(): 仅测试用的只读快照 { generation, ready, queueLength, pumping }；
// 不属于 backend 合同，index 不导出。

// inbound.mjs
buildAccountContext(user) -> { jids: string[], userParts: string[] } | null
normalizeInbound(rawMessage, { account, accessMode, allowedUsers }) -> inbound | null
normalizeJid(value) / stripAccountMentions(text, userParts) / buildQuote(context) / extractText(content)
// inbound: { remoteJid, messageId, kind: 'self'|'direct'|'group', senderJids, text }

// segment.mjs
WHATSAPP_TEXT_MAX = 4000
segmentText(text, max) -> string[]

// login/login.mjs
parseLoginArgs(argv, { home, cwd }) -> { help, authDir, timeoutMs }
runLogin({ authDir, timeoutMs, stdout, stderr, signal, ...injected }) -> { authDir, accountJid }
maskJid(value) -> masked string
```

`session.start()` 只做本地工作（auth 文件检查、收紧权限、懒加载、建 socket、挂监听），
不等待任何网络事件；`open`/`close` 通过回调交给 runtime。没有 `ready` Promise，
因此不存在未处理的 rejection，也不会阻塞插件 apply。

依赖方向（无环）：

```text
index ──► config
  ├────► session ──lazy──► @whiskeysockets/baileys
  └────► runtime ──► inbound
                └──► segment

login ──► config
      └──► session.helper（不启动 runtime session）
```

- `runtime` **不** import `session`；`createSession` 由 `index` 注入，测试注入 fake。
- `index` 只从 `../../../src/port.mjs` import `imi_core_input`；不 import 任何
  DSH/cordis 包，不 import Baileys（session 懒加载）。
- 生产合同只认三个导出；其他模块 export 仅供内部/测试。

### 3.3 注入与懒加载

- `session.mjs` 顶层只 import Node 内置模块；**不得顶层 import Baileys 或
  qrcode-terminal**，也不依赖 `runtime/inbound`（账号归一化在 runtime）。
- 默认 `loadBaileys()` 内部 `await import('@whiskeysockets/baileys')`，缓存 promise；
  失败转成 `SDK_MISSING` 的可行动错误。
- `login.mjs` 顶层只 import Node 内置模块、`config.mjs`、`session.mjs` 的 helper；
  `qrcode-terminal` 只在默认 `renderQr` 内动态 import。
- 测试注入 `loadBaileys/loadAuthState/makeSocket/checkAuth/renderQr`，保证
  当前环境没有 `node_modules` 也能跑。

### 3.4 独立登录脚本（`login/login.mjs`）

为什么独立：dsh 是终端 TUI，插件在 `start` 里向 stdout 打 QR 会与界面抢终端、
输出错乱，QR 也可能进日志；登录是唯一需要“人机交互 + 长等待”的步骤，放在独立脚本
里失败/重试都更干净，`start` 也不必等待扫码。

CLI：

```text
node backends/whatsapp/login/login.mjs [--auth-dir <path>] [--timeout <seconds>] [--help]

--auth-dir <path>    auth 目录（默认 ~/.dsh-imi/whatsapp-auth）
--timeout <seconds>  整体登录超时（默认 120 秒；0 表示不限制）
-h, --help           帮助
```

流程：

1. 解析参数；`--help` 立即打印并返回，**不 mkdir、不 import**；`--auth-dir` 用
   `expandPath`；`--timeout` 必须是非负数字。
2. `mkdir(0700)` + 收紧权限；动态 import Baileys，失败映射
   `SDK_MISSING: missing @whiskeysockets/baileys; run npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`。
3. `useMultiFileAuthState(authDir)`；包装 `state.keys.set` 收紧权限；
   `makeWASocket({ logger: silent, ... })`。
4. 监听：
   - `connection.update.qr`：动态 import `qrcode-terminal`（失败映射
     `QR_RENDERER_MISSING: missing qrcode-terminal; run npm install`），
     `small: true` 渲染到 stdout，并提示“手机 WhatsApp → 设置 → 已关联的设备 →
     关联设备”；QR 更新时重新渲染；不打印原始 QR 字符串、不写 stderr/logger。
   - `open`：等待 `saveCreds` 队列完成、再 `saveCreds()` 一次、收紧权限；打印脱敏
     账号和 auth 目录；`socket.end(undefined)`；返回 0。
   - `close` 401：提示“关联设备已被移除/失效；删除 auth 目录后重新运行”；
     `close` 405：提示升级 Baileys/Web 版本被拒；
     `close` 515：用同一 auth state 重建 socket 一次（配对后常见），再失败则报错；
     其他 close：打印状态并以 1 退出。
   - `creds.update`：串行 `saveCreds()` + 收紧权限。
5. 整体超时/SIGINT/SIGTERM：结束 socket（不 logout），超时退出 1 / SIGINT 130 /
   SIGTERM 143。
6. **不提供 `--reset`**；重新配对时先停 dsh，显式删除 auth 目录再运行。

安全：只用 silent logger；QR 只进 stdout；不打印 `creds.json`；关闭用 `end` 而不是
`logout`。同一 auth 目录不能同时被 dsh 和 login 使用；README 要求先停 dsh。

## 4. 生命周期

### 4.1 `imi_backend_start(config, context)`

按顺序执行：

1. `context?.logger` 缺失：抛
   `Error('imi_backend_start: missing context.logger')`；不降级到 `console`。
2. 已有 runtime 或正在启动：抛 `dsh-imi whatsapp: backend already started`。
3. `parseBackendConfig(config)`：纯校验；非法配置立即抛，不做任何 IO。
4. 创建 runtime，注入 `sendInput = imi_core_input` 与真实
   `createSession = createWhatsappSession`。
5. `runtime.start()`：
   - `started=true`（失败时回滚）；`generation++`；`createWhatsappSession(...)`，
     设为 `currentSession`；onOpen/onMessage/onClose 捕获本次 generation 与 session。
   - `await session.start()`：只做本地工作，**不等待 open/网络**：
     1. 防御性校验 `authDir` 非空；
     2. `assertLinkedAuthDir(authDir)`：目录存在、`creds.json` 存在且可读；
        缺失/不可读 → `AUTH_MISSING` / `AUTH_INVALID`（**在 import Baileys 之前**）；
     3. `hardenAuthDirectory(authDir)`（`0700`，文件 `0600`）；
     4. 懒加载 Baileys；`useMultiFileAuthState(authDir)`；
     5. 包装 `state.keys.set`，每次写 key 后收紧权限；
     6. `makeWASocket(...)`，立即挂 `connection.update` / `creds.update` /
        `messages.upsert` 监听；
     7. 返回（socket 的 open/close 在后台事件里处理）。
   - 记录 `info` 启动 + 当前 `accessMode`；按模式打安全 warn；
   - `start` 立即返回。
   - 创建 session 或 `session.start()` 抛错（auth/SDK/本地 socket 创建）时：`started=false`，
     `await closeSession()` 清理 socket，清空 reconnect timer，再向调用方抛。
6. `start` 返回后只保证“socket 已创建、监听已挂”；`ready` 仍为 false，
   直到后台 `connection.update open`。`send` 在 ready 前 false，入站在 ready 前不投递。

**start 失败清理（NB1）**：核心在 `imi_backend_start` 失败时只做 `cleanupPartial`，
**不会调用 `imi_backend_stop`**。因此：

- `runtime.start()` 自己 catch、关闭 session、清 timer 后再抛；
- `index.mjs` 的 `imi_backend_start` catch 中再 `await next.stop().catch(() => {})`，
  与 Telegram/WeChat 装配一致；
- 测试必须断言 auth/SDK/socket 创建失败后 session 已 close、没有残留 timer。

`makeWASocket` 固定配置：silent logger、`markOnlineOnConnect: false`、
`syncFullHistory: false`、`shouldSyncHistoryMessage: () => false`、
`getMessage: async () => undefined`、`generateHighQualityLinkPreview: false`；
`browser` 用 `Browsers.macOS('dsh-imi')`（SDK 未导出时省略）；`version` 仅在配置
`webVersion` 时传入；`auth` 来自 `useMultiFileAuthState`。

不覆盖 `emitOwnEvents`：它默认把本 socket 自己发送的消息再 upsert 成 `append`；
本 backend **只处理 `notify`、丢弃 `append`**，所以等价于不投递。self-chat 的输入
来自服务器下发的入站 stanza，不依赖这个开关；不能因为这条注释去设置
`emitOwnEvents: true`。

runtime 在开始连接时置 `started=true`，但 `send` 仍要求 `ready && output`；
`start` 失败或 `stop` 后置 `started=false`。因此连接过程中 core 的 `send` 一律
返回 false，不会缓存到连接成功后补发。

**不等待扫码/网络**：auth 缺失直接失败；运行中出现 QR 视为未登录/关联失效，
在后台终止并提示先跑登录脚本。**不 fetch Web 版本**：用配置 `webVersion` 或
Baileys 内置版本。

`start` 日志：

- `info`：启动、`accessMode`、连接成功（脱敏账号，open 时后台）；
- `warn`：`accessMode=open` 的开放风险、`allowlist` 覆盖群成员的可见性风险、
  非致命断开/重连；
- `error`：后台 fatal（QR/401/405/440/账号无效）、启动失败。

### 4.2 open 回调与启动后状态

- `start` 返回时 `ready=false`；socket 在后台连接。
- `connection.update open` → session 同步调用 `onOpen(user)`；runtime：
  - 回调创建时捕获 `sessionGeneration` 与 session 身份；触发时若
    `generation !== sessionGeneration` 或 `currentSession !== session` 或
    stopped/terminal，直接丢弃（R1），不能把旧 session 的 open 当成新连接；
  - `buildAccountContext(user)` 成功：保存账号 JID/别名，`ready=true`，
    `reconnectAttempt=0`，记录脱敏账号；
  - 账号身份无效：按 fatal `ACCOUNT_INVALID` 处理（后台终止、关闭 socket、记 error），
    **不再向 start 抛错**（start 早已返回）；这是防御性路径。
- `onMessage` 同样捕获 generation/session 身份；旧 session 迟到的消息不更新输出点、
  不进 core（R1）。
- `open` 之后到达的入站消息立即可以被处理；`open` 之前的消息不可能由 Baileys
  以 notify 形式投递（若出现，runtime 的 `ready` 守卫会丢弃）。
- 没有 `ready` Promise、没有 `waitForReady`、没有 `connectTimeoutMs`；
  网络慢/断网不会阻塞插件 apply。

### 4.3 `connection.update` 分类

| 事件 | 含义 | 分类 | 运行阶段行为 |
|---|---|---|---|
| `qr` | 未登录/关联失效 | **fatal** `NOT_LINKED` | 后台终止：记 error、关闭 socket、不重连、提示跑登录脚本 |
| `open` | 已连接 | ready | 建立账号上下文、`ready=true`、重置退避、记 info |
| `close` 401 | `loggedOut`，手机移除设备 | **fatal** `LOGGED_OUT` | 后台终止：记 error、关闭 socket、不重连、提示重新登录 |
| `close` 405 | Web 版本被拒 | **fatal** `VERSION_REJECTED` | 后台终止：记 error、关闭 socket、提示升级/`webVersion` |
| `close` 440 | `connectionReplaced`，被另一会话顶掉 | **fatal** `CONNECTION_REPLACED` | 后台终止：记 error、关闭 socket、提示同一 auth 只能一个进程 |
| `close` 515/408/428/500/503/其他 | 配对重启/网络/服务异常 | 非 fatal | 标记 unready、失败当前/排队 send、关闭旧 session、退避重连 |
| `close` 无状态码/未知 | 网络或协议异常 | 非 fatal | 同上 |
| 发送超时（§7.5） | 连接可能已坏 | 非 fatal 的“连接损坏” | 标记 unready、失败当前/排队 send、关闭旧 session、退避重连 |

- 状态码提取顺序：
  `lastDisconnect.error.output.statusCode` → `.data.statusCode` → `.statusCode`。
- session 对一次 close/qr 只调用一次 `onClose(info)`；没有 `ready` 需要 reject。
  runtime 的 close 回调同样用 generation/session 身份守卫；旧 session 的 close 不能
  影响新 session（R1）。
- **fatal 立即失败队列（R5）**：QR/401/405/440/账号无效先同步
  `failPendingSends()`（当前+队列 false/cancel），再关闭 socket/记日志；不等待
  异步 close。
- 401/405/440 不重连：重试无意义或会互相踢；QR 不重连：必须先扫码。
- 405 **不**自动刷新 Web 版本；只记录一次错误并建议升级 Baileys 或配置 `webVersion`。
- 515 在登录脚本里用同一 auth state 立即重建一次；runtime 把它当普通非致命断开，
  走退避。
- `creds.update` 由 session 串行 `saveCreds()` + 收紧权限；失败只 warn，不影响连接。
- 不监听 `messages.update`/`presence.update`/`message-receipt.update`/`call` 等。

### 4.4 最小退避重连

- 只对**非 fatal** 断开重连；由 runtime 负责，不引入重连库/状态机。
- 延迟：`min(30000, 1000 * 2^(attempt-1))` → 1s、2s、4s、8s、16s、30s…；
  `attempt` 在每次 `open` 时归零。
- 触发来源：
  1. 运行中收到非 fatal close：标记 unready、失败当前/排队 send、关闭旧 session、
     调度重连；
  2. 当前在途发送 deadline 到点：按连接损坏处理，走同一条“失败队列 + 关闭 +
     退避”路径（§7.5）；
  3. 重连时 `session.start()` 抛非 fatal 错误：记录并继续退避；
  4. 重连时 `session.start()` 抛 fatal 错误：终止，不再重连。
- 初始 `start` 阶段 `session.start()` 抛错（auth/SDK/本地 socket 创建）一律向调用方
  抛，插件加载失败；网络失败不会让初始 `start` 抛错（start 根本不等网络）。
- 约束：
  - 同一时刻最多一个重连 timer、一个 socket；新 session 创建前先 `await` 旧
    `session.close()`；
  - `session.close()` 抛错/超时不阻止退避：close 的 `finally` 仍调度 reconnect
    （R6），避免一次关闭失败让 backend 永久停在 unready；
  - `stop` 清除 timer，不再重连；
  - 不重放、不补发、不重建队列；断线时未完成/排队的 send 全部 false；
  - 重连成功后输出点仍保留（单窗口语义），但 `send` 在 `ready` 前返回 false。
- 这是“最小可运行”的重连，不是可靠性子系统：没有消息重放、没有发送重试、
  没有多连接池。

### 4.5 `imi_backend_stop()`

- 幂等：重复调用/未启动调用直接返回；第一个调用设置同步 `stopped` 标记。
- 停止顺序：
  1. `stopped=true`、`started=false`、`ready=false`、`terminal=true`（不再接受事件）；
  2. 清除重连 timer、待调度标记；
  3. 显式 reject 当前 item 与队列中所有 item 的 `cancel`，再全部 `settle(false)`
     （R4）；pump 的 `Promise.race` 立即退出，不再发新段；
  4. `session.close()`：移除监听、等待 `saveCreds` 队列（有界）、
     `socket.end(undefined)`（有界 ~2s）；**不 `logout`**；
  5. 递增 `generation`，旧 session 回调与旧 pump 在下一个检查点退出；返回。
- 不删除 auth 目录、不碰 DSH 会话/窗口。
- 返回后不会再有新的 `imi_core_input` 调用；迟到事件由 `stopped`/session 身份守卫丢弃。
- 当前正在 await 的 Baileys `sendMessage` 无法真正取消；由 item deadline 和
  `stop` 的 settle 保证 `send` 不会永久 pending；`stop` 不等待它完成。

### 4.6 运行态（全部内存）

| 状态 | 说明 |
|---|---|
| `currentSession` | 当前 socket 适配器；null 表示正在关闭/未连接 |
| `account` | `{ jids, userParts }`，首次 open 后建立 |
| `ready` / `terminal` / `started` / `stopped` | 生命周期布尔 |
| `output` | `{ remoteJid }` 或 null；最后有效输入点 |
| `seenIds` | 有界 LRU，入站去重，容量 1000 |
| `outboundIds` | 出站 messageId 回声抑制：容量 256 + 5 分钟 TTL |
| `generation` | 单调代际；创建 session/damage/stop 时递增；onOpen/onMessage/onClose/pump 都靠它丢弃旧事件 |
| `queue` / `currentItem` / `pumping` | FIFO 发送队列；pump 捕获 `pumpGeneration`，旧 pump 不覆盖新 pump |
| `reconnectTimer` / `reconnectAttempt` / `pendingReconnect` | 退避重连 |

不持久化任何一项；进程退出即丢。

### 4.7 日志

- 统一前缀 `[dsh-imi:backend:whatsapp]`；只用 `context.logger`。
- 记录：启动/accessMode、脱敏账号、连接关闭状态码、重连延迟、发送失败类别、
  致命错误类别。
- 不记录：QR、auth 内容、消息正文、完整 JID/手机号、可能带凭据的原始错误对象。
- logger 调用异常必须吞掉，不能影响连接/发送。

## 5. 入站

### 5.1 事件源

```js
sock.ev.on('messages.upsert', ({ messages, type }) => { ... })
```

- **只处理 `type === 'notify'`**；`append`（历史/离线同步）直接丢弃。
- 这是 session 的职责：session 只在 notify 时逐条调用 `onMessage(rawMessage)`。
- 不订阅 `messages.update`、`presence.update` 等；不处理编辑/回执/反应事件。

### 5.2 关键字段

| 概念 | 字段 | 用法 |
|---|---|---|
| 会话 JID | `key.remoteJid` | 私聊 `...@s.whatsapp.net` / `...@lid`；群 `...@g.us` |
| 备用会话 JID | `key.remoteJidAlt` | LID/PN 备用地址；self-chat 与白名单匹配 |
| 消息 id | `key.id` | 去重、回声抑制 |
| 自己发的 | `key.fromMe` | true 表示关联账号发出（含手机端、bot 自己） |
| 群发送者 | `key.participant` | 群聊成员 JID；私聊无 |
| 群发送者备用 | `key.participantAlt` | LID/PN 备用地址 |
| 正文 | `message.message.conversation` | 纯文本 |
| 富文本 | `message.message.extendedTextMessage.text` | 带 mention/引用的文本 |
| 媒体 caption | `imageMessage/videoMessage/documentMessage.caption` | 只取文字 |
| mention | `contextInfo.mentionedJid[]` | 群“真正 @”的唯一依据 |
| 引用快照 | `contextInfo.quotedMessage` | 只读快照，不回查历史 |
| 引用被引消息 id/作者 | `contextInfo.stanzaId/participant` | 首版不进入正文、不用于路由 |
| 系统 stub | `messageStubType` | 非用户消息，丢弃 |

`pushName`、`messageTimestamp` 不用于身份/路由；首版不按时间过滤（只收 notify）。

### 5.3 归一化流水线

```text
session: messages.upsert(type=notify) → runtime.handleInbound(raw)
runtime:
  stopped / terminal / ready 检查
  generation / session 身份检查（旧 session 的迟到消息直接丢弃，R1）
  key.fromMe === true 且 key.id 命中 outboundIds → 丢弃（bot 回声）
  normalizeInbound(raw, { account, accessMode, allowedUsers }):
    1. 形状：raw/key 是对象；remoteJid、id 非空
    2. JID：status@broadcast / @newsletter / @broadcast / 非法 JID → null
    3. messageStubType 是系统 stub（Number.isInteger 且 !== 0）→ null；
       0=UNKNOWN 不单独判死，仍由“无正文”过滤
    4. 群/私聊判定；selfChat = fromMe && !group &&
         (remoteJid 或 remoteJidAlt ∈ account.jids)
    5. fromMe && !selfChat → null（自己消息，含群）
    6. unwrap 包装：ephemeral / viewOnce* / documentWithCaption
    7. 取 contextInfo 与正文（conversation / extendedText / caption）
    8. 取第一个 trim 后非空的正文候选；全部为空 → null
       （协议/reaction/poll/空消息在此自然过滤）
    9. senderJids：
         群：participant / participantAlt
         非 fromMe 私聊：remoteJid / remoteJidAlt
         self-chat：account.jids（仅用于记录，不参与白名单）
   10. 访问策略：self-chat 放行；否则按 accessMode/allowedUsers 判断
   11. 群聊：contextInfo.mentionedJid 必须包含本账号（PN/LID 归一后比较）
   12. 群聊：剥正文中的 @<本账号 user part>（所有出现），再 trim；空 → null
   13. 引用块 + 正文（引用里不剥 mention）
  runtime:
    seenIds（remoteJid:messageId）去重
    output = { remoteJid }
    log accepted kind（不记正文/JID）
    void imi_core_input(text)（一条气泡一次）
```

要点：**先过滤、后更新输出点、最后进 core**；输出点必须在调用 core 之前可见
（合同 §5）。

### 5.4 self-chat、fromMe 与回声

WhatsApp 关联设备没有独立 bot 身份，“私聊 bot”= 用户自己给自己发消息：

- 条件：`key.fromMe === true`、`!group`、`remoteJid` 或 `remoteJidAlt` 归一后属于
  本账号 JID 集合。
- 本账号 JID 来源：`socket.user`/`state.creds.me` 的 `id`、`lid`、`phoneNumber`；
  `id` 可能带 `:device` 后缀，归一为 `<digits>@s.whatsapp.net` / `<digits>@lid`。
- **不能简单忽略所有 `fromMe`**：self-chat 里用户从手机发的消息也是 `fromMe=true`；
  必须用出站 messageId 集合区分“用户输入”和“bot 回声”。
- self-chat 内：
  - `key.id` 命中 `outboundIds` → 丢弃（bot 自己发出的回声）；
  - 未命中 → 视为用户输入，进入后续 access/正文流程。
- **非 self-chat 的 `fromMe=true` 一律丢弃**：包括普通私聊里自己发的消息、
  群里的自己消息、bot 出站回显。这样既避免自问自答，也避免把 bot 的群回复当输入。
  - **已知限制（NB3）**：手机端在群里 @bot 的自己消息也不会被处理；需要自聊时用
    self-chat，或让群里其他人 @。README/protocol 写清；owner-only 群会话不在首版。
- 出站回声可能早于 `sendMessage` 的 ACK 到达，因此必须**先登记 messageId 再发送**
  （§7.4）；只有发送成功才登记会漏掉最早的回声。
- `outboundIds` 使用大小写归一的 key；容量 256 + 5 分钟 TTL，超容量或过期的 id
  被淘汰（NB4）。单窗口文本量足够；极端落后回声仍可能漏抑制，属可接受边界。
- 风险：如果服务器不原样回显我们设置的 `messageId`，回声会漏抑制，可能形成
  自问自答。首版保留“先登记后发送 + LRU”，并在真机验收中重点检查；不做
  “按文本+时间窗”兜底（会误伤用户输入）。

### 5.5 群聊 `@` 与 mention 剥离

- **触发**：`contextInfo.mentionedJid` 是数组，且存在元素归一后属于本账号 JID 集合。
  - 只看平台 mention 元数据，**不**用正文出现 `@数字` 冒充。
  - 支持 PN/LID 两种 JID；比较前统一小写、去 device 后缀。
  - `contextInfo` 可能在 `extendedTextMessage`/`imageMessage`/`videoMessage`/
    `documentMessage` 上（caption 消息的 mention）。
- **不做 reply-to-bot**：引用 bot 但不 @ 不触发；引用内容仍会拼进正文。
  原因：reply-to-bot 需要持久化“bot 在哪个群发过哪些 id”，首版不引入状态。
- **群里的自己消息**（`fromMe=true`）直接丢弃，不做“owner-only 群会话”；
  手机端在群里 @bot 的输入因此不会触发（NB3，README 写清）。
- **剥 `@<数字>`**：
  - 仅群聊执行；DM 文本不按 mention 处理。
  - 取本账号所有 JID 的 user part（PN 数字、LID 数字），只删除“前后不是字母/
    数字/下划线/@”的 `@<本账号 user part>`：
    `/(^|[^A-Za-z0-9_@])@(\d+)(?![A-Za-z0-9_])/g`，仅当捕获数字属于本账号
    user parts 时替换为 `$1`；这样不会误剥 `foo@1234567890.com` 之类文本，
    同时保留其他用户的 `@数字`。
  - 剥完 `trim()`；为空（只 @bot / 只有空白）→ 不调用 core。
  - 引用内容里的 mention **不剥**（合同 §4）。
  - 限制：如果 WhatsApp 客户端把 mention 渲染成显示名而不是 `@<数字>`，可能漏剥；
    需要真机确认 PN/LID 两种寻址下的实际文本。参考实现没有剥 mention，这是
    dsh-imi 相对参考实现的新增行为。

### 5.6 访问策略

- 顺序：先判断 self-chat（放行），否则按 §2.2 矩阵。
- `self-only`：只有 self-chat；配置期已强制 `allowedUsers` 为空。
- `allowlist`：self-chat + 发送者在非空 `allowedUsers` 的私聊/群聊；群聊仍必须 @。
  - 匹配 `senderJids` 与归一后的 allowed JID 集合；
  - 配置期已保证白名单非空，**不存在“空白名单 = 只 self-chat”的歧义状态**；
  - 群成员仍必须真正 @；回复/审批提示对全群可见。
- `open`：self-chat + 所有私聊 + 所有 @ 本账号的群聊；配置期已强制
  `allowedUsers` 为空，不存在“配了白名单却被忽略”的状态。
- 过滤发生在 backend；core 看不到被拒绝的消息。
- 访问策略在正文提取之后、引用拼装之前应用；被拒绝的消息不更新输出点。
- 日志只记“拒绝了一个发送者”，不记 JID/手机号。
- 启动日志按模式打警告（open 全开放、allowlist 群可见性），见 §4.1。

### 5.7 正文提取与包装

支持的消息包装（最多 5 层）：

```text
ephemeralMessage
viewOnceMessage
viewOnceMessageV2
viewOnceMessageV2Extension
documentWithCaptionMessage
```

- 每次取 `wrapper.message` 继续；遇到未知/无 `message` 的包装停止。
- **不 unwrap `editedMessage`**：编辑事件不是新输入，首版忽略。
- 正文优先级：按顺序取**第一个 trim 后非空的字符串**；只有全部候选为空才忽略：
  1. `content.conversation`
  2. `content.extendedTextMessage.text`
  3. `content.imageMessage.caption`
  4. `content.videoMessage.caption`
  5. `content.documentMessage.caption`
- `documentWithCaptionMessage` unwrap 后读 `documentMessage.caption`。
- 语音/贴纸/纯图片/纯文件没有上述文本 → 忽略。
- `protocolMessage` / `reactionMessage` / `pollUpdateMessage` /
  `pollCreationMessage*` / 空 `message` / 只有 `messageContextInfo` 的包：
  提取不到正文，统一丢弃；`messageStubType` 用“是系统 stub（非 0 整数）”额外判据，
  `0=UNKNOWN` 不单独判死，仍由无正文过滤。
- 不下载媒体、不转写语音、不转换 Markdown。

### 5.8 去重、输出点与 core

- `seenIds` 键：`${remoteJid}:${messageId}`；容量 1000，LRU 淘汰。
  - 已知边界：同一消息若以 PN/LID 两种地址、不同 `remoteJid` 重复投递，去重会漏；
    首版接受，真机发现重复时再改成 `${key.id}` 或增加 alternate 键。
- 只在消息通过全部过滤后 remember；被拒绝的消息不占容量。
- 输出点更新为 `{ remoteJid }`（不保存 message id，首版无出站引用）。
- 输出点在 `imi_core_input` 之前设置；core 在同步栈内调用 `send` 时能立即看到。
- 调 core：
  ```js
  void imi_core_input(text).catch((error) => log('warn', `core input failed (${codeOf(error)})`))
  ```
  同步抛错也 catch；一条气泡只调用一次。
- 不把多条气泡合并，不把一条气泡拆成多次调用。

### 5.9 账号身份

`buildAccountContext(user)`：

- 接受 `socket.user ?? state.creds.me`。
- 收集：
  - `user.id` → 归一 JID；
  - `user.lid` → 归一 JID；
  - `user.phoneNumber`（数字字符串或安全整数）→ `<digits>@s.whatsapp.net`。
- 返回 `{ jids: 去重数组, userParts: 对应数字数组 }`。
- 一个有效 JID 都没有 → 返回 null；runtime 视为 fatal `ACCOUNT_INVALID`
  （不应该发生；防御性处理）。`handleOpen` 收到 null 时标记 terminal、关闭 session、
  记 error；因为 `start` 早已返回，这是**后台终止**，不会回抛给插件 apply。
- LID 和 PN 是两套身份：账号可能只提供其中一个；配置/匹配需要同时看主/备 JID，
  这是白名单和群 @ 的已知限制。

## 6. 引用

### 6.1 字段与快照

- `contextInfo` 位置：
  `extendedTextMessage.contextInfo`、`imageMessage.contextInfo`、
  `videoMessage.contextInfo`、`documentMessage.contextInfo`。
- 引用内容来自 `contextInfo.quotedMessage`（被引消息的内容快照，不是完整 envelope）。
- `quotedMessage` 可能被 `ephemeralMessage`/`viewOnce*`/`documentWithCaptionMessage`
  包装；用与正文相同的 unwrap 逻辑。
- `quotedMessage` 的文本优先级与正文相同：按顺序取第一个 trim 后非空的
  `conversation` → `extendedTextMessage.text` → 媒体 `caption`；全空则省略引用块。
- 不递归进入 quoted 的 quoted；不下载引用里的媒体；`stanzaId`/`participant`
  首版不进入正文、不用于路由。

### 6.2 拼装规则

```text
> 引用行 1
> 引用行 2
正文
```

- `DEFAULT_MAX_QUOTE_CHARS = 500`；超长截断为 `max-1` 字符 + `…`，不切断代理对。
- 归一化 `\r\n?` → `\n`；去掉尾部空行（每行 trim 后为空的都去掉）。
- 每行前缀 `> `；引用块内空行也输出 `> `（保证每行以 `> ` 开头）。
- 引用块以 `\n` 结束，正文直接跟在后面，不额外加空行。
- 引用无可用文本（纯图片/文件/语音引用）→ **省略引用块**，只送正文。
- 先剥正文 `@bot`，再拼引用；引用内容不剥 mention。
- 正文为空（只 @/空白）→ 整条消息不调用 core，即使有引用。

示例：

```text
> 昨天的结论是 A
> 今天需要确认 B
帮我看看 B
```

### 6.3 与核心消费的配合

- 审批/问卷回答时，core 会去掉开头连续的 `> ` 行再解析答案；因此引用块必须严格
  每行以 `> ` 开头，不能出现无前缀空行或其它引用标记。
- 引用 + `/status` 对 core 是普通正文，不执行命令；这是合同规定的行为。

## 7. 出站

### 7.1 `send(text)` 入口

```js
if (!started || stopped || terminal || !ready || !output) return false
if (typeof text !== 'string' || text.trim() === '') return false
```

- 返回 `Promise<boolean>`；未启动/已停止/未连接/无输出点/空文本 → 立即 false。
- 每次调用 = 一条逻辑消息；入队时快照 `target = { remoteJid: output.remoteJid }`。
- 队列项带 `deadline = now() + sendTimeoutMs` 和独立 timer；到点严格按下面顺序：
  1. **先捕获** `const wasCurrent = item === currentItem && !item.settled`；
  2. **在 settle 之前**，若 `wasCurrent`，同步调用
     `damageConnection('send deadline exceeded')`：
     - 标记 `ready=false`；
     - `failPendingSends()`：当前项 + 队列全部 settle(false) 并 reject
       `item.cancel`（当前项的 settle 就在这里发生；步骤 3 只是幂等收尾）；
     - `generation++`；
     - 保存并清空 `currentSession`；
     - 异步关闭旧 session（有界）；close 成功/失败都在 `finally` 里
       `scheduleReconnect()`（R6）；
     - 幂等：`currentSession` 已空/`ready=false`/generation 不匹配时直接返回
       （R2），重复 damage 不会重复 close/重连。
  3. **之后**再对当前 item 执行 `item.timedOut=true`、`settle(false)`、
     reject `item.cancel`。若它是当前项，这些动作是幂等的（第 2 步
     `failPendingSends` 已做过）；若它仍在排队，则只 settle/cancel，
     **不关闭连接**，pump 稍后跳过它。
- 关键顺序：先判断并 damage，再 settle；不能先 settle 再判断，否则
  `item.settled` 已为 true，damage 永远不会触发（B3 复审指出的矛盾）。
- 并发调用安全：`queue.push` 的顺序就是调用顺序；单消费者 pump。
- 队列项有 `cancel` promise（`stop`/断线/超时触发）；`sendChunk` 用
  `Promise.race([sendText, item.cancel])` 让 pump 及时退出。当前在途项超时后
  **不会**在同一 socket 上继续发送下一项。`item.cancel` 内部挂 no-op catch，
  排队期间到期不会产生 unhandled rejection。

### 7.2 FIFO 单消费者与顺序

- 只有一个 `pumping` 循环；每次取队首，按顺序发完该逻辑消息的所有分段。
- 同一逻辑消息的分段在同一个循环内连续发送，不会被其他 `send` 插队。
- 并发 `send` 的物理气泡顺序 == 调用顺序；不依赖 Promise 完成顺序。
- 每个逻辑消息在开始投递时绑定**当前 session**；分段中途断线/超时不切换到新
  session 续发；该消息以 false 结束。
- **顺序保护（B3）**：
  - **当前在途项** deadline 到点后**绝不**直接 pump 下一项；先走
    `damageConnection`（标记 unready、fail 当前+队列、generation++、清
    currentSession），再 settle；关闭旧 socket；
  - 同一 socket 上，任何后续消息都不会被发送；新消息要等重连后在新 socket 上发送；
  - 旧 socket 的底层 `sendMessage` 可能稍后才完成（无法 cancel），这是“失败消息的
    部分送达 UB”；不会让一条**成功**消息在同一 socket 上被后发消息插到前面。
- 队列 generation：
  - runtime 维护单调 `generation`；每次创建 session、`damageConnection`、`stop`
    时递增；
  - `onOpen`/`onMessage`/`onClose` 回调创建时捕获当时的 generation；回调触发时
    若 generation 已变或 `currentSession` 不是该 session，直接丢弃（R1）。
    - 旧 session 迟到的 open/message/close 不能改 ready、不能进 core、不能调度重连；
  - pump 捕获 `pumpGeneration`；`stop`/断线/`damageConnection` 时递增 generation、
    清空队列、重置 `pumping`；
  - 旧 pump 在下一个检查点发现 generation 变化后退出，迟到完成不再发新段；
  - 重连后的新 `send` 启动新 generation 的 pump；旧 pump 的 `finally` 只在
    `pumpGeneration === generation` 时清 `pumping`/启动下一轮，避免覆盖新 pump
    （R7）。
- **成功完成的顺序（R3）**：一条逻辑消息的所有分段都成功后，先
  `clearTimeout(item.timer)`，再 `settleItem(item, true)`；防止成功后的 timer
  再触发 deadline/damage。
- `stop`/断线时：当前 item + 队列全部 reject `cancel` 并 settle(false)，pump 在
  下一个检查点退出（R4）。
- 不做限流/间隔；WhatsApp 对高频群发敏感，README 建议聚合输出，真机观察后再定。

### 7.3 分段

```js
WHATSAPP_TEXT_MAX = 4000
segmentText(text, 4000)
```

- 按 UTF-16 code unit 计数；4000 是产品保守值（参考实现 `WHATSAPP_TEXT_LIMIT`），
  不是协议硬上限。
- 规则（复用 Telegram/WeChat 的无损算法）：
  - `join('') === 原文`；不 trim、不丢字符；
  - 每段 `<= max`；始终前进；
  - 尽量按换行切；单行超长硬切；
  - 不拆代理对、不拆 CRLF；
  - 最后一行（footer 所在）放得下时整体保留，footer 只在最后一段。
- 空文本不会进入分段（入口已拒绝）。
- 一条逻辑消息的所有分段共享一个 deadline；任一段失败 → 整条 false，剩余段不发。

### 7.4 发送与 messageId

```js
const messageId = randomBytes(10).toString('hex').toUpperCase()
outboundIds.remember(messageId)          // 先登记
const result = await sock.sendMessage(jid, { text }, { messageId })
outboundIds.remember(result?.key?.id)    // 再登记服务器返回的 id（若不同）
```

- `jid` 原样使用入站的 `remoteJid`（群 JID / 对方 JID / self-chat 自己的 JID）；
  不自己拼 PN，LID 会话就发 LID。
- 不传 `quoted`、不传 `edit`、不传媒体。
- **先登记再发送**，避免回声早于 ACK 漏抑制。
- `outboundIds` 容量 256 + 5 分钟 TTL；发送超时/连接关闭后仍保留已登记 id，
  用于抑制迟到的回声（NB4）。若超时后底层 Promise 才 resolve 且返回了不同的
  `result.key.id`，也补登记，减少“晚到回声被当输入”的概率。
- 服务器返回的 id 与请求 id 不同也加入集合；大小写归一后比较。
- 生成 id 用 10 字节随机 hex 大写，和参考实现一致。
- 单段失败/超时/断线：不重试，整条 false；可能部分已送达。
- 已读/typing/presence：不调用 `readMessages`、`sendPresenceUpdate`；
  socket 设 `markOnlineOnConnect: false`。

### 7.5 失败、超时与部分送达

- 任一段 `sendMessage` reject → 记录 code（不记正文）→ 整条 false；不重试。
- **当前在途项的 deadline 到点 = 连接损坏**（B3）：
  - 先捕获 `wasCurrent = item === currentItem && !item.settled`；
  - `wasCurrent` 时**先**同步 `damageConnection`（ready=false →
    failPendingSends/当前+队列 false+cancel → generation++ → 清 currentSession），
    再 settle/cancel；顺序不能反过来；
  - 该项 false，当前项 + 队列全部 settle(false)；
  - 排队中到期只 settle(false)/cancel，不关闭连接；当前项完成后 pump 跳过它，
    继续后续项；
  - 标记 unready，关闭当前 socket（`end`，有界）；close 成功或失败都在
    `finally` 调度退避（R6）；
  - 在新 socket 上重连前，`send` 一律 false；不在旧 socket 上发下一项。
- 为什么关闭而不是继续 pump：Baileys `sendMessage` 没有 abort/cancel；如果 A 超时后
  在同一 socket 上发 B，A 的底层 Promise 稍后完成可能导致 B 先到、A 后到，违反
  “物理顺序 == 调用顺序”。关闭连接是唯一简单、可靠的保序方式。
- `damageConnection` 幂等（R2）：只有 `currentSession` 存在且未 stopped/terminal
  时执行第一次；执行中先清 `currentSession`，重复调用直接返回；只 close 一次、
  只 generation++ 一次、只调度一个 reconnect timer。
- `damageConnection` 的顺序：先标记 unready、失败当前/队列、递增 generation、清空
  `currentSession`，再关闭 socket 并调度退避；迟到的 `connection.update close` 因
  身份/generation 不匹配被忽略，不会重复调度重连。
- 失败消息的边界：
  - A 可能部分送达或稍后才到达；这是失败路径的 UB，README 说明；
  - 但 B/C 不会在同一旧 socket 上插到 A 前面；
  - 重连后新消息可以在新 socket 上正常发送，A 的迟到到达不再有顺序保证。
- 断线时未完成/排队的 send 全部 false；重连后不补发、不重放。
- 可能“用户已收到但 core 认为失败”（服务器已收、ACK 丢失）：合同允许 false，
  README 说明边界。
- `send` 内部不向 core 抛错；所有异常转 false + 日志。
- 所有 `send` 由 deadline timer 保证有限时间 settle；pump 通过 `item.cancel`
  及时退出，不依赖底层 Promise 一定 settle。
- `stop` 返回前所有未完成 send 已 settle(false)，并关闭 socket。

## 8. 错误与安全

### 8.1 错误分类与行为

| 场景 | 行为 | 日志 |
|---|---|---|
| 缺 `context.logger` | `start` 抛固定错误 | 无（logger 不存在） |
| 配置非法（含 allowedUsers 模式不匹配） | `start` 抛配置错误，插件加载失败 | 键名/期望格式，不回显值 |
| auth 目录/`creds.json` 缺失 | `start` 抛 actionable 错误（import Baileys 之前） | 路径 + 登录命令 |
| auth state 不可读/损坏 | `start` 抛错，提示重新登录 | 错误类别 |
| Baileys 缺失/加载失败 | `start` 抛 `missing @whiskeysockets/baileys; run npm install --no-save @whiskeysockets/baileys@7.0.0-rc14` | 错误类别 |
| 运行中 QR | 后台 fatal：终止，不重连；提示跑登录脚本 | 通用文案，不含 QR |
| close 401 | 后台 fatal：终止，不重连；提示重新登录 | 状态码 |
| close 405 | 后台 fatal：终止；提示升级 Baileys/设置 `webVersion` | 状态码 |
| close 440 | 后台 fatal：终止；提示同一 auth 不能多进程 | 状态码 |
| 其他 close/网络错误 | 非 fatal：失败队列 + 关闭 + 退避重连 | 状态码 + delay |
| 账号身份无效 | 后台 fatal：终止；提示重新登录 | 通用文案 |
| `send` 无输出点/未 ready/停止 | 立即 false | 无/低级别 |
| `send` reject | false，不重试、不抛 | code |
| `send` 在途 deadline | false；按连接损坏关闭 socket + 失败队列 + 退避 | timeout + delay |
| `send` 排队 deadline | false；不关闭连接 | timeout |
| logger 调用抛错 | 吞掉，不影响流程 | — |

**start 不等待网络**：没有“start 等待 open 超时”这一行；401/405/440/QR 都在
start 返回后的后台事件里终止并记日志。只有 auth/SDK/本地 socket 创建失败会让
start 抛错。

### 8.2 QR、auth 与日志

- **QR 不写日志、不落盘、不复制**：
  - runtime 的 session 收到 `qr` 事件后只归一为 `NOT_LINKED` fatal，不保存/不传递
    QR 字符串；
  - 只有独立登录脚本把 QR 交给 `qrcode-terminal` 渲染到终端 stdout；
  - 任何错误信息/日志都不包含 QR 原文。
- **原始 auth 不写日志**：
  - session 不读取 `creds.json` 内容，只做存在性/可读性检查；
  - Baileys 使用 silent logger，避免它把 QR/creds 打到控制台；
  - 错误只记录 code/status，不打印 auth state、消息正文。
  - `authDir` 是本地路径、不是凭据值，可以出现在可行动错误里（如“未登录，请运行
    登录脚本 --auth-dir <path>”）；白名单手机号/JID 绝不出现在错误里（NB8）。
- 账号日志脱敏：只打印前 4 + 后 4 位（或等价的掩码），不打印完整 JID/手机号。
- 启动日志：`accessMode=open` 打全开放 warn；`accessMode=allowlist` 打
  “白名单覆盖群成员、回复/审批全群可见”warn；配置期已保证 allowlist 的 
  `allowedUsers` 非空，因此不需要“空白名单”警告。

### 8.3 auth 目录权限

- 目录 `0700`，目录内文件 `0600`。
- 收紧时机：
  1. `session.start()` / `login` 开始时：`mkdir(0700)` + `chmod(0700)` + 逐文件
     `chmod(0600)`；
  2. `creds.update` → `saveCreds()` 之后；
  3. 每次 `state.keys.set()` 之后（session 包装该方法）。
- 使用 best-effort：单个文件 `chmod` 失败忽略；目录创建/目录 chmod 失败视为
  auth 不可用（start 失败）。
- auth 目录是凭据材料：不复制、不打包、不提交、不共享；同一目录同时只允许一个
  进程/登录脚本使用。

### 8.4 访问控制风险（必须写入 README）

- 默认 `self-only`：最小暴露面，但能解锁手机/WhatsApp 的人仍可控制 agent。
- `allowlist`：必须给非空 `allowedUsers`；白名单联系人/群成员能驱动 agent，并能自行回复
  审批提示。群聊里非白名单成员虽然不能驱动 bot，仍能看到 bot 的回复和审批提示；
  不要把敏感审批发到大群。
- `open`：`allowedUsers` 必须为空、显式全开放。
  - **任何能给这个 WhatsApp 账号发消息的人**都能驱动 agent；
  - 群里**任何能 @ 本账号的成员**都能驱动 agent；
  - 审批提示发到同一个聊天，对方可以自己回复“批准”，等于把执行能力开放给陌生人；
  - 只能在完全可信的环境使用；README 必须醒目警告，建议保持默认 `self-only`。
- **群里的自己消息（fromMe）不处理（NB3）**：手机端在群里 @bot 不会触发；
  请用 self-chat，或让群里其他人 @。README/protocol 写清。
- 不做“静默开放”；`open` 必须显式配置并在启动日志中可见；非空 `allowedUsers`
  与 `self-only`/`open` 组合在配置期直接报错，不会被静默忽略。

### 8.5 Baileys 风险（必须写入 README）

- Baileys 是非官方 WhatsApp Web 客户端，违反 WhatsApp 使用条款，账号可能被限制
  或封禁；请使用**备用账号**验收，风险自担。
- `7.0.0-rc14` 是 release candidate，API/行为可能变；精确锁版本，升级需重新验收。
- Web 版本漂移可能导致 405/连接失败；首版不自动刷新，只提示升级/设置 `webVersion`。
- 手机端长期不打开 WhatsApp 可能被登出（关联设备活跃限制，待真机确认）；
  被移除后需删除 auth 目录并重新扫码。
- 依赖树含 native/install script（`sharp` peer、`whatsapp-rust-bridge`）和
  GPL-3.0 的 `libsignal`；安装/许可风险由 lead/发布方确认（§10、§12）。

### 8.6 登录脚本安全

- 只把 QR 渲染到终端 stdout；不写 logger、不写文件、不打印原始 QR 字符串。
- 成功只打印脱敏账号和 auth 目录；不打印 `creds.json` 内容。
- 使用 silent logger；`end(undefined)` 关闭，**不 `logout`**（logout 会把关联设备
  从手机端移除）。
- 失败信息只给状态/下一步（401 重新登录、405 升级、超时重跑），不含凭据。

## 9. 测试计划

### 9.1 测试基础设施与硬约束

`tests/helpers.mjs`：

- `silentLogger()`：收集 level/args，供断言“日志不含正文/QR/JID”。
- `baseConfig()`：合法配置（临时 authDir、`self-only`、小 timeout）。
- `createFakeSessionFactory()`：
  - `createSession(options)` 返回 fake session：记录 options、`start`/`close` 调用；
  - 手动 `open(user)` / `emitClose(info)` / `emitMessage(raw)`；
  - `start()` 只 resolve，不等待 open；
  - `sendText` 记录 `{ jid, text, messageId }`，可注入 pending/reject/返回 id。
- `FakeSocket` + `FakeAuthState`（session 测试用）：
  - `ev` 支持 `on`/`removeAllListeners`；`user`、`sendMessage`、`end`、`logout` spy；
  - `authState = { state: { creds: {}, keys: { set } }, saveCreds }`；
  - 手动 emit `connection.update` / `creds.update` / `messages.upsert`。
- `rawMessage()` 构造器：self-chat、DM、群、quote、caption、protocol/reaction/
  poll/stub、status/newsletter、带 `remoteJidAlt`/`participantAlt`。
- `waitFor()` / `tick()`：等待异步状态，避免真实长等待。
- `FakeScheduler`：注入 `setTimeout/clearTimeout`，捕获 item/reconnect timer；
  可手动触发某个 timer，用于“排队项超时”“double damage”等确定性测试。
- runtime 的 `debugState()`（仅测试）用于断言 generation/ready/queueLength；
  生产 index 不导出，不影响合同。
- `tmpAuthDir()`（仅 session 权限测试用）：`mkdtemp` + 清理。

硬约束：

- 不访问网络；不 import `@whiskeysockets/baileys`；不依赖 `qrcode-terminal`。
- 不绑定全局 core port；runtime 测试注入 `sendInput`，index 测试不成功启动。
- 不安装依赖；当前环境无 `node_modules` 也必须通过。
- 所有时间/重连延迟通过注入的小值、`FakeScheduler` 或 `waitFor` 控制；不 sleep
  长秒数。

### 9.2 用例清单

| 文件 | 覆盖 |
|---|---|
| `config.test.mjs` | 默认 authDir/accessMode/allowedUsers/sendTimeout；`~` 与相对路径展开；自定义值；`allowedUsers` 手机号/+号/JID 归一、去重、非法值、number 拒绝、**null/非数组拒绝**、`@c.us` 别名、`@hosted` 拒绝；**`self-only`/`open` + 非空 allowedUsers 抛错；`allowlist` + 空 allowedUsers 抛错**；`accessMode` 三值/非法值；`sendTimeoutMs` 默认/0/负数/非整数；`webVersion` 合法三整数/缺省/非法；`outboundQuote: none` 容忍、`last-input` 拒绝；未知/core 键忽略；返回对象/数组冻结；错误不回显配置值 |
| `inbound.test.mjs` | self-chat（PN、LID、`remoteJidAlt`）接收；普通 DM 接收；非 self-chat `fromMe`（DM/群）丢弃；status@broadcast/@newsletter/@broadcast 丢弃；protocol/reaction/poll/空消息丢弃；`messageStubType` 非 0 丢弃、0 仍由无正文过滤；`conversation: ''` + `extendedTextMessage.text` 取后者；群 mention（PN/LID/`mentionedJid` 多值）接收；群未 mention 丢弃；群 `fromMe` 丢弃；`conversation`/`extendedTextMessage.text`/image/video/document caption 提取；`ephemeral`/`viewOnce`/`documentWithCaption` unwrap；纯媒体丢弃；群 `@<数字>` 全剥、边界（`foo@123...com` 不误剥）、其他用户 @ 保留、DM 不剥、引用不剥、只 @ 空正文丢弃；`allowedUsers` 私聊/群成员匹配与拒绝、self-chat 绕过、open 全放行；引用单行/多行/CRLF/尾部空行/纯媒体省略/500 截断不拆代理对；账号上下文 device 后缀/phoneNumber |
| `segment.test.mjs` | 空文本 → `[]`；短文本；边界 4000；>4000 多段；`join('') === 原文`；每段 `<= 4000`；按换行切；CRLF 不拆；代理对不拆；最后一行受保护；超长单行硬切仍前进；顺序保持 |
| `session.test.mjs` | `start()` 立即 resolve，不等待 open；auth 缺失时 `checkAuth` 抛错且**不加载 SDK**；SDK 缺失错误可行动；fake socket/authState：`open` → `onOpen`；`messages.upsert` 只转发 notify、append 丢弃；`sendText` 传 `text` 与 `messageId`；`creds.update` → `saveCreds` + 收紧权限；`keys.set` 包装；`close` 幂等、`end` 被调用、**不 logout**；401/405/440/qr → fatal `onClose`；其他 close → 非 fatal；qr 不向外部传递原始字符串；fake `makeSocket` 断言 `markOnlineOnConnect:false`/`syncFullHistory:false` 等；auth 目录权限（可选，临时目录，0700/0600） |
| `runtime-lifecycle.test.mjs` | `start` 在 fake session `start()` 后立即返回、不等 open；open 前 `send` false，open 后 true；open/allowlist 启动 warn（不含 PII）；fatal close/QR 在 start 返回后后台终止、记 error、不抛出、不重连；**R5 fatal 立即 failPending**（在途/排队 send 同步 false）；auth 缺失/SDK 缺失 start 抛错；start 失败后 session close、无残留 timer（NB1）；**R6 close 抛错仍安排 backoff**；**R1 旧 session 的 open/message/close 被 generation 丢弃**；`stop` 幂等；stop 后不再 core、未完成 send false；stop 清 reconnect timer；open 重置退避；非致命 close 退避重连、新 session 创建前旧 session close；start 失败清理 |
| `runtime-inbound.test.mjs` | fake message → 一次 core；self-chat/DM/群 @；过滤（非 self-chat fromMe/status/system/空）由 inbound 覆盖，这里验证 runtime 编排；输出点在 core 前更新（core 内同步 `send` 命中当前 remoteJid）；被拒绝的输入不移动输出点；seen LRU 去重；出站 id 回声（先登记后发送、pending 期间回声被丢、TTL/容量淘汰）；core 同步抛错/Promise reject 被吞；未 ready/stopped 不投递；`send` 同步栈不调用 core；logger 抛错不影响流程 |
| `runtime-send.test.mjs` | 无 output/未 start/stopped/空文本 → false；单段发送 `sendMessage(jid,{text},{messageId})`；>4000 分段顺序；同一逻辑消息分段连续；并发 `Promise.all` 顺序等于调用顺序；**B3 当前项超时**：A 的 sendText pending，deadline 到点后 A false、session.close 被调用、A/B 队列全 false、generation 只增一次、B 不在旧 socket 发送、重连后新消息走新 session；**B3 排队项超时**：用注入 timer 手动触发排队 B 的 deadline，B false 但**不 close**，当前 A 继续，A 成功后 pump 跳过 B；**double damage 幂等**：重复触发只 close 一次、`debugState().generation` 只增一次、只一个 reconnect timer；**旧 pump 迟到**：damage+重连后旧 sendText resolve，旧 pump 不再发新段/不覆盖新 pump；**R3**：最后一段成功后先 clear timer 再 settle(true)，推进 timer 不再 damage；**R4**：stop 显式 cancel 在途 send；sendText reject → false 且不重试；断线/stop 使 pending false；stop 后 send false；send 不抛；返回 id 被登记 |
| `index.test.mjs` | 只导出三个合同函数；缺 logger 精确错误；`stop` before start 安全；未启动 `send` false；非法配置 start 失败；auth 缺失 start 失败且不加载 SDK（临时不存在的 authDir）；start 失败后 runtime/session/timer 已清理；stop 幂等 |
| `login.test.mjs`（可后置） | `parseLoginArgs` 默认/自定义/`--help`/非法 timeout/未知参数；`--help` 在 mkdir/import 前返回且无副作用；`maskJid`；fake socket：qr → `renderQr` 收到字符串；open → `end`、不 logout、返回账号；401/405/timeout/SIGTERM 错误分类；qrcode-terminal/Baileys 动态 import 失败给可行动错误；stdout 不含原始 QR（由注入 render 控制） |

`helpers.mjs` 仅测试辅助，不单独跑用例。

> self-chat 回声需要 runtime 的 `outboundIds` 与“先登记后发送”，因此放在
> `runtime-inbound.test.mjs`；`inbound.test.mjs` 只覆盖纯过滤/正文/引用。
> 这样既覆盖任务要求的“回声”，又不让 `inbound.mjs` 依赖 runtime 状态。

### 9.3 运行方式

```sh
node --test backends/whatsapp/tests/*.test.mjs
```

- 本机无 `node_modules` 也能跑；不安装依赖。
- 不 import 平台 SDK；不访问 WhatsApp；不读取真实 auth 目录；不绑定全局 core。
- 测试全部通过注入 `createSession`/`loadBaileys`/`makeSocket`/`loadAuthState`/
  `renderQr`/`setTimeout`/`clearTimeout` 控制，不依赖真实时间/网络。

### 9.4 真机验收（不纳入自动化）

1. 按 README 在可安装环境手动执行 `npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`；
   记录 peer/native/体积/install script 结果；未安装时其他 backend 不受影响。
2. `node backends/whatsapp/login/login.mjs` 打印终端 QR；手机扫码后退出 0；
   auth 目录 `0700`、`creds.json` `0600`；终端/日志不出现原始 auth。
3. 未登录时启动 dsh：auth 缺失导致 `start` 失败并提示登录命令；断网但 auth 存在时
   `start` 仍快速返回，后台重连，不阻塞窗口。
4. “Message yourself”发一条消息 → core 一次；bot 回复一次；**无自问自答循环**。
5. >4000 字符输出 → 分段顺序正确、不丢字、footer 只在最后一段。
6. self-chat 引用一条消息再发问题 → core 文本以 `> ` 块开头。
7. `allowlist`：`allowedUsers` 非空；白名单私聊/群成员进入，非白名单忽略；self-chat 始终可用。
8. `open`：`allowedUsers` 为空；群真正 @ 进入、不 @ 忽略；正文 `@<数字>` 被剥；其他用户 @ 保留。
9. 断网/飞行模式 → close → 恢复后退避重连；断线期间 send false。
10. 手机端移除关联设备 → 401 后台终止并提示重新登录，不无限重连。
11. 发送超时/连接损坏 → 当前消息 false、队列 false、socket 关闭并重连；失败消息可能
    迟到（部分送达 UB），但后续消息不会在同一旧 socket 上插到它前面。
12. `stop` 后不再进 core、未完成 send false；重启不需要重新扫码。
13. 日志检查：无 QR、无 `creds.json` 内容、无消息正文/完整 JID。

## 10. 集成（由 lead 执行）

### 10.1 注册 backend 短名

在 `src/backends.mjs` 的 `BACKENDS` 表加一行：

```js
whatsapp: new URL('../backends/whatsapp/src/index.mjs', import.meta.url),
```

`assertBackendModule` 会校验三个导出，无需改加载逻辑。

lead **只做这一处注册**；不修改 `package.json` 的 `dependencies`/`optionalDependencies`
（Baileys 由用户按 README 手动安装，见 §10.2）。

### 10.2 npm 依赖（方案 C：不默认安装）

**最终决定：采用复审建议的方案 C。**

- `@whiskeysockets/baileys@7.0.0-rc14` **不写入** `package.json` 的
  `dependencies`，也**不写入** `optionalDependencies`；仓库默认安装保持干净。
- 由 WhatsApp 用户手动安装，精确版本：
  ```sh
  cd <dsh-imi 源码目录或已安装包的根目录>
  npm install --no-save @whiskeysockets/baileys@7.0.0-rc14
  ```
  README 必须给出与当前部署方式匹配的路径和命令；`start` 在 SDK 缺失时抛出
  `missing @whiskeysockets/baileys; run npm install --no-save @whiskeysockets/baileys@7.0.0-rc14` 的可行动错误。
- 为什么选 C：
  - `libsignal@6.0.0` 是 **GPL-3.0**，仓库是 MIT；默认安装会把 GPL 传递依赖带给
    所有用户，`optionalDependencies` **不能**消除该义务；
  - 约 62 个传递包、`hasInstallScript`、native `sharp` peer、
    `whatsapp-rust-bridge`，体积与安装成功率风险高；
  - 这是 rc 版本，升级需要重新验收；不希望默认安装路径被它影响。
- README 必须写清：
  - 手动安装命令与执行位置；
  - GPL-3.0/`libsignal`、native `sharp`/`whatsapp-rust-bridge`、install script 风险；
  - 不安装时只有 `whatsapp` backend 不可用，其他 backend 不受影响；
  - 版本精确锁定，升级需重新真机验收。
- `qrcode-terminal@0.12.0` 已在 `dependencies`，无需新增。
- `files` 已包含 `backends/*/src` 与 `backends/*/login`，新目录自动打包；
  docs 不随包分发（与其他 backend 一致）。
- lead 集成只注册 backend，**不修改 `package.json` 依赖段**；安装验证改为：
  在可安装环境手动执行上面的 `npm install --no-save ...`，记录 Baileys/peer/native/体积/失败行为，
  再确认卸载/未安装时其他 backend 正常。
- 许可结论由 lead/发布方记录：接受 GPL-3.0 传递依赖才提供 WhatsApp backend；
  若不接受，保留方案 C（默认不可用）或换非 Baileys 实现。

### 10.3 README / docs 增加行

当前仓库需要补的地方（由 lead 统一改，实现子 agent 不改根文件）：

| 文件 | 位置/改动 |
|---|---|
| `README.md` | 第 234 行附近 backend 短名列表加 `whatsapp` |
| `README.md` | 第 276–278 行 backend 表格加一行：`whatsapp` / WhatsApp Web（Baileys，关联设备）/ self-chat、私聊、群 @，文本 + 引用 / 已实现；真机联调进行中 |
| `README.md` | 第 286–287 行 backend 文档链接加 WhatsApp |
| `README.md` | 第 371 行 `backend` 取值列表加 `whatsapp` |
| `README.md` | 第 429–434 行相关文档列表加 WhatsApp backend README/protocol |
| `docs/README.md` | 第 12–13 行真实 backend 列表加 WhatsApp |
| `docs/requirements/commands-and-config.md` | 第 311 行 backend 短名列表加 `whatsapp` |

实现阶段新增的 backend 文档：

- `backends/whatsapp/docs/README.md`：选择/profile、登录步骤、配置表、行为、
  安全警告（open 审批风险、allowlist 群可见性、Baileys ToS/封号）、限制、测试。
  - 必须写清：**Baileys 不随包安装**；在 dsh-imi 源码/安装包根目录执行
    `npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`；未安装时 `start` 报
    `missing @whiskeysockets/baileys; run npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`；
  - 必须写清：`libsignal` GPL-3.0、native `sharp`/`whatsapp-rust-bridge`、
    install script、rc 版本风险；不接受 GPL 就不要安装/使用本 backend；
  - 必须写清：`allowedUsers` 只在 `allowlist` 可用且必须非空；`self-only`/`open`
    必须为空；`open` 是全开放、不是“允许空白名单但忽略”；allowlist 覆盖群成员时，
    bot 回复/审批提示对全群可见，多个白名单成员都可能批准；
  - 必须写清：`start` 不等 open/网络，断网时窗口仍会启动并后台重连；
  - 必须写清：群里的自己消息（fromMe）不处理；发送超时会关闭连接、失败消息可能
    部分/迟到送达。
- `backends/whatsapp/docs/protocol.md`：事件/字段/wrapper/JID/disconnect code/
  send API/4000 限制/quote 字段摘要；`@hosted` 不支持、群 fromMe 不处理。

### 10.4 其他

- `package.json` 的 `dependencies`/`optionalDependencies` **不新增** Baileys
  （方案 C）；`test` 脚本已用 `backends/*/tests/*.test.mjs` 通配，不需要新增脚本。
- 不需要改 `cordis.patch.yml`/profile 模板；`backend: whatsapp` 即可。
- 不新增 `stateFile`/`tokenFile` 配置；auth 目录是唯一持久化。
- Node 版本：`engines.node >= 22` 已满足；Baileys/Node 内置能力无需额外 flag。

## 11. 调研 openQuestions 的取舍

| # | 问题 | 决定 | 理由 |
|---|---|---|---|
| 1 | 登录形态 | **独立 `login/login.mjs`**，进程内不扫码 | dsh 是终端 TUI，插件向 stdout 打 QR 会破坏界面且可能进日志；登录是唯一长等待/人机交互步骤，独立脚本失败/重试更干净；与 wechat 登录先例一致 |
| 2 | 重连策略 | **401/405/440/QR 后台 fatal，其余 1s→30s 退避无限重连**；405 不刷新版本 | 简单、避免死循环/互相踢；405 重试无意义；不引入版本查询/重放子系统 |
| 3 | 群触发 | **只认 `contextInfo.mentionedJid`**，不做 reply-to-bot | 合同只要求平台 mention 元数据；reply-to-bot 需要持久化 bot 消息 id，首版不引入状态 |
| 4 | `append` | **只处理 `notify`**，不接收最近 N 秒 append | 避免重启/同步风暴把历史当新输入；代价是断线期间消息丢失，写进 README |
| 5 | 媒体 caption | **image/video/document caption 当正文透传**；纯媒体忽略；不下载 | 符合合同“文字 + 附件只送文字”；语音无转写，忽略 |
| 6 | `outboundQuote` | **首版 `none`**；不提供配置键，`none` 兼容容忍，其他值报错 | 不引入 last-input 的原始 message 保存/首段引用复杂度；避免静默无效配置 |
| 7 | 配置键/默认值 | `authDir=~/.dsh-imi/whatsapp-auth`、`accessMode=self-only`、`allowedUsers=[]`、`sendTimeoutMs=30000`、`webVersion` 可选；**不提供 `connectTimeoutMs`** | 安全默认；`start` 不等网络，因此不需要连接超时键；allowedUsers 由 accessMode 严格约束 |
| 8 | auth 缺失/失效时 start | **缺失 fail-fast**（import SDK 前）；401/405/440/QR 在 **start 返回后后台**终止并记日志；网络失败后台退避 | 与 wechat “缺 token 直接失败并提示登录”一致；不阻塞插件 apply（B1） |
| 9 | `--reset` | **不提供** | 自动删除凭据目录是破坏性操作；让用户显式 `rm -rf <authDir>` 更安全、代码更少；README 写清步骤 |
| 10 | 依赖位置 | **C：不写入 package.json**；用户按 README 手动安装精确版本 | 默认安装不带 GPL/native/install script 风险；optional 只隔离安装失败、不能消除 GPL（NB13）；lead 只注册 backend |
| 11 | README 封号/备份 | **醒目写 ToS/封号风险，用备用账号；不建议备份 auth 目录** | 非官方客户端风险真实存在；auth 目录是凭据，备份=复制凭据 |
| 12 | `allowlist` 是否覆盖群 | **覆盖**：群成员在 `allowedUsers` 且 @ 才接收；启动 warn + README | 对齐本阶段任务书“allowedUsers 匹配 participant/participantAlt”；群审批提示/回复对全群可见，必须明示 |
| 13 | start 是否等 open | **不等**：建 socket/挂监听后立即返回；open 由后台事件维护；网络失败不阻塞 apply | 合同 §1/§10 + B1；避免 15s 级启动延迟和 waitForReady 复杂度 |
| 14 | QR 在 runtime | **不打印、不传递，归一为 fatal `NOT_LINKED`** | QR 是敏感信息且 dsh TUI 不适合展示；runtime 只提示跑登录脚本；只有 login 脚本渲染 QR |
| 15 | 发送 deadline 语义 | **在途项 deadline = 连接损坏**：false 当前项、fail 队列、关闭 socket、退避；排队项只 false | Baileys send 不可取消；不在旧 socket 继续发下一项，保证成功消息顺序；迟到/部分送达 UB 文档化（B3） |

## 12. 风险与限制

1. **非官方协议（高）**：Baileys 违反 WhatsApp 使用条款，账号可能被限制/封禁；
   Web 版本变化可能导致 405、连接失败。README 必须用醒目警告，验收用备用账号。
2. **rc 版本（中）**：`7.0.0-rc14` 是 release candidate，API/行为可能变；精确锁版本，
   升级需重新验收；`webVersion` 只是有限的手动逃生口。
3. **依赖安装（中高）**：Baileys **默认不安装**（方案 C）；用户手动安装时仍会引入
   约 62 个传递包、install script、native `sharp` peer、`whatsapp-rust-bridge`，
   离线/受限网络可能装不上。当前环境没有 `node_modules`，本设计不做真实连接冒烟，
   由 lead 在可安装环境验证手动安装路径。
4. **许可（中）**：`libsignal@6.0.0` GPL-3.0，仓库 MIT；需要 lead/发布方确认。
5. **self-chat 回声循环（高）**：若服务器不原样回显我们设置的 `messageId`，或回声
   早于登记，bot 会把自己的回复当输入。已用“先登记后发送 + 256/5min 出站 id 集”，
   但必须真机验收；若失效，需要文本+时间窗兜底（首版不做，避免误伤用户输入）。
6. **群 @ 判定（中）**：依赖 `mentionedJid` 的 PN/LID 形式；客户端 @ 操作需要在
   真机验收；LID/PN 别名缺失时可能漏判。
7. **mention 剥离格式（中）**：只剥边界内的 `@<数字>`；如果客户端把 mention 渲染成
   显示名，可能漏剥。需要真机确认 PN/LID 两种寻址下的正文形态。
8. **open/allowlist 审批风险（高）**：能私聊/能在群里 @ 的人可以驱动 agent 并自行
   批准审批；审批提示发到同一聊天，等于把执行能力开放给对方。默认 `self-only`，
   README 必须警告；`open` 必须空 allowedUsers，`allowlist` 必须非空。
9. **auth 并发（中）**：同一 auth 目录被 dsh 和 login 同时使用会互相顶掉/写坏 key；
   README 要求先停 dsh 再登录；440 终止避免互相踢。
10. **关联设备活跃限制（中）**：手机端长期不打开 WhatsApp 可能被登出（约 14 天，
    待真机确认）；401 后需删除/重建 auth 目录重新扫码。
11. **离线消息丢失（低）**：只收 notify，断线期间用户消息不补投；对“结果型窗口”
    可接受，写进限制。
12. **发送 deadline 关闭连接（中）**：一次慢发送会关闭 socket 并退避；失败消息可能
    稍后到达（部分送达 UB），但不会在同一旧 socket 上被后续消息插队。README 说明。
13. **部分/不确定送达（中）**：分段消息可能前几段成功、后面失败；或服务器已收但
    ACK 丢失，core 收到 false。合同允许，README 说明。
14. **发送风控（低-中）**：dsh 一轮多气泡可能触发 WhatsApp 反滥用；首版不限流，
    README 建议聚合输出，真机观察后再定。
15. **群/同步风暴（低）**：即使只收 notify，也可能混入协议/控制/历史事件；用
    `messageStubType` + “提取不到文本”统一过滤，仍需真机验证。
16. **账号身份别名缺失（中）**：`socket.user` 可能只给 LID 或只给 PN；self-chat/
    白名单/mention 可能漏匹配；文档说明，真机验证。
17. **群里的自己消息不处理（中）**：手机端在群里 @bot 不会触发（NB3）；README/
    protocol 写清，需要时用 self-chat 或让别人 @。
18. **JID 兼容（低）**：只支持 PN/LID 与 `c.us` 别名；`@hosted`/`@hosted.lid`
    首版不支持，README 写清（NB7）。
19. **seen 去重键（低）**：`remoteJid:messageId` 在 PN/LID 双地址重复投递时可能漏
    去重；首版接受，真机发现后改键（NB10）。
20. **输出点串台（低）**：单窗口模型下异步输出可能发到后来移动过的聊天框；合同
    接受的取舍。

## 13. 验收清单

- [ ] `src/index.mjs` 只导出三个合同函数，只相对 import `../../../src/port.mjs`。
- [ ] 缺 `context.logger` 抛固定错误；非法配置 start 抛错；auth 缺失 fail-fast
      且在 import Baileys 之前；start 失败时 session/timer 已清理（NB1）。
- [ ] `start` 建 socket/挂监听后**立即返回**，不等 open/网络；401/405/440/QR 在后台
      终止并记 error；非 fatal 断开后台退避；不阻塞插件 apply（B1）。
- [ ] 非 fatal 断开按 1→30s 退避重连；open 重置；fatal 不重连；同一时刻最多一个
      socket/timer；重连前旧 session 已 close。
- [ ] `stop` 幂等；清 timer；队列/当前 send 全部 false；`end` 不 `logout`；
      不删 auth；返回后不再调用 core。
- [ ] 入站只处理 notify；self-chat（PN/LID/alt）工作；非 self-chat `fromMe` 丢弃；
      status/newsletter/protocol/reaction/poll/stub/空正文丢弃；群里的自己消息不处理
      已文档化（NB3）。
- [ ] 群聊只认 `mentionedJid`；`@<数字>` 全剥且其他用户 @ 保留、边界不误剥；
      空正文不调用 core。
- [ ] `allowedUsers` 只在 allowlist 可用且必须非空；self-only/open 必须为空，
      配置期报错，不存在静默忽略（B2）；私聊/群成员匹配；self-chat 始终放行；
      open/allowlist 群可见性风险文档化并启动 warn。
- [ ] 引用每行 `> `、CRLF 归一、纯媒体省略、500 截断不拆代理对；先剥正文再拼引用。
- [ ] 输出点在 core 前更新；一条气泡一次 core；seen LRU 去重；出站 id 先登记再发送；
      outboundIds 256/5min；self-chat 无自问自答。
- [ ] 出站 FIFO/并发保序/分段连续；4000 UTF-16 无损；失败/断线 false 不重试；
      **当前在途 deadline 到点按连接损坏关闭 socket、fail 当前+队列、退避；排队项
      deadline 只 false 不 close；不会在同一旧 socket 上插队（B3）**；不做已读/
      typing/outbound quote。
- [ ] QR、auth 内容、消息正文、完整 JID 不出现在日志；authDir 路径可按 NB8 出现在
      可行动错误；auth 目录 0700/文件 0600。
- [ ] `node --test backends/whatsapp/tests/*.test.mjs` 离线通过；不 import SDK、
      不联网、不绑定全局 core；覆盖 start 立即返回、start 失败清理、发送超时在途/
      后续队列、config allowedUsers 组合、socket 选项、logger 抛错。
- [ ] lead 已注册 `whatsapp`、**未修改 package.json 依赖段**（方案 C）；README/docs
      含手动安装命令与 GPL/native 风险；真机验收清单（§9.4）通过。

## 14. 证据索引

| 依据 | 内容 |
|---|---|
| `docs/design/backend-contract.md` §1/§3/§4/§5/§6 | 三个导出、start/stop/send 语义、入站过滤、引用、输出点、分段/顺序 |
| `docs/design/architecture.md` §2/§4/§5 | 一个进程一个 backend、只有文本过界、backend 职责、安全 |
| `backends/telegram/src/{index,config,inbound,runtime,segment}.mjs` | 装配、纯配置、过滤/引用、FIFO/deadline、4000 无损分段模板 |
| `backends/wechat/src/{config,quote,index}.mjs` | `~` 展开、`> ` 引用模板、三导出装配 |
| `backends/wechat/login/login.mjs` | QR 渲染/终端登录先例（本设计改为动态 import） |
| dsh-im `whatsapp-runtime.mjs:313-385` | self-chat/群 mention/access 判定 |
| dsh-im `whatsapp-runtime.mjs:387-417` | 最近出站 id 集合（5 分钟/256 条） |
| dsh-im `whatsapp-runtime.mjs:498-550` | 分段、先登记 messageId 再发送、首段引用 |
| dsh-im `whatsapp-runtime.mjs:726-994` | runtime 结构、connectTimeout、stop |
| dsh-im `whatsapp-web-session.mjs:46-229` | auth 目录收紧、socket 配置、connection/creds/upsert 监听 |
| dsh-im `test/channels/whatsapp/whatsapp.test.mjs:371-438,493-563,781-846` | self-chat/mention/引用/access 测试 |
| dsh-im `test/channels/whatsapp/whatsapp.test.mjs:1598-1748` | 系统事件过滤、回声/自聊、已读不调用 |
| `backends/whatsapp/docs/analysis.md` §3/§4/§5/§6/§7/§8/§12 | 登录、字段、引用、出站、生命周期、access、openQuestions |
| `package.json` | Node >=22、`qrcode-terminal@0.12.0`、现有依赖/`files`/test 脚本 |
| `src/backends.mjs` | backend 短名注册表 |
| `src/port.mjs` | `imi_core_input` 端口 |
