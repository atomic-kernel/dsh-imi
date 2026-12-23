# 微信个人号 backend 设计（`wechat`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 逐部件发送（文字分段、媒体三步上传、失败原位占位），见 [§13](#13-媒体与引用设计2026-12-20-追加)（已实现，偏离记录在 §13.12）。§0～§12 中 `quoteBlock` / `send(text)` / “非字符串入参”的描述为切换前写法；文字收发行为不变，结构变化见 §13.4 / §13.6。

> 状态：已审核定稿，并按本文件实现（2026-12-17）；实现中的少量调整见 §2 末尾的「实现说明」。
> **2026-12-18 变更**：凭据改为只从环境变量 `DSH_IMI_WECHAT_CREDENTIALS` 读取，游标只在内存里，登录脚本不再
> 写文件。受影响的段落已同步改写，细节以 [`wechat-env-credentials.md`](wechat-env-credentials.md) 为准。
> 依据：合同 `docs/design/backend-contract.md`、公共约定 `backends/README.md`、平台事实
> `docs/research/wechat.md`（下文用 [S*n*] 指它的出处编号）、共享分段
> `backends/shared/src/segment.ts`。写本文时（2026-12-17）另外读了一遍
> `Tencent/openclaw-weixin` 的 `docs/protocol.md` 当前版本，与调研一致。
>
> **前提**：iLink 没有腾讯公开发布的开发者文档，现有认识来自开源实现（`Tencent/openclaw-weixin`、
> dsh-im）和用户实测，其中若干事实互相矛盾或无法确认 [S20]。本文不把它们写成定论：§9 逐条给出
> 取舍和出错时的行为，§10 列出用户文档必须向用户披露的风险。

## 0. 四个关键决定

1. **只做私聊；HTTP 长轮询；没有 SDK**（§2、§3.1）。`getupdates` 长轮询收消息，`sendmessage` 发
   文本，用 Node 自带的 `fetch`。`src/` 的模块顶层只有 Node 内置模块，`qrcode-terminal` 只被
   `login/login.ts` 引用，所以 backend 模块在任何环境都能被 import。
2. **回复预算在本地计数，用完就关闸**（§4.3）。每条用户消息之后最多发 10 条（实测值，不是平台
   承诺 [S14][S25]）。用完、或平台返回 `ret=-2` 之后，`send` 不再调用平台接口，直接返回 `false`；
   等该用户再发一条消息时打开闸门，并先补发一条提示，告诉用户上一轮有回复没能发出。不做补发
   缓冲，也不实现「继续」命令。轮询因 `ret=-14` 退出时同样关闸（§3.1）。
3. **出站文本把半角 `<` 改写成全角 `＜`**（§7.3）。有一位用户实测报告：微信客户端把 `<` 当作
   标签起始，吞掉它到行尾的内容 [S27]。这只是单个用户的报告，没有其它来源证实（§9），但改写
   的代价很低。协议只有纯文本，没有转义语法。核心的 `markdown` 配置只决定核心输出的文本形状，
   backend 不读它，也不做任何渲染控制。
4. **凭据来自环境变量，游标只在内存里**（§5、§6；[`wechat-env-credentials.md`](wechat-env-credentials.md)）。
   `login/login.ts` 扫码成功后把凭据以单行 JSON 和一行 `export DSH_IMI_WECHAT_CREDENTIALS='…'` 输出到终端，
   不写文件；backend 启动时只从这个环境变量读取。长轮询游标不持久化：重启后从空游标开始，启动前到达的积压
   消息按 `create_time_ms` 丢弃。两份参考实现都持久化游标以避免重启后重复处理 [S7][S10][S21]；本 backend
   改用丢弃积压消息的办法达到同一目的，代价是离线期间的消息需要用户重发。

## 1. 目标与范围

### 1.1 支持

- **私聊文本**：对方发给 bot 的每条消息，文字项全部取出；没有文字项时取微信转写出的语音文字；
  文字加附件只取文字。
- **引用**：用户回复另一条消息时，被引用的文字拼成 `> ` 引用块放在正文前（§3.5）。被引用的是
  bot 自己的消息、而平台只给了消息 id 时，按 id 查本地出站缓存。
- **窗口固定**：首条有效输入自动固定；`/set-window-here` 在任何（白名单内的）私聊里重新固定并
  发回执。
- **出站**：纯文本，按 1800 个 UTF-16 单元无损分段、顺序发送、改写 `<`。
- **回复预算闸门**与补发提示（§4.3）。
- **不处理离线期间的消息**：游标不持久化，重启后从空游标开始，服务端返回的积压消息按创建时间丢弃（§3.1），
  用户需要重发。服务端是否保留、保留多久未确认（§9）。

### 1.2 不支持

- 群聊和一切形式的 `@` 判定：两份参考实现都只处理私聊，协议没有结构化的 @ 字段 [S16][S20][S30]。
  收到带 `group_id` 的消息时一律忽略（§3.3）。
- 图片、文件、视频的收发；出站引用；「正在输入」状态；流式草稿。
- 为他人绑定 bot 所需的实名授权 [S20][S22]：登录脚本只支持「用 bot 所有者本人的微信扫码」，
  支持 PIN。
- Markdown 渲染开关：协议没有渲染模式，显示效果由微信客户端决定（§7.3）。
- 凭据刷新：两份实现都没有刷新凭据的接口 [S12][S20]。`ret=-14` 的含义也没有确认：dsh-im 把它
  当作登录态失效、要求重新扫码，openclaw-weixin 则暂停一小时后重试 [S12][S20]。本 backend 遇到
  `-14` 时的处理与恢复步骤见 §3.1、§9。

## 2. 模块划分

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；校验 `context`；模块级保存当前 runtime；组合其它模块 | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（类型 `BackendContext`、`BackendLogger`） |
| `src/config.ts` | 校验 backend 自己的配置键；解析凭据环境变量 | `parseBackendConfig(raw)`、`parseCredentials(value)`，常量 `CREDENTIALS_ENV`、`LOGIN_COMMAND`（类型 `BackendConfig`、`Credentials`） |
| `src/api.ts` | iLink 的 HTTP 客户端：URL 校验、请求头、超时、中止、错误归一化 | `createIlinkApi({ fetchImpl? })`、`IlinkError`、`ilinkCodeOf`、`describeError`、`isTrustedWeixinHost`、`normalizeBaseUrl`，常量 `DEFAULT_BASE_URL`、`CHANNEL_VERSION`、`BOT_AGENT`、`HTTP_SHORT_TIMEOUT_MS`、`LONG_POLL_TIMEOUT_MS`（类型 `IlinkApi`、`IlinkErrorCode`、`LoginStatus`） |
| `src/text.ts` | 纯函数：读取不可信 JSON 的小函数、取正文、拼引用块、识别命令、改写尖括号 | `isRecord`、`idString`、`extractBody`、`quotedText`、`quoteBlock`、`isWindowCommand`、`escapeAngleBrackets` |
| `src/runtime.ts` | 轮询循环、入站过滤、窗口固定、回复闸门、发送、停止 | `createRuntime({ config, credentials, logger, input, api, clock? })`，常量 `REPLY_BUDGET`、`TEXT_MAX`、`SEND_DEADLINE_MS`、`HTTP_SEND_TIMEOUT_MS`、`NOTICE_TEXT`（类型 `Runtime`、`RuntimeDeps`、`RuntimeLogger`、`Clock`） |
| `login/login.ts` | 扫码登录脚本（`login/` 下只有这一个文件） | `runLogin(options)`、`parseLoginArgs(argv)`、`LoginError`、`USAGE`；作为脚本运行时的 `main` |

依赖方向：`index` → `config`、`api`、`runtime`；`runtime` → `text`、`config`（类型 `BackendConfig`、`Credentials`，
常量 `LOGIN_COMMAND`、`CREDENTIALS_ENV`）、`../shared/src/segment.js` 与 `api`（只取 `IlinkError`、`ilinkCodeOf`、
`describeError` 三个纯函数，不创建客户端）；`config` → `api`（`normalizeBaseUrl`、默认地址）与 `text`（`isRecord`）；
`api` → `text`（`isRecord`、`idString`）；
`login/login.ts` → `../src/api.js` 与 `../src/config.js`（只取常量 `CREDENTIALS_ENV`）。
`api.ts` 有两个使用方（backend 与登录脚本），是两者共用的唯一代码：纯协议，不含存储。登录脚本与运行时之间
只通过环境变量衔接（[`wechat-env-credentials.md`](wechat-env-credentials.md) §2、§3）。`runtime` 只接收一个满足
`{ getUpdates, sendText, notifyStart, notifyStop }` 形状的 `api` 对象，自己不创建客户端，测试借此注入替身。

```ts
// config.ts
parseBackendConfig(raw): {
  allowedUsers: readonly string[]  // 配置里的名单，原样；为空时的默认值由 createRuntime 补（§5.1）
}
parseCredentials(value): Credentials  // 环境变量 DSH_IMI_WECHAT_CREDENTIALS 的值，即登录脚本输出的那段 JSON。
                                      // 未设置、不是 JSON、缺字段或 baseurl 不受信任时抛错；错误信息不含值本身
interface Credentials {
  botToken: string        // bot_token
  botId: string           // ilink_bot_id：用来识别 bot 自己的消息
  ownerUserId: string     // ilink_user_id：扫码者，默认白名单
  baseUrl: string         // baseurl；已校验为受信任域名上的 HTTPS 地址，省略时为默认地址
}

// api.ts
createIlinkApi({ fetchImpl? }): {
  getBotQrcode({ signal? }): Promise<{ qrcode: string; qrcodeImgContent: string }>      // 登录用
  getQrcodeStatus({ qrcode, verifyCode?, baseUrl?, signal? }): Promise<LoginStatus>     // 登录用
  notifyStart({ baseUrl, token, timeoutMs? }): Promise<void>   // backend 启动时调用；同时是在线的凭据检查（§3.1）
  notifyStop({ baseUrl, token, timeoutMs? }): Promise<void>
  getUpdates({ baseUrl, token, cursor, signal }): Promise<{ msgs: unknown[]; cursor: string }>
  sendText({ baseUrl, token, toUserId, text, contextToken?, signal, timeoutMs }): Promise<{ messageId?: string }>
}
// LoginStatus 是 { status: string, botToken?, botId?, ownerUserId?, baseUrl?, redirectHost? }，
// 失败时抛 IlinkError，code 取 'rejected'（业务码非 0，providerCode 为平台码）、'stale'（-14）、
// 'http'（非 2xx，带 status）、'network'、'timeout'、'aborted'、'invalid'（非 JSON 对象）之一。
// 消息里只有操作名和错误码，从不含 URL 查询串、请求体、token 或 context_token。
// isTrustedWeixinHost(hostname) 判定 weixin.qq.com、wechat.com 及其子域名：config.ts 的 parseCredentials 用它
// 校验凭据里的 baseurl，登录脚本用它校验 redirect_host，api.ts 自己也只向这类域名发请求。

// text.ts
extractBody(message): string                       // 文字项按顺序用换行连接；没有则取语音转写；都没有返回 ''
quoteBlock(message, sentTexts: ReadonlyMap<string, string>): string   // 以换行结尾的引用块；没有引用时为 ''
isWindowCommand(body: string): boolean             // 去首尾空白后恰好是 '/set-window-here'
escapeAngleBrackets(text: string): string          // '<' → '＜'（U+FF1C）

// runtime.ts（clock 是测试注入点 { now, sleep }，默认真实时钟）
createRuntime({ config, credentials, logger, input, api, clock? }): {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}
```

- **实现时清理旧文件**：删除 `src/*.mjs`、`tests/*.mjs`、`login/login.mjs`、`docs/protocol.md`、
  `docs/README.md`；用户文档写到 `backends/wechat/README.md`（按 README §7 的八项，必须披露的内容见
  §10）。仓库根 `README.md` 里指向旧文档的链接由集成阶段统一处理。
- **没有 `segment.ts`**：直接用共享的 `segmentText`。
- **没有 typing、媒体、引用发送**相关的文件：都不在范围内。
- `login/login.ts` 由 `tsc -p tsconfig.build.json` 编译成 `dist/backends/wechat/login/login.js`
  （根 `tsconfig.json` 的 `include` 已含 `backends/*/login/**/*.ts`）。`qrcode-terminal` 没有类型声明，加载方式
  与类型声明留给实现，不新增 `.d.ts` 文件。

**实现说明**（与上文形状的出入，都不改变设计的行为）：

- `api` 参数的类型是 `Pick<IlinkApi, 'getUpdates' | 'sendText' | 'notifyStart' | 'notifyStop'>`；两条提示文本以常量
  `NOTICE_TEXT` 导出，供测试断言。
- `launch` 把 `run` 的任何异常也转成 `false`（记一条 warn），所以 `send` 永不 reject；操作结束
  （成功、失败或中止）时截止计时随即取消。
- `getBotQrcode` 的参数可省略；登录脚本的 `LoginError` 带 `code` 与退出码，`runLogin` 返回
  `{ json, ownerUserId }`。
- 读取不可信 JSON 的小函数（`isRecord`、`idString`）放在 `text.ts`，描述错误的函数
  （`ilinkCodeOf`、`describeError`）放在 `api.ts` 的 `IlinkError` 旁边，供各模块共用。

## 3. 入站数据流

### 3.1 连接：一条长轮询循环

`imi_backend_start` 校验 `context`、读配置、解析凭据环境变量后创建 `api` 与 `runtime`，`await runtime.start()`，
再把 runtime 存进模块变量。`start()` 做三件事：

1. 游标 `cursor` 的初值是空串；它只在内存里（§5.3）。
2. 调一次 `notifystart`（超时 10 秒）。两份实现都在开始轮询前调用它 [S7][S20]。它同时是在线的
   凭据检查：返回 `-14` 就抛错，让插件加载失败，错误信息提示「先重启 dsh，仍然失败再重新扫码」
   （§9）；网络错误、超时或其它业务码只记一条 warn，不阻塞启动，也不重试。`-14` 是否一定出现在
   这个接口上未确认，轮询里的 `-14` 处理是兜底。
3. 置 `started = true`，记一条 info「已开始轮询」，启动后台循环（不等待它）。

循环是单个 async 函数：

```ts
async function runLoop() {
  let failures = 0
  while (!stopped) {
    const began = clock.now()
    let batch
    try {
      batch = await api.getUpdates({ baseUrl, token, cursor, signal: pollAbort.signal })
    } catch (error) {
      if (stopped) return
      if (error.code === 'stale') {                     // -14：停止轮询并关闸；恢复靠重启 dsh（§9）
        closeGate('stale')                              // 只在关闸时记一次 warn：「微信返回 -14，已停止收发；请重启 dsh；
        return                                          // 仍然失败时重新运行 node dist/backends/wechat/login/login.js，
                                                       // 用它的输出替换环境变量 DSH_IMI_WECHAT_CREDENTIALS 后再启动」
      }
      failures += 1
      const delay = Math.min(30_000, 1_000 * 2 ** (failures - 1))
      warn(`getupdates 失败（${describe(error)}）；${delay}ms 后重试`)
      await clock.sleep(delay, pollAbort.signal)
      continue
    }
    if (stopped) return
    failures = 0
    if (batch.cursor) {                                 // 先推进游标，再处理消息；游标只在内存里
      cursor = batch.cursor
    }
    let dropped = 0
    for (const message of orderMessages(batch.msgs)) {
      if (stopped) return
      if (isBacklog(message)) { dropped += 1; continue } // 启动前到达的消息：丢弃（见下文）
      try { handle(message) } catch (error) { warn(`处理入站消息失败（${reason(error)}）`) }
    }
    if (dropped > 0) info(`已丢弃 ${dropped} 条启动前到达的消息；dsh 不在线时收到的消息需要重发`)
    // 服务端若立刻返回空结果，不要空转
    if (batch.msgs.length === 0 && clock.now() - began < 1_000) await clock.sleep(1_000, pollAbort.signal)
  }
}
```

- `getUpdates` 的 HTTP 超时是 35 秒（两份实现的长轮询时限相同 [S5][S24]）；超时在 `api.ts` 里
  转成空结果，不算失败。响应里的 `longpolling_timeout_ms` 不读取，固定用 35 秒。
- `handle` 是同步函数：一批消息全部在同一个同步段里处理完，先后顺序就是进入核心的顺序。
- `orderMessages` 按 `seq`、其次 `create_time_ms` 升序（一批可能乱序 [S7]）；相同时保持原顺序。
- **游标先推进，只在内存里**：没有任何磁盘 I/O。重启后从空游标开始，服务端会把离线期间积压的消息整批返回；
  这些消息在交给 `handle` 之前按创建时间丢弃（`create_time_ms` 早于「启动时刻减 60 秒」的丢弃，没有时间戳的
  照常处理），规则与取舍见 [`wechat-env-credentials.md`](wechat-env-credentials.md) §4。游标已随响应推进，
  被丢弃的消息不会被再次拉取。
- 循环里除 `-14` 以外的失败（网络、HTTP、其它业务码、响应不是 JSON）统一指数退避 1 秒 → 30 秒，
  每次记 warn；成功一次后计数归零。这是合同 §4 要求的断线重连，不是重试框架。
- 循环因 `-14` 退出后进程仍在运行：闸门同时关闭为 `'stale'`，之后的 `send` 直接返回 `false`，
  不再逐条请求平台。`-14` 可能是暂时失效（另一份实现暂停一小时后重试 [S20]），所以恢复办法是
  先重启 dsh——启动时会重新做在线检查；仍返回 `-14` 再重新扫码（§6.2、§9）。

请求的公共部分由 `api.ts` 统一组装，登录脚本与 backend 共用 [S20][S5]：

- 请求头：有请求体时带 `Content-Type: application/json`；认证请求另带
  `AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN`
  （随机 uint32 的十进制字符串再做 base64，每个请求重新生成）、`iLink-App-Id: bot`、
  `iLink-App-ClientVersion`。登录的两个请求不带 `Authorization`：取二维码的 POST 仍带
  `AuthorizationType` 与 `X-WECHAT-UIN`，查询扫码状态的 GET 只带 `iLink-App-*`。
- `iLink-App-ClientVersion` 是把 `CHANNEL_VERSION` 的前三段按 `0x00MMNNPP` 编码后的十进制字符串：
  `(major << 16) | (minor << 8) | patch`，2.4.10 对应 `(2 << 16) | (4 << 8) | 10`。
- 认证请求的请求体都带 `base_info: { channel_version, bot_agent }`（§4.2）。
- `getupdates` 的请求体是 `{ "get_updates_buf": "<当前游标>", "base_info": { … } }`，首次为空串。
- 只向受信任域名发请求（`isTrustedWeixinHost`），并使用 `redirect: 'error'`，不跟随重定向。

### 3.2 一条消息的过滤顺序

`handle(message)` 依次做，任何一步不通过就返回：

| 步骤 | 条件 | 行为 |
|---|---|---|
| 1 | 不是对象，或 `message_type === 2` | 忽略（bot 自己的消息 [S6][S20]） |
| 2 | `from_user_id` 缺失，或等于凭据里的 `botId` | 忽略 |
| 3 | `group_id` 是非空字符串 | 忽略（§3.3） |
| 4 | `from_user_id` 不在 `allowedUsers` 里 | 忽略，记 warn（含发送者 id，方便补白名单） |
| 5 | 正文去首尾空白后恰好是 `/set-window-here` | 截获：固定窗口并发回执（§3.6） |
| 6 | 已固定，且 `from_user_id` 不是固定窗口 | 静默忽略（不调用 `input`、不回复、不记日志） |
| 7 | 正文去首尾空白后为空，没有媒体，引用也没有文字 | 忽略（表情，或语音没有转写出文字且没有回复任何消息） |
| 8 | — | 固定窗口（若未固定）、重置回复预算、调用 `input` |

说明：

- **不做消息去重**。先推进游标再处理，同一次运行内不会重复投递；重启后从空游标开始，服务端返回的积压
  消息在进入 `handle` 之前已按创建时间丢弃（§3.1），旧的输入不会被当成新输入。`message_id` 与
  `client_id` 都缺失的消息照常处理。
- 第 7 步放在第 8 步之前：没有正文、媒体和引用文字的消息不调用 `input`，也不固定窗口，与 README §4「第一条会调用
  `input` 的有效消息自动固定」一致。它也不重置回复预算（见 §4.3 末尾的说明）。
- 第 6 步的「静默」是 README 的要求。固定窗口之外的私聊即使用户在白名单里，也收不到任何提示；
  README 会写明用 `/set-window-here` 切换。

### 3.3 群聊消息

协议的消息类型里有 `group_id`，但文档注明它不代表插件支持群聊 [S20]；没有任何来源给出结构化的
@ 字段 [S30]。本 backend 的规则：**`group_id` 为非空字符串的消息一律忽略**，不调用 `input`，
不固定窗口，不回复。每次进程运行只在第一条被忽略的群消息上记一条 info「已忽略群聊消息：本
backend 只支持私聊」，之后静默，避免在活跃的群里刷日志。

不确定之处（§9）：个人号 bot 能否通过 `getupdates` 收到群消息本身就没有确认 [S30]；本规则只是在
收到时不处理。

### 3.4 `@bot`

私聊不按 mention 处理（合同 §5「DM 文本不按 mention 处理」），正文原样送给核心，不做任何剔除。
README §6 的「剔除 `@bot` 后正文为空」在本 backend 对应第 7 步的「正文只有空白、没有媒体、引用也没有文字」。

### 3.5 引用拼装

被引用的内容在 `item_list[]` 某一项的 `ref_msg` 里 [S5][S20]。取被引用文字的顺序：

1. `ref_msg.message_item.text_item.text`，其次 `ref_msg.message_item.voice_item.text`；
2. `ref_msg.title`；
3. 都没有、但有 `ref_msg.message_item.msg_id` 时，用它查本地出站缓存（最近 200 条已发出文本，按
   `sendmessage` 响应里的 `message_id` 建索引）。这是为「用户引用 bot 的消息」准备的：较新的微信
   客户端可能只带被引用消息的 id [S21]。两个 id 在协议类型里是 number [S20]，统一按 `String()`
   作键。响应里有没有 `message_id` 未确认 [S31]，没有时缓存不会命中，按第 4 条处理；
4. 仍没有文字就省略引用块，只送正文（合同 §6）。

引用块的形状：文字统一换行为 `\n`，超过 1000 个 UTF-16 单元时截断并加 `…`（不切在代理对
中间），去掉末尾空行，每行前加 `> `，最后以一个换行结尾。引用里的 `@` 不剔除。

送入核心的文本是 `引用块 + 正文`，一次气泡只调用一次 `input`。

### 3.6 `/set-window-here`、窗口固定与预算重置

```ts
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_RECEIPT = '[窗口] 已固定在此处。'      // 每个 backend 各自复制一份（README §4）

function handle(message) {
  // 第 1～4 步见 §3.2
  const from = idString(message.from_user_id)
  const body = extractBody(message)

  if (isWindowCommand(body)) {                 // 第 5 步：引用拼装之前识别；带参数、多行都不算
    acceptFrom(from, message)
    flushPendingNotice()
    sendNotice(from, WINDOW_RECEIPT)           // 不等待、不调用 input（§4.5）
    return
  }
  if (pin !== null && pin !== from) return     // 第 6 步：其它聊天静默忽略
  if (body.trim() === '') return               // 第 7 步
  acceptFrom(from, message)                    // 第 8 步：未固定时在这里固定（bootstrap）
  flushPendingNotice()
  info(`accepted message from user ${from}`)
  input(`${quoteBlock(message, sentTexts)}${body}`)   // 不 await；异常只记 warn
}

// 固定窗口的用户发来了一条消息，或者用命令把窗口固定到了他这里
function acceptFrom(from, message) {
  if (pin !== from) { pin = from; contextToken = undefined }   // 换了用户：不用上一个用户的 token
  if (nonEmpty(message.context_token)) contextToken = message.context_token
  if (gate === 'stale') return                           // 凭据失效：闸门只能靠重启 dsh 打开
  if (gate === 'budget') pendingNotice = BUDGET_NOTICE         // 上一轮的闸门在这里兑现成一条提示
  else if (gate === 'rejected') pendingNotice = REJECTED_NOTICE
  replies = 0
  gate = null
}
```

- **窗口身份**就是对方的 `from_user_id`（私聊的会话键，dsh-im 同样以 `p2p:<from_user_id>` 标识
  [S6]）。固定是聊天级，不是用户级；一个进程只有一个窗口。
- **输出点**只在内存里，不持久化；进程重启后为空，等下一条有效输入（合同 §7）。
- **命令识别**按 README §4：剔除 `@bot` 之后（本 backend 没有这一步）、引用拼装之前的正文，去掉
  首尾空白后恰好是 `/set-window-here`。引用回复另一条消息、正文恰好是命令时同样算命令；用户手打
  的 `> ` 开头的行是正文的一部分。
- **放行顺序**：`allowedUsers` 过滤（第 4 步）先于截获（第 5 步），截获先于窗口过滤（第 6 步），
  所以白名单内的任何私聊都能重新固定，不在白名单里的用户发来的命令被忽略。同一窗口重复执行
  命令也固定并发回执。
- **`context_token`**：入站消息带着它，回复时原样带回，平台用它识别这是对哪条消息的回复 [S20]。
  只保存固定窗口用户最近一条消息的 `context_token`；回执直接用命令消息带的那一个（`acceptFrom`
  已经把它存进去）。
- **info 日志**：每条进入 `input` 的消息记一条，含发送者 id。这是用户确认「已连上」的办法，也是
  查自己 user id 的地方（README §7.5）。

## 4. 出站数据流

### 4.1 输出点

输出点就是 `pin`。`send` 在开始执行时读取它作为目标：之后即使窗口被重新固定，本次 `send` 的
剩余分段仍发往旧目标，之后的 `send` 发往新目标（合同 §7）。**目标用户与他的 `context_token` 必须
一起快照**成 `target = { userId, contextToken }`：只快照目标的话，在途的 `send` 遇到别人用
`/set-window-here` 重新固定窗口后，剩余分段会把新用户的 token 发给旧目标，轻则被平台以 `-2`
拒绝，还会误触发关闸。回复预算仍然在派发每一段时读取当前值（§4.3）。

没有输出点、未 `start`、已 `stop`、闸门关闭，或参数不是字符串时，`send` 直接返回 `false`。空字符串
不产生气泡，返回 `true`。

### 4.2 分段、改写与逐条发送

```ts
async function deliver(text, target, deadline, signal): Promise<boolean> {
  for (const chunk of segmentText(text, TEXT_MAX)) {
    if (stopped || signal.aborted || clock.now() >= deadline) return false
    if (gate) return false                                   // 闸门关闭：不调用平台（§4.3）
    if (!(await post(target, escapeAngleBrackets(chunk), deadline, signal))) return false
  }
  return true
}

async function post(target, text, deadline, signal): Promise<boolean> {   // 一次 sendmessage
  replies += 1                                               // 派发即计数（§4.3）
  if (replies >= REPLY_BUDGET) closeGate('budget')
  try {
    const result = await api.sendText({ baseUrl, token, toUserId: target.userId, text,
      contextToken: target.contextToken,
      signal, timeoutMs: Math.max(1, Math.min(HTTP_SEND_TIMEOUT_MS, deadline - clock.now())) })
    if (result.messageId) rememberSent(result.messageId, text)       // 供引用 bot 消息时反查（§3.5）
    return true
  } catch (error) {
    if (error.code === 'rejected' && error.providerCode === '-2') closeGate('rejected')
    else if (error.code === 'stale') closeGate('stale')       // 之后不再逐条请求平台（§3.1）；warn 已在关闸时记过一次
    else warn(`sendmessage 失败（${describe(error)}）`)
    return false
  }
}
```

- `TEXT_MAX = 1800`，按 UTF-16 code unit 计（§7.1）。分段规则由共享模块保证：拼接无损、footer
  落在最后一段、不拆代理对和 CRLF。
- 每段先改写再发：`<` → `＜`（§7.3）。改写不改变 UTF-16 长度，所以在分段之后做也不会让任何一段
  超长。
- 每段的请求体（与 dsh-im 实际发送的字段一致 [S5][S20]）：

  ```json
  { "msg": { "from_user_id": "", "to_user_id": "<固定窗口的用户 id>", "client_id": "dsh-imi-<uuid>",
      "message_type": 2, "message_state": 2, "context_token": "<快照里的 context_token>",
      "item_list": [{ "type": 1, "text_item": { "text": "<一段>" } }] },
    "base_info": { "channel_version": "2.4.10/dsh-imi", "bot_agent": "dsh-imi" } }
  ```

  `context_token` 只在有值时出现；没有时照样发送并记一条 warn（平台是否接受未确认 [S20]）。
  `channel_version` 的前三段是 `openclaw-weixin` 的版本号：服务端据此识别插件，并可能拒绝过低的
  版本 [S20]；后缀按文档建议标明宿主。
- 核心保证 `send` 串行调用（合同 §1），所以这里没有队列、没有并发控制；调用顺序就是气泡顺序。
- 部分分段已发出、后续分段失败时，`send` 返回 `false`，已发出的气泡不撤回。

### 4.3 回复预算：本地计数与闸门

平台事实：每条用户消息（即每个 `context_token`）之后大约可以成功发送 10 条，之后
`sendmessage` 返回 HTTP 200 和 `ret=-2`，直到用户再发一条消息 [S14][S25]；主动发送与回复共用
这个计数 [S14]。`ret=-2` 还会出现在上下文过期和限流的场景里，收到它时无法区分原因 [S28][S29]。
数字本身也不是承诺：另有第 6 条就失败的记录 [S14]。

本 backend 的对策只有三件事：

1. **本地计数**：`replies` 记录自固定用户上一条消息以来派发的 `sendmessage` 请求数，派发即计
   （无论成败）。`send` 的分段、固定回执、补发提示都计入。
2. **闸门**：`gate` 是 `null`、`'budget'`、`'rejected'` 或 `'stale'` 之一。`replies` 到达 `REPLY_BUDGET`（10）
   时关闭为 `'budget'`（`post` 派发第 10 个请求时即关闭；在途的这一个照常发出，之后不再有新
   请求）；
   平台对任何一次发送返回 `ret=-2` 时关闭为 `'rejected'`。闸门关闭期间 `send`
   立即返回 `false`，不调用平台接口，也不再记日志（关闭时记一条 warn）。这样一轮回复超出额度时，
   不会出现「每条失败的输出都再打一次平台、再让核心补一条 `[发送失败]`」的放大；`-2` 表示平台
   在用户再发消息之前都会拒绝，继续尝试没有意义，还可能触发风控 [S26]。
   `'stale'` 在平台返回 `-14` 时关闭（轮询或发送，见 §3.1），此后不再有任何发送。
3. **打开闸门并提示**：固定用户的下一条消息到达时，`acceptFrom` 把 `replies` 清零、打开闸门，并
   把上一轮的 `'budget'` 或 `'rejected'` 闸门变成一条待发提示；随后 `flushPendingNotice` 先把它发出去（它本身占新预算的
   1 个名额），再调用 `input`。两条提示文本：

   `'stale'` 闸门不在此列：平台返回 `-14` 之后不再有任何发送，用户的新消息（包括
   `/set-window-here`）不会打开它，只有重启 dsh 才能恢复。

   - 预算用完：`[微信] 上一轮有回复没能发出：微信对一条消息最多回复约 10 条。`
   - 平台拒绝：`[微信] 上一轮有回复没能发出：微信拒绝了发送（回复太多，或距离上一条消息太久）。`

取舍说明：

- **不预留名额做即时提示**。要在输出停止的当下就告诉用户，必须在第 10 个名额上放弃一段正文
  改发提示；dsh-imi 默认 `outputIntervalSec=0` 且工具卡可见，一个多工具回合很容易有 9～10 条
  气泡，牺牲第 10 条会经常把最终答案换成提示。现在的做法让恰好 10 条以内的回合完整发出，超出
  的部分在下一条消息时得到说明。README 会建议用 `/output-interval` 合并气泡、用 `/show-tools`
  减少工具卡，把回合控制在 10 条以内。
- **不做补发缓冲，不实现「继续」**。dsh-im 会把超出的分段留在内存里等用户说「继续」[S9]；
  这需要 backend 识别并截获一条 DSH 命令，违反合同 §15「除 `/set-window-here` 外不得实现任何
  DSH 命令语义」。本 backend 丢掉的输出就是丢了；用户再发消息（例如「继续」）时，核心和模型按
  普通输入处理。
- **实际额度小于 10 时**由 `'rejected'` 闸门兜底：被拒的那条 `send` 返回 `false`，之后的不再尝试，
  下一条消息时提示「微信拒绝了发送」。
- **闸门关闭期间核心的 `[发送失败] 消息未送达。`**（`src/events/send-actor.ts` 在 `send` 返回
  `false` 后补发）同样被闸门挡下，直接返回 `false`，不会到达平台。
- 没有正文、媒体和引用文字的消息（§3.2 第 7 步）不经过 `acceptFrom`，因此不重置 `replies`。平台侧这类消息很可能
  也会刷新额度（未确认），本 backend 不依赖这一点。

### 4.4 有限时间与失败返回

- **截止时间**：每次 `send` 从调用起有 60 秒（`SEND_DEADLINE_MS`），覆盖全部分段。每个 HTTP 请求
  另有 15 秒超时（`HTTP_SEND_TIMEOUT_MS`），取它与剩余时间的较小者；剩余时间不足时不再发下一段。
  所以网络不通时远早于 60 秒就返回 `false`。
- **放弃只有一种机制**：`launch` 为每次发送建一个 `AbortController`，登记进 `active`，并用
  `clock.sleep(60 秒)` 起一个到截止时间的计时。`stop()` 和计时到期做的都是 `controller.abort()`：
  中止让在途的 HTTP 请求真正停下，同时让 `launch` 返回的 promise 立刻以 `false` 结束，不依赖
  `fetch` 是否响应中止信号。`deliver` 在每段之前检查 `signal.aborted`，即使底层请求稍后才返回，
  也不会在已经报失败之后继续发后面的分段。计时器不阻止进程退出。
   操作结束（成功、失败或中止）时计时随即取消，不会留在事件循环里拖住进程退出。

  ```ts
  // send、回执、补发提示共用的外壳：登记控制器、起截止计时、中止时以 false 结束
  function launch(run: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    const controller = new AbortController()
    active.add(controller)
    void clock.sleep(SEND_DEADLINE_MS).then(() => controller.abort())   // 到截止时间：与 stop 一样中止
    return Promise.race([run(controller.signal), aborted(controller)])  // aborted()：信号中止时得到 false
      .finally(() => active.delete(controller))
  }

  function send(text) {
    if (!started || stopped || gate || pin === null || typeof text !== 'string') return Promise.resolve(false)
    const target = { userId: pin, contextToken }     // 输出点：目标与 token 一起快照（§4.1）
    const deadline = clock.now() + SEND_DEADLINE_MS
    return launch((signal) => deliver(text, target, deadline, signal))
  }
  ```

- **失败不抛、不重试**：`post`（§4.2）把失败分成三类处理，然后返回 `false`：

  | 失败 | 记日志 | 其它 |
  |---|---|---|
  | 业务码 `-2` | warn | 关闸 `'rejected'` |
  | 业务码 `-14` | warn，信息含重启与重新扫码的提示 | 关闸 `'stale'` |
  | 其它业务码、HTTP 非 2xx、网络错误、超时、中止、响应异常 | warn | 无 |

  不重试的理由：服务端不按 `client_id` 去重，请求已到达但响应丢失时重发会产生重复消息 [S5][S17]；
  核心在 `false` 之后会自行补一条 `[发送失败]`。

### 4.5 固定回执与补发提示

两者走同一个 `sendNotice(userId, text)`：闸门关闭或已停止时直接返回；否则用当时的目标与
token 组成 `target`，经 `launch` 不等待地调用一次 `post`（自己的 60 秒截止时间），失败只记 warn。

```ts
function sendNotice(userId, text) {
  if (stopped || gate) return
  const target = { userId, contextToken }            // 刚由 acceptFrom 更新
  const deadline = clock.now() + SEND_DEADLINE_MS
  void launch((signal) => post(target, text, deadline, signal))
}
```

- 回执文本 `[窗口] 已固定在此处。`，发到命令所在的私聊，带命令消息的 `context_token`。它不经过
  核心、不产生事件、没有 footer，不调用 `input`。
- 回执与 `send` 不串行，两者可能同时调用平台接口（README §4）；预算计数在派发前同步完成，不受
  并发影响。
- 回执与提示都占用 1 个回复名额；它们总在 `acceptFrom` 之后发出，这时预算刚刚清零。
- `stop()` 时在途的回执与提示被中止（§4.6）。

### 4.6 `stop`

```ts
async function stop() {
  if (stopped) return
  stopped = true
  started = false
  pollAbort.abort()                                  // 在途的 getupdates 立即结束，循环看到 stopped 后退出
  for (const controller of active) controller.abort()   // 在途 send 的 race 变为 false；回执与提示被放弃
  active.clear()
  if (startedBefore) {                               // start() 完成过（调过 notifystart）才调 notifystop
    await api.notifyStop({ baseUrl, token, timeoutMs: 3_000 }).catch((e) => warn(`notifystop 失败（${describe(e)}）`))
  }
}
```

`startedBefore` 是 `stop` 开头记下的「`start()` 是否完成过」；`start` 因 `-14` 抛错时它为假，
`index` 随后调用的 `stop` 不会去调 `notifystop`。`stop` 不等待循环退出：循环只会在下一个 `await` 点
看到 `stopped`，而 `handle` 是同步的，所以
`stop` 返回后不可能再调用 `input`。`imi_backend_stop` 先把模块变量清空再调用 `runtime.stop()`，
之后的 `send` 直接返回 `false`。`stop` 可重复调用。

## 5. 配置

### 5.1 读取的键

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `allowedUsers` | 可选 | `[]` | 允许使用 bot 的 ilink user id 列表。**为空时表示只允许扫码登录的那个微信号**（凭据里的 `ownerUserId`），不是「不限制」；理由见 §12 |

未知键与核心键（含 `markdown`）忽略。类型不对时 `imi_backend_start` 抛出带键名的错误，插件加载失败。
配置解析只做类型校验，不依赖凭据；`allowedUsers` 为空时的默认值要到解析完凭据后才能确定，
所以由 `createRuntime` 在拿到 `credentials` 后补上（§6.3）。

凭据不是配置键：它只通过环境变量传入（§5.2）。旧 profile 里残留的 `credentialsFile` 按未知键忽略。

### 5.2 凭据（环境变量）

由 `login/login.ts` 输出到终端、用户放进环境变量 `DSH_IMI_WECHAT_CREDENTIALS`、backend 在 `start` 时用
`parseCredentials` 解析。内容是单行 JSON，字段名与平台登录接口的响应一致：

```json
{"bot_token":"<bot_token>","ilink_bot_id":"<ilink_bot_id>","ilink_user_id":"<ilink_user_id>","baseurl":"https://<登录响应里的 baseurl>"}
```

`parseCredentials` 在 `start` 时解析并校验：变量未设置、不是 JSON、缺少 `bot_token`、`ilink_bot_id`、
`ilink_user_id` 之一，或 `baseurl` 不受信任（必须通过 `api.ts` 的 `isTrustedWeixinHost` 校验：
`weixin.qq.com`、`wechat.com` 或其子域名上的 HTTPS 地址，默认端口；可以省略）时抛错，插件加载失败。
错误信息只含变量名、原因和登录脚本的命令，从不含变量的值。backend 不读、不写任何凭据文件。
token 不进日志、不进任何事件；`api.ts` 的请求使用 `redirect: 'error'`，不会带着 token 跟随重定向。
解析规则的完整说明见 [`wechat-env-credentials.md`](wechat-env-credentials.md) §2。

### 5.3 游标（只在内存里）

游标是 `runtime` 闭包里的一个变量，初值为空串，每次响应后推进，不落盘；进程退出即丢失。重启后从空游标
开始拉取，服务端返回的积压消息按 §3.1 的规则丢弃。

### 5.4 写成常量、不做成配置的项

| 常量 | 值 | 说明 |
|---|---|---|
| `REPLY_BUDGET` | 10 | 每条用户消息之后的发送名额（实测值） |
| `TEXT_MAX` | 1800 | 分段上限（UTF-16 code unit） |
| `SEND_DEADLINE_MS` | 60 000 | 一次 `send`、一条回执或一条提示的总预算 |
| `HTTP_SEND_TIMEOUT_MS` | 15 000 | 单个 `sendmessage` 请求的超时 |
| `HTTP_SHORT_TIMEOUT_MS` | 10 000 | `notifystart`、登录取二维码请求的超时 |
| 长轮询超时 | 35 秒 | `getupdates` 与 `get_qrcode_status` 的 HTTP 超时 |
| 退避 | 1 秒起，上限 30 秒 | 轮询循环失败后的等待 |
| 出站缓存 | 200 条 | 引用 bot 消息时的文字来源 |
| 引用上限 | 1000 | 引用块截断长度 |
| `CHANNEL_VERSION` | `2.4.10/dsh-imi` | `base_info.channel_version`；`iLink-App-ClientVersion` 由同一常量的前三段算出 |
| `BOT_AGENT` | `dsh-imi` | `base_info.bot_agent` |
| 默认 API 地址 | `https://ilinkai.weixin.qq.com/` | 取二维码的固定入口，也是登录响应没有 `baseurl` 时的回退值 |
| `STARTUP_SKEW_MS` | 60 000 | 判断积压消息时允许的时钟偏差：创建时间早于启动时刻减去它的消息被丢弃 |

旧实现的 `stateFile`、`baseUrl`、`outboundQuote`、`longPollTimeoutMs`、`sendTimeoutMs` 都不再是配置
项：游标只在内存里，API 地址来自登录响应，其余没有必须可调的理由，一个稳妥的固定值就够。
更早的 `tokenFile`、以及后来的 `credentialsFile`，都随「凭据只通过环境变量传入」一起删除。

`CHANNEL_VERSION` 的前三段取 `openclaw-weixin` 当前的稳定版（调研时 `latest` 为 2.4.10 [S32]）。
服务端要求的最低版本未确认 [S20]；上游发布新的稳定版时在实现里同步这个常量。

## 6. 登录

登录是扫码：取二维码、在终端里渲染、轮询扫码状态（手机可能要求输入 PIN）、成功后得到
`bot_token` 等凭据。两份实现都没有刷新凭据的接口 [S12][S20]；遇到 `ret=-14` 时的恢复步骤见
下面第 7 步与 §9。

### 6.1 用户要做的步骤（README 按此写）

1. 在 dsh-imi 的安装目录运行 `node dist/backends/wechat/login/login.js`。可用 `--timeout <秒>` 指定整体超时
   （默认 300 秒）。脚本不写任何文件。
2. 用**bot 所有者本人**的微信扫描终端里的二维码。为他人绑定需要先做实名授权 [S20]，本脚本不支持。
3. 手机上确认登录；如果手机显示了数字 PIN，在终端里按提示输入。
4. 看到登录成功信息后，脚本会打印所有者的 user id、一行可直接粘贴到 profile 的 `allowedUsers` 配置，
   以及凭据：一段单行 JSON 和一行可直接粘贴执行的 `export DSH_IMI_WECHAT_CREDENTIALS='…'`，并提醒凭据
   等同于账号密钥、不要留在 shell 的历史记录里。凭据里含 token，所以 token 会打印到终端。
5. 把凭据用于启动：粘贴执行 `export` 行，或者把 JSON 放进启动命令
   `DSH_IMI_WECHAT_CREDENTIALS='…' dsh --profile <name>`。profile 的 `cordis.patch.yml` 里写
   `backend: wechat`，按需填写 `allowedUsers`；凭据不写在 YAML 里。
6. 给 bot 发一条私聊消息。日志出现 `accepted message from user <id>` 说明已经连上，收到回复说明
   链路正常。要让别人也能使用，让对方先给 bot 发一条消息，日志里会有
   `ignored message from user <id>: not in allowedUsers`，把这个 id 加进 `allowedUsers` 后重启。
7. 凭据出问题时（日志出现 `-14`，或启动失败并提示凭据无效）：**先重启 dsh**——`-14` 可能是
   暂时失效，重启时 backend 会重新做在线检查。仍然返回 `-14` 时重新执行第 1～5 步，用新的输出替换
   环境变量；登录脚本提示该账号已经绑定过、需要解绑时，先在微信侧解除绑定再扫码（入口位置来自用户
   报告，未确认 [S31]）。

### 6.2 `login/login.ts` 做什么

```sh
node dist/backends/wechat/login/login.js [--timeout <seconds>] [--help]
```

1. `POST /ilink/bot/get_bot_qrcode?bot_type=3`，请求体 `{ "local_token_list": [] }` [S20][S5]；
   把响应的 `qrcode_img_content` 用 `qrcode-terminal` 渲染到终端（`generate(content, { small: true })`）。
2. 循环 `GET /ilink/bot/get_qrcode_status?qrcode=<qrcode>`（35 秒长轮询），请求超时和网络错误都按
   `wait` 处理后继续 [S20]。按响应的 `status` 分支：

   | `status` | 处理 |
   |---|---|
   | `wait` | 继续轮询 |
   | `scaned` | 提示「已扫码，请在手机上确认」，清掉已输入的 PIN |
   | 包含 `need_verifycode` | 用 readline 读取 PIN（只接受数字，等待输入的时间计入整体超时）；非交互终端直接报错退出。下一次轮询追加 `&verify_code=<PIN>` |
   | `expired`、`verify_code_blocked` | 重新取二维码并渲染，最多刷新 3 次，超过则退出码 1 |
   | `scaned_but_redirect` | 后续轮询改用 `redirect_host`（必须是受信任域名上的 HTTPS 地址，否则退出码 1） |
   | `binded_redirect` | 平台不再签发新凭据 [S20]。以退出码 1 结束并提示：上一次登录得到的凭据还能用就继续用；不能用时先在微信侧解除绑定再重新运行（入口位置来自用户报告，未确认 [S31]）。脚本不再检查既有凭据是否有效——凭据在用户的环境变量里，是否有效由 dsh 启动时的在线检查（§3.1）告诉用户 |
   | `confirmed` | 输出 §6.1 第 4 步的信息与凭据（JSON 行、`export` 行、安全提醒），以 0 退出。`baseurl` 取响应里的值，没有时取轮询地址；JSON 里出现 `'` 时在 `export` 行里写成 `'\''` |
   | 其它 | 退出码 1，提示平台返回了无法识别的状态 |

3. 整体超时（默认 5 分钟）到期退出码 1；Ctrl+C 退出码 130。

`runLogin` 接受注入的 `api`、`stdout`、`stdin`、`readPin`、`renderQr`、`sleep`、`now`，测试用替身
驱动整个状态循环，不需要终端，也不访问网络。

### 6.3 backend 启动时怎样读取凭据

`imi_backend_start` 依次：校验 `context` → `parseBackendConfig(raw)`（类型校验，此时不需要
凭据）→ `parseCredentials(process.env.DSH_IMI_WECHAT_CREDENTIALS)` → `createRuntime({ config, credentials, … })`
（`allowedUsers` 为空时在这里补成 `[credentials.ownerUserId]`）→ `await start()`（§3.1，含在线的
`-14` 检查）。任何一步出错都抛出带原因的 `Error`，插件加载失败；环境变量只在 `imi_backend_start`
里读取，运行中不重新读取，重新登录后需要替换环境变量并重启 dsh。

## 7. 平台限制的应对

### 7.1 单条消息长度

没有官方数字：dsh-im 按 1800 个 UTF-16 单元分段，并在 CHANGELOG 里称超长回复会被平台拒绝或截断
[S5][S17]；openclaw-weixin 的出站适配器写的是 4000 [S24]；实测只有一条 30 466 字符被 `ret=-2`
拒绝的记录，作者同时说明不能证明原因 [S15]。

选 **1800**（UTF-16 code unit）：

- 它是有真机实现背书的值；4000 只是适配器里的一个声明，没有给出依据。
- 选大了的代价不对称：一段在 1800～4000 之间的消息若被平台拒绝，这段内容就丢了，而本 backend
  按约定不做重试，也没有「被拒后改小再发」的机制；更糟的是若平台用 `-2` 拒绝，还会被当成额度
  用完而关闸（§4.3）。选小了的代价只是气泡多一点。
- 气泡多一点意味着占用回复名额：7200 单元的回复按 1800 是 4 段、按 4000 是 2 段。这是已知代价；
  若将来有可靠来源确认更高的上限，改 `TEXT_MAX` 一个常量即可。

### 7.2 回复预算

机制见 §4.3、§4.4。用户看到的结果，以及 README 必须写明的建议与限制，统一写在 §10 第 2、3 条。

### 7.3 Markdown

协议只有纯文本：`sendmessage` 的文本就是 `text_item.text`，没有 Markdown 类型 [S5][S20]。微信
客户端会自行渲染一部分 Markdown（标题、列表、链接、表格、代码），但这不是协议保证，效果随
客户端版本变化 [S15][S23]。

**与核心 `markdown` 配置的关系**：`markdown` 的含义是「输出使用 markdown 模式」，它只改变核心
输出文本的形状（粗体写成 `**x**`、分隔用 `---`、段落间空行等）。backend 启动时会收到这个键，
但**不读取它**：无论它是真是假，backend 都把收到的文本按上面的流程原样分段发出。效果是：

| `markdown` | 核心输出的文本 | 用户在微信里看到的 |
|---|---|---|
| `false`（默认） | 纯文本 | 纯文本 |
| `true` | Markdown 源文 | 取决于客户端：可能渲染出粗体、代码块、表格，也可能只看到原始符号 |

README 建议：保持 `markdown: false`；想尝试渲染可以设为 `true`，但要知道它不是协议保证，且
分段可能把一个代码围栏切在两条气泡之间（分段模块不识别 Markdown，这是已知限制）。

**出站改写**：无论 `markdown` 是什么，每段文本里的半角 `<` 都改写成全角 `＜`（U+FF1C）。原因：
一位用户在微信 8.0.x 上实测，`<` 被当作标签起始，即使后面不是合法标签名（如 `<80%`），它到
行尾的内容都不显示；`&lt;` 会原样显示（微信不解析 HTML 实体），改成全角 `＜` 则正常 [S27]。
这只是单个用户的报告，没有其它来源证实或否定（§9）；仍然改写，是因为代价很低：这是有损
改写——代码里的 `<` 也会变成 `＜`——但不改写的风险是整行消失。README 写明这一点。只改写
`<`；`>` 没有报告过问题，不动。

## 8. 错误处理

尺度：记日志（只用 `logger.info` / `logger.warn`，核心的 `BackendLogger` 只有这两级）、返回
`false`、让插件加载失败；不自建重试框架或恢复机制。日志前缀 `[dsh-imi:backend:wechat]`，不打印
token、`context_token` 和消息正文。

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context` 缺 `logger` 或 `input` | `start` 抛错 | 插件加载失败 |
| 配置键类型错误 | `start` 抛错，信息含键名 | 插件加载失败 |
| 环境变量未设置、不是 JSON、缺字段、`baseurl` 不受信任 | `start` 抛错，信息含变量名与原因，并提示运行登录脚本；不含变量的值，不发出任何请求 | 插件加载失败 |
| `notifystart` 返回 `-14` | `start` 抛错，提示先重启 dsh、仍然失败再重新扫码并替换环境变量 | 插件加载失败 |
| `notifystart` 网络错误、超时、其它业务码 | 记 warn，继续启动，不重试 | 日志 |
| 轮询返回 `-14` | 记 warn（含重启、重新扫码并替换环境变量的提示），停止轮询，关闸 `'stale'` | 收不到回复；日志 |
| 轮询的其它失败 | 指数退避重试，每次记 warn | 日志，间隔不超过 30 秒 |
| 启动前到达的积压消息 | 丢弃，不进入 `handle`；每批记一条含条数的 info | 日志；README 说明需要重发 |
| 消息没有 `create_time_ms` | 照常处理；首次记 warn，之后不再记 | 日志 |
| 单条入站消息处理时抛异常 | 记 warn，继续处理同批其它消息 | 日志 |
| 非白名单用户的消息或命令 | 忽略，记 warn（含发送者 id） | 日志 |
| 群聊消息 | 忽略，首次记 info | 日志 |
| 固定窗口之外的私聊 | 静默忽略 | 无（README 约定） |
| `send`：闸门关闭 | 立即返回 `false`，不记日志（关闸时已记） | 预算或拒绝闸门：下一条消息时的提示；凭据失效：只有日志 |
| `send`：平台返回 `-2` | 返回 `false`，记 warn，关闸 | 同上 |
| `send`：平台返回 `-14` | 返回 `false`，记 warn，关闸 `'stale'` | 收不到回复；日志 |
| `send`：其它业务码、HTTP 错误、网络错误、超时 | 不重试，返回 `false`，记 warn | 聊天里的 `[发送失败] 消息未送达。`；日志 |
| `send`：请求不响应中止 | 60 秒内返回 `false` | 同上 |
| 回执或补发提示发送失败 | 只记 warn，不重试；窗口固定仍然生效 | 日志 |
| `stop` 时的在途 `send`、回执、提示 | `send` 返回 `false`；回执与提示放弃 | 无 |

## 9. 调研中「未确认」或互相矛盾的事项：取舍

| 事项 | 现状 | 本设计的取舍 | 出错时怎样知道 |
|---|---|---|---|
| `bot_token` 的有效时长 | 两份实现都没有写明（调研 §3.5） | 不假设；以 `-14` 为准，`start` 时在线检查一次，运行中由轮询兜底 | 加载失败 / 日志 |
| `-14` 的含义 | dsh-im 视为登录态失效、要求重新扫码；openclaw-weixin 暂停一小时后重试 [S12][S20]，说明它可能是暂时失效 | 视为凭据失效：停止轮询、关闸、不自动重试（§3.1）。恢复步骤是先重启 dsh（启动时重新做在线检查），仍返回 `-14` 再扫码并替换环境变量；扫码落到 `binded_redirect` 时提示解绑（§6.2） | warn 日志、加载失败、登录脚本的退出码与提示 |
| 回复预算的具体数字 | 约 10，另有 6 的记录 [S14] | 本地按 10 计数；更小时由 `-2` 闸门兜底 | 提示「微信拒绝了发送」 |
| 主动发送与回复是否分开计数 | 未确认；一个样本里共用 [S14] | 不区分，统一计数 | 同上 |
| `context_token` 的有效时长 | 15 小时与 24 小时两种说法 [S25][S29] | 不假设；被拒就关闸到下一条消息 | 提示「距离上一条消息太久」 |
| `ret: 0` 是否等于已送达 | 有 `ret:0` 但未送达的报告，维护者归因于风控 [S26][S31] | 无法检测，不处理；README 披露 | 无 |
| 风控的阈值与表现 | 没有公开规则 [S26] | 不处理；关闸避免在 `-2` 之后继续尝试 | README 披露 |
| 单条消息长度上限 | 1800 与 4000 并存 [S5][S24] | 1800（§7.1） | 不会出错 |
| 重启时空游标的行为 | 未确认；两份实现都持久化游标 | 游标只在内存里；服务端返回的积压消息按 `create_time_ms` 丢弃，只处理启动后到达的（留 60 秒时钟容差），规则见 `wechat-env-credentials.md` §4 | 日志里有「已丢弃 N 条启动前到达的消息」；用户需要重发 |
| 服务端是否在每条消息上带 `create_time_ms` | 协议类型表里有这个字段，但不保证服务端一定返回（`wechat-env-credentials.md` §4） | 没有时间戳的消息照常处理，首次记 warn | 日志 |
| 服务端对离线消息的保留时长 | 未确认 | 不假设；启动前到达的一律丢弃 | 无 |
| `getupdates` 是否投递群消息、有无 @ 字段 | 未确认 [S30] | 带 `group_id` 即忽略 | info 日志（首次） |
| `sendmessage` 成功响应是否带 `message_id` | 用户报告不一致 [S31] | 有则建出站缓存；没有则引用 bot 消息时省略引用块 | 引用块缺失 |
| `notifystart` 是否对失效凭据返回 `-14` | 未确认 | `start` 时 `-14` 即失败；其它失败放行，轮询兜底 | 加载失败或日志 |
| `notifystart` 失败后，消息轮询是否照常投递 | 未确认 | 不重试 `notifystart`，照常开始轮询；README 提示此时重启 dsh（§10 第 4 条） | 日志；收不到回复 |
| 半角 `<` 是否会吞掉整行 | 只有一位用户的实测报告 [S27]，没有其它来源证实或否定 | 仍然改写 `<`：改写的代价低，不改写的风险是整行消失 | 无法检测；README 披露 |
| 二维码的有效时长 | 用户报告 120 秒 [S31] | 只认服务端的 `expired`，自动刷新最多 3 次 | 登录脚本退出码 1 |
| `binded_redirect` 的触发条件与后果 | 用户报告可能无法重新绑定 [S31] | 以退出码 1 结束并提示：旧凭据还能用就继续用，否则先去微信侧解绑（§6.2） | 登录脚本退出码 1 |
| 实名授权与 PIN 是否必须 | 流程在变化 [S22] | 支持 PIN；不支持实名，要求用所有者本人微信扫码 | 登录脚本的提示 |
| 服务端要求的最低 `channel_version` | 未确认 [S20] | 用 `openclaw-weixin` 当前稳定版 2.4.10 [S32] | 表现为业务码被拒，记 warn |
| 语音转写是否一定有文字 | 有新格式下为空的报告 [S31] | 为空按「没有正文」处理 | 没有媒体和引用文字时不调用 `input` |
| 国际环境下的登录重定向域名 | 需要信任 `wechat.com` [S17][S5] | 受信任域名包含 `wechat.com` 及其子域名 | 重定向到其它域名时登录失败 |

（表中「调研 §x.y」指 `docs/research/wechat.md` 的小节；来源编号沿用该文的 [S#]。）

## 10. 用户文档必须向用户披露的风险

`backends/wechat/README.md` 的「限制与安全注意事项」「回复预算」「Markdown 渲染」各节必须写明下面
各条。其中三条必须单独、明确地写出：`allowedUsers` 为空时仅扫码者可用（第 12 条），群聊消息会被
忽略（第 7 条），凭据失效时的恢复步骤（第 4 条）。

1. **没有官方文档**：iLink 接口没有腾讯公开发布的开发者文档。本 backend 基于开源实现和用户
   实测；接口字段、额度、时效都可能不经通知地变化，变化后可能需要升级 dsh-imi。
2. **回复有上限**：一条消息之后最多回复约 10 条（实测值，没有官方数字），含 dsh-imi 自己发出的
   回执与提示；之后的输出不会发出，直到用户再发一条消息，届时会先收到一条说明。建议用
   `/output-interval` 合并气泡、用 `/show-tools` 减少工具卡，把一个回合控制在 10 条以内。额度
   无法自行提升，靠心跳续期已被上游明确否定 [S14][S18]。
3. **主动发送可能失败**：长时间没有互动后，后台任务结果、延迟通知这类消息可能被微信拒绝，
   用户不会收到，核心的「发送失败」提示也发不出去；用户要到下一条消息时才看到说明，只有日志
   能说明原因。
4. **凭据可能失效，以及恢复步骤**：bot 停止收发、日志里出现 `-14` 的 warn 时，**先重启 dsh**
   ——`-14` 可能是暂时失效，重启时 backend 会重新做在线检查。仍然返回 `-14` 时重新运行登录
    脚本，用新的输出替换环境变量，再重启 dsh。登录脚本提示「该微信账号已经绑定过，微信不再签发
    新的凭据」时，先在微信侧解除绑定再扫码；解绑入口的位置来自用户报告，未经确认 [S31]。有用户
    报告凭据丢失后无法重新绑定 [S31]，请妥善保管登录脚本输出的凭据。凭据能用多久没有说明。
    启动日志里有 `notifystart` 失败的 warn、之后却长
   时间收不到消息时，也重启 dsh。
5. **`ret: 0` 不等于已送达**：有消息被微信静默丢弃的报告，维护者归因于风控 [S26][S31]；本 backend
   无法检测。
6. **账号风险没有官方说明**：调研没有找到关于把个人微信号用作 bot 是否违反微信规则的官方说明；
   实名、PIN 等绑定要求还在变化 [S22]。是否使用由用户自行评估。
7. **只支持私聊**：群聊消息会被忽略，不回复也不提示；图片、文件进入核心（§13），视频只留一行 `[视频]` 占位；语音
   依赖微信的转写结果。
8. **单条长度按 1800 分段**：上限没有官方数字；长回复会拆成多条，占用回复名额。
9. **Markdown 不可控**：协议只有纯文本，是否渲染由微信客户端决定；`markdown: true` 不保证效果。
    建议保持 `false`。
10. **`<` 会被改写成 `＜`**：所有出站文本里的半角 `<` 都变成全角，代码也不例外。依据是一位用户
    的实测报告（不改写时微信会吞掉整行）；这是有损改写。
11. **离线期间的消息不会得到回复，需要重发**：dsh 不在线时收到的消息在重启后被丢弃。判断时留了
    60 秒的时钟容差，所以启动前 60 秒内到达的消息也会被处理；重启后窗口回到未固定状态，下一条
    有效消息会决定窗口位置。服务端对离线消息保留多久没有说明。
12. **安全**：凭据就是环境变量 `DSH_IMI_WECHAT_CREDENTIALS` 的值，含 `bot_token`，等同于账号密钥；
    登录脚本输出的 `export` 命令不要留在 shell 的历史记录里，环境变量会被 dsh 启动的子进程继承。
    多个账号各用一份环境变量值启动各自的 dsh 进程，可以共用同一个 profile。
    **`allowedUsers` 为空时，只有
    扫码登录的那个微信号可以使用 bot**；要让别人使用，把对方的 user id 加进名单。
    `/set-window-here` 同样受白名单约束。
13. **不要用同一份凭据同时运行两个 dsh 进程**：两个进程会各自长轮询，同一条消息可能被两边
    都处理，回复名额也被两边分摊。上游一起故障的时间线里出现过两个轮询者并存的情况
    [S14][S31]。

## 11. 测试计划

全部用 `node:test` + `node:assert/strict`，不访问真实平台。替身与注入点：

- **`tests/helpers.ts`**：`createFakeApi()` 形如 `{ getUpdates, sendText, notifyStart, notifyStop }`，
  由 `createRuntime` 的 `api` 参数注入。`getUpdates` 记录收到的游标，队列里有批次就立即返回，
  否则挂起，测试用 `push(batch)` 放行，`signal` 中止时抛 `aborted`；`sendText` 记录
  `{ toUserId, text, contextToken }`，按脚本成功（可带 `messageId`）、抛 `rejected(-2)`、
  抛 `rejected(-14)`、抛 `network`、抛 `timeout`、或挂起（直到被中止）；`notifyStart` /
   `notifyStop` 可脚本化为成功、返回 `-14`（仅 `notifyStart`）或抛错。另有 `createClock()`（`now`、`sleep`、`advance`）、
  `silentLogger()`（收集日志）、构造消息的 `userMessage({ from, text, contextToken, ... })`，
  以及把凭据 JSON 解析成 `Credentials` 的 `credentialsJson()` / `createTestRuntime()`。构造的消息默认带
  `create_time_ms`（等于虚拟时钟的起点）。
- **`createRuntime` 的 `clock`**：默认真实时钟。测试注入虚拟时钟，`sleep(ms)` 在测试调用
  `advance(ms)` 之后才 resolve，用来触发退避、1 秒防空转和 60 秒截止时间。
- **`createIlinkApi({ fetchImpl })`**：`api.test.ts` 用脚本化的 `fetchImpl` 检查请求形状与错误归一化。

对应 `backends/README.md` §6：

| §6 条目 | 用例 | 替身 |
|---|---|---|
| 入站过滤 | 私聊文本进 `input`；只有语音转写时以转写为正文；文字加附件只取文字；纯图片、纯文件进；转写为空且没有媒体和引用文字的语音不进；`message_type === 2` 不进；`from_user_id` 等于 `botId` 不进；非白名单用户不进且记 warn；带 `group_id` 不进且首次记 info；一批乱序消息按 `seq` 排序后依次各调用一次 `input`，且在任何 `await` 之前完成；正文只有空白、没有媒体、引用也没有文字不进；只回复不说话而被引用消息有文字 → `input([], [text 引用])` | fake api 推送构造的消息 |
| 引用拼装 | `ref_msg.message_item.text_item.text` 得到 `> 引用\n正文`；语音转写与 `title` 作为后备；都没有时没有引用块；引用里有 `@` 原样保留；超过 1000 单元被截断且不切代理对；引用 bot 自己的消息且只带 `msg_id` 时从出站缓存取到文字 | 同上 |
| 窗口固定 | 首条有效消息后 `send` 发往该用户；固定后其它白名单用户的普通消息不进 `input`、也不改变 `send` 的目标；`/set-window-here` 在另一个私聊重新固定并把回执发到新窗口，之后的 `send` 发往新窗口；带参数的 `/set-window-here now` 进 `input`；引用回复时的命令也算；同一窗口重复执行也回执；非白名单用户的命令被忽略；在途 `send` 期间用命令重新固定：旧目标收到剩余分段，且这些分段带的是旧用户的 `context_token`，新目标收到之后的 `send` | fake api + 检查 `sendText` 的目标与 token |
| 回执 | 文本为 `[窗口] 已固定在此处。`，目标与 `context_token` 来自命令消息；`sendText` 失败只记 warn，之后的 `send` 仍发往新窗口；回执不调用 `input`；`stop` 时在途回执被放弃；回执占 1 个回复名额 | `sendText` 返回失败或挂起 |
| 发送 | 两条逻辑消息按调用顺序发出；5400 字符的消息分成 3 段、顺序不变、把 `＜` 还原后 `join('')` 等于原文、每段不超过 1800；`a < b` 发出的是 `a ＜ b`；没有输出点、未 `start`、已 `stop` 时返回 `false`；`send(42)` 返回 `false`；`send('')` 返回 `true` 且不调用平台；业务码非 0、HTTP 错误、网络错误、超时都返回 `false` 且不抛；请求不响应中止时，虚拟时钟推进 60 秒后 `send` 返回 `false`，替身看到的 `signal` 已中止 | fake api、虚拟时钟 |
| 回复预算 | 一条用户消息后第 11 次 `send` 返回 `false` 且平台没有被调用第 11 次；多段消息在第 10 段之后停止；用户再发消息后恢复，并且先收到预算提示；平台返回 `-2` 后后续 `send` 返回 `false`，用户再发消息后先收到拒绝提示；`send` 遇到 `-14` 时记 warn、关闸并返回 `false`，之后的 `send` 不再调用平台 | fake api、虚拟时钟 |
| `stop` | `stop` 后推送的消息不再调用 `input`；挂起的 `sendText` 在 `stop` 后立即以 `false` 结束；`notifystop` 失败只记 warn；`imi_backend_stop` 在未 `start` 时是无操作 | 挂起的 `sendText` |
| `send` 不调用 `input` | 在 `await send()` 期间置标志，断言 `input` 从未在标志置位期间被调用 | `input` spy |

另外覆盖本设计特有的行为：

- `index.test.ts`：只导出三个合同函数；缺 `logger` / `input` 抛错；环境变量未设置或内容无效、配置键
  错误时 `start` 抛错且不发出任何请求；源码检查：`src/*.ts` 与 `login/*.ts` 不引用 `node:fs`，不出现
  `.dsh-imi`、`credentialsFile`、`cursorFile`。替换 `globalThis.fetch` 后跑通完整路径（`createIlinkApi()` 在调用时
  才读取全局 `fetch`）：`start` 成功后轮询、`input`、`send` 都可用；运行中重复 `start` 抛「already
  started」；`stop` 之后 `send` 返回 `false`，且再次 `start` 可以成功（模块变量已清空）；`start`
  失败（`notifystart` 返回 `-14`）后 `send` 返回 `false`、不轮询、不调 `notifystop`，修正后再次
  `start` 成功。
- `config.test.ts`：`allowedUsers` 的校验、去空白、去重；未知键（含已删除的 `credentialsFile`）被忽略；
  类型错误抛出含键名的错误。`parseCredentials`：登录脚本的 JSON 解析成冻结的 `Credentials`；字段去空白、
  `baseurl` 可省略并被规范化；未设置或空白、非 JSON、缺字段、`baseurl` 不受信任时抛错，信息含变量名
  而不含值。
- `api.test.ts`：请求路径与方法；请求头含 `Authorization: Bearer`、`AuthorizationType`、
  `X-WECHAT-UIN`（base64）、`iLink-App-Id`、`iLink-App-ClientVersion`（2.4.10 对应 132106）、
  `base_info`；登录的两个请求不带 `Authorization`；`getupdates`
  超时返回空结果；`ret` 与 `errcode` 归一化到 `IlinkError.code` / `providerCode`；非 JSON、网络
  错误、超时、中止都抛 `IlinkError`；所有错误信息不含 token 与 `context_token`；`baseurl` 不是
  受信任域名时抛错。
- `text.test.ts`：`extractBody` 的四种来源；`quoteBlock` 的截断与空引用；`isWindowCommand` 对带参数、
  多行、前后空白、大小写不同的输入；`escapeAngleBrackets`。
- `runtime` 的启动与轮询：`notifystart` 返回 `-14` 时 `start` 抛错；网络错误时 `start` 成功；轮询
  失败按 1 秒、2 秒、4 秒……（上限 30 秒）退避且每次记 warn；轮询返回 `-14` 后停止，不再调用
  `getUpdates`，并关闸——之后的 `send` 返回 `false` 且不调用平台；`allowedUsers` 为空时只接受
  `ownerUserId` 的消息；游标随响应在内存里前进，处理消息发生在游标推进之后，每个实例都从空游标开始；
  服务端立刻返回空结果时等待 1 秒再轮询。
- 积压消息与环境变量（`wechat-env-credentials.md` §6）：启动前 60 秒以前创建的消息被丢弃，每批记一条
  含条数的 info，启动前 30 秒的和启动后的照常处理；被丢弃的消息不固定窗口、不记 `allowedUsers` 的
  warn、不占回复名额；没有 `create_time_ms` 的消息照常处理并只记一次 warn；用两份不同的环境变量值
  构造的两个实例各自使用自己的凭据、游标和窗口。
- 进程退出：用真实时钟在子进程里跑完「启动 → 发送成功 → 停止」，进程立即退出（没有遗留的 60 秒
  截止计时器）。
- 回执发送失败只记 warn，之后的 `send` 仍发往新窗口；`-14` 关闸后用户再发消息或执行
  `/set-window-here`，闸门保持关闭，不发提示、回执或回复。
- `login.test.ts`：`wait` → `scaned` → `confirmed` 的主路径输出 JSON 行和 `export` 行，JSON 能被
  `parseCredentials` 解析，值里的 `'` 被转义；在子进程里运行真实的 `login.js`（预加载脚本替换
  `fetch`），`HOME` 与工作目录运行后仍为空；
  `need_verifycode` 时读取 PIN 并在下一次轮询带上 `verify_code`；非交互终端遇到 PIN 报错；
  `expired` 刷新二维码、超过 3 次退出；`scaned_but_redirect` 切换轮询地址、不受信任的地址报错；
  `binded_redirect`：退出码 1 并提示解绑，不调用 `notifyStart`；轮询超时按 `wait` 继续；整体超时退出。

真机验证（需要微信扫码、可能的 PIN，不纳入 `node --test`）：扫码登录、PIN、私聊收发、引用
bot 的消息、长回复分段、超过 10 条后的提示、`/set-window-here`、凭据失效后的 `-14`。

## 12. 与 `backends/README.md` 或合同不一致的地方

1. **`allowedUsers` 为空表示「只允许所有者」，不是「不限制」。** 合同 §5 的默认规则是空即不限制，
   但允许该 backend 的文档另有说明；本 backend 的 README 另有说明（留空时只有扫码登录的那个人
   可以使用）。微信个人号 bot 的使用场景是「扫码的人自己用」，而能给这个账号发消息的人不一定只有所有者
   （dsh-im 在未配置访问策略时同样只接受所有者 [S6]）。不限制时，任何能给 bot 发消息的人都能驱动
   它、也能用 `/set-window-here` 抢走窗口。要放开给其他人，把对方的 user id 列进 `allowedUsers`
   即可；本 backend 不提供「允许所有人」的写法。
2. **`allowedUsers` 按 ilink user id 匹配。** 合同 §5 规定非空时按该 backend 文档定义的用户标识
   匹配，本 backend 定义的标识是 iLink 的 user id（形如 `…@im.wechat` [S19]），与合同一致；
   iLink 没有 username 的概念。README 写明怎样拿到 id（§6.1）。
3. **遇到 `-14` 不自动重试。** 合同 §4 把「认证失败重试」列为 backend 的职责。`-14` 的含义没有
   确认：dsh-im 要求重新扫码，openclaw-weixin 暂停一小时后重试 [S12][S20]。本 backend 停止轮询
   并关闸，不自己重试：两份实现都没有刷新凭据的接口，用同一个 token 继续请求没有已知的收益，
   还可能触发风控 [S26]。重试交给用户：重启 dsh 时 `start` 会重新做在线检查，仍然返回 `-14`
   再扫码（§6.1 第 7 步）。
4. **群聊与 `@` 不支持。** 合同 §5 的两类入站里，本 backend 只实现「私聊 bot」；「群里真正 @bot」
   没有可实现的结构化字段（§3.3）。

除以上四处外，其余都与 README 和合同一致。与旧实现相比：去掉了五个配置键（§5.4），
不再做消息去重（§3.2），新增回复预算闸门（§4.3）、`<` 改写（§7.3）和引用 bot
消息时的出站缓存（§3.5）；旧实现里回执与 `send` 共用的内部串行链不再需要——README §4 明确回执
不与在途的 `send` 串行。

## 13. 媒体与引用设计（2026-12-20 追加）

> 状态：**已实现**（2026-12-20）。lead 已定的列在 §13.1（含 §13.10 四个点的拍板结果）；实现与下文伪码的偏离记在 §13.12。事实依据是
> [研究 §9](../research/wechat.md#9-媒体与引用ilink-事实与参考2026-12-20-补查)（下文 `[S34]`–`[S41]` 沿用该文编号；
> `[S5]`–`[S31]` 沿用研究 §7 的编号）。合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；
> 总设计 [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与
> [qq §12](../../qq/docs/design/qq.md#12-媒体与引用设计2026-12-20-追加)、
> [feishu §13](../../feishu/docs/design/feishu.md#13-媒体与引用设计2026-12-20-追加)、
> [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加) 对齐，便于对照；
> 本节只写 wechat 特有的部分，§0～§12 描述的文字收发行为不变。

### 13.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**；入站 `item_list` 按出现顺序映射：`image_item`（type 2）→ CDN 下载（AES-128-ECB 解密）→
   `{ type:'image', data }`（整读——解密本就需要整块；mime 由核心按字节魔数嗅探，backend 不填 `mediaType`）；`file_item`（type 4）→
   下载流 → **流式解密**（`async function*`，逐 chunk `decipher.update`，末尾 `final`）→ `context.stage(name, stream)` → `{ type:'file', path, name }`；
   `video_item`（type 5）→ 留一行 `[视频]` 占位、不下载（拍板点 1，与 qq 一致）；语音转写文字照现状（`voice_item.text` 当正文）。
2. **引用**：iLink 有引用（`ref_msg`），沿用现有取被引用内容的方式（§3.5），**quote 只带文字**——被引用消息的媒体不按 `ref_msg` 里的
   `media` 下载（拍板点 6：两份参考实现都不走这条路，不可靠；§13.5）。
3. **出站**：image / file 走 iLink 的 `getuploadurl` → CDN 上传（AES-128-ECB 整块加密 → **整读例外**，受本 backend 自设上限约束，§13.6）
   → `sendmessage` 单 item；文字照常；**无 caption 合并**；失败原位占位继续、返回 `true`。CDN 上传**不重试**（AGENTS.md）。
4. **过滤**（白名单 / 私聊判定 / 窗口 / `/set-window-here` 识别）全部通过后再下载。
5. **预算与上限**（拍板点 3 / 4）：`UPLOAD_TIMEOUT_MS = 300 s` / 部件、`MEDIA_BUDGET_MS = 120 s` / 部件、`DOWNLOAD_TIMEOUT_MS = 60 s` / 媒体；
   `UPLOAD_MAX_BYTES = 100 MiB`（整读上限）、`DOWNLOAD_FILE_MAX_BYTES = 200 MiB`。`getuploadurl` / CDN POST 不占回复名额，只有 `sendmessage` 计。
6. **不做**：视频、语音发送、重试、断点、清理。

### 13.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/text.ts` | 新增纯函数 `mediaRefs(items)`、`parseAesKey(hex, base64)`、`cdnDownloadUrl(media)`、`trustedCdnUrl(url, kind)` 与常量 `CDN_HOST` / `CDN_BASE_URL`（放这里而不是 `api.ts`：`api.ts` 已 import `text.ts`，反过来会成环）；`quoteText` / `extractBody` 不变 |
| `src/crypto.ts`（新） | 纯函数：`aesEcbPaddedSize`、`aesEcbEncrypt`、`decryptEcb`、`decryptStream`（`async function*`）、`md5Hex`、`randomAesKey`、`randomFileKey` |
| `src/api.ts` | `IlinkApi` 新增 `getUploadUrl`、`uploadCdn`、`sendMedia`；抽出 `fetchBounded`（超时 / 中止 / 错误归一，盖住响应头与 body），`requestJson` 与裸字节 POST 的 `postOctets` 共用；`sendText` / `sendMedia` 共用 `sendItems`；`uploadCdn` 入口再过一次 `trustedCdnUrl(url, 'upload')` |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`RuntimeDeps` 多 `stage`、`fetch?`（入站下载用，缺省 `globalThis.fetch`）；`handle` 改为 async 并由到达序 Promise 链驱动（§13.4）；`deliver` 泛化为逐部件（§13.6）；新增 `bubbleOf` / `pushText` / `load` / `sendMedia` / `deliverText` / `closeGateOn` / `deadlineOf`；`stop()` 中止在途下载与上传；新增常量（下表） |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 从 context 取出，缺失已在 start 抛错）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import |
| `backends/shared/src/bubble.ts` | 不变（`mediaPlaceholder(part)` 已导出，`bubble.ts:15-17`） |
| `src/config.ts`、`login/login.ts` | 不变 |

类型（`text.ts`）：

```ts
/** 一条消息里需要下载的媒体：来自 item_list 的 image_item / file_item，按出现顺序。 */
export interface DownloadableRef {
  kind: 'image' | 'file'
  /** 解析好的 16 字节 AES 密钥；null = 平台没给可用密钥，按下载失败处理。 */
  aesKey: Uint8Array | null
  /** 下载地址：full_url（校验过）或由 encrypt_query_param 拼出的 CDN 地址；null = 两者都没有。 */
  url: string | null
  name?: string              // file_item.file_name；图片没有有意义的名字
  size?: number              // file_item.len（明文字节数）；图片不取 mid_size（它是密文长度）
}
/** 视频项（type 5）：不下载，只在气泡里留一行 `[视频]`（拍板点 1）。 */
export interface VideoRef { kind: 'video' }
export type MediaRef = DownloadableRef | VideoRef
/** item_list → MediaRef[]：type 2 → image，type 4 → file，type 5 → video；其它类型跳过。 */
export function mediaRefs(items: unknown): MediaRef[]
```

类型（`api.ts`）：

```ts
// IlinkApi 新增（md5 与加密在 runtime 用 crypto.ts 算，api 只做传输）
getUploadUrl(input: { baseUrl; token; toUserId; mediaType: 1 | 3; rawSize; rawFileMd5; aesKey: Uint8Array; fileKey; signal; timeoutMs }): Promise<{ uploadUrl: URL }>
      // 校验 upload_full_url / 拼 upload_param，统一返回可信 URL
uploadCdn(input: { url: URL; bytes: Uint8Array; signal: AbortSignal; timeoutMs: number }): Promise<{ downloadParam: string }>
sendMedia(input: { baseUrl; token; toUserId; item: MediaItem; contextToken?; signal; timeoutMs }): Promise<{ messageId?: string }>
```

`createRuntime` 的参数多两个注入（`import type { StageFn } from '../../../src/backends.js'`）：`stage: StageFn`、`fetch?: (url: string, init?: RequestInit) => Promise<Response>`
（缺省 `globalThis.fetch`，只用于入站 CDN 下载）；另有 `downloadTimeoutMs?` / `uploadTimeoutMs?` / `mediaBudgetMs?` 三个可选测试缝，缺省即下表常量（不进配置）。

新增常量（`runtime.ts` / `api.ts`，与 §5.4 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `CDN_HOST` | `novac2c.cdn.weixin.qq.com` | 下载 / 上传唯一信任的 host（研究 §9.2 / §9.3）；`full_url` 与 `upload_full_url` 必须落在这里 |
| `CDN_BASE_URL` | `https://novac2c.cdn.weixin.qq.com/c2c` | 没有 `full_url` / `upload_full_url` 时拼 `/download`、`/upload` |
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 单个入站媒体「响应头 + 正文流」的总上界（与 telegram / feishu 一致） |
| `UPLOAD_TIMEOUT_MS` | 300 000 | 单个出站媒体部件「`getuploadurl` + CDN POST + `sendmessage`」的上界（CDN 上传 dsh-im 取空闲 60 s；qq 取 300 s，这里对齐 qq，拍板点 3）。单媒体气泡下不生效（总预算 60 + 120 = 180 s < 300 s）；多媒体气泡的首个部件会触及它，`Math.min` 取 deadline；作为文档化上界保留（拍板点 4） |
| `MEDIA_BUDGET_MS` | 120 000 | 每个媒体部件给本次 `send` 追加的截止时间（§13.6，拍板点 3） |
| `UPLOAD_MAX_BYTES` | 100 MiB | **整读上限**（backends/README §5.2 整读例外）：`stat.size` 超过即占位、不发请求；数字取 openclaw 入站自设的同值（研究 §9.2 / §9.3），不是平台承诺 |
| `DOWNLOAD_FILE_MAX_BYTES` | 200 MiB | 入站文件本地预检：`file_item.len` 超过即占位、不下载（拍板点 2 的附带项；流式解密下内存有界，这个上限只防磁盘 / 时间） |

### 13.3 入站：消息形状 → 气泡

`handle` 的第 1～6 步不变（§3.2：bot 自己 / 发送者 / 群聊 / 白名单 / `/set-window-here` / 窗口）；第 7 步「正文为空则忽略」改为
「正文为空**且没有媒体、引用也没有文字**才忽略」（转写已是 `body` 的一部分）；只回复不说话而被引用消息有文字时正文为空，
照常 `input([], quote)`，所以引用文字提到第 7 步之前算；之后交给到达序链（§13.4）。

```ts
const body = extractBody(message)              // 不变：文字项按序换行连接；没有则取第一条语音转写
const media = mediaRefs(message.item_list)
const quote = quoteText(message, sentTexts)      // 只文字（拍板点 6）；判空之前先算
if (body.trim() === '' && media.length === 0 && quote === '') return   // 纯视频、纯表情、空消息、引用也没有文字：忽略（拍板点 1）
// 第 8 步：acceptFrom / flushPendingNotice 不变
```

`mediaRefs(items)` 逐项、按 `item_list` 顺序：

| item | → `MediaRef` |
|---|---|
| `type === 2` 且有 `image_item` | `{ kind:'image', aesKey: parseAesKey(image_item.aeskey, image_item.media?.aes_key), url: cdnDownloadUrl(image_item.media) }` |
| `type === 4` 且有 `file_item` | `{ kind:'file', aesKey: parseAesKey(file_item.media?.aes_key), url: cdnDownloadUrl(file_item.media), name: file_name ?? 'file', size: Number(len) }` |
| `type === 5` | `{ kind: 'video' }`——不下载，气泡里一行 `[视频]`（拍板点 1） |
| `type === 1` / `3` / `11` / `12` / 其它 | 跳过（文字与转写已进 `body`） |
| `image_item` / `file_item` 没有 `media`、或既无 `encrypt_query_param` 也无 `full_url` | 仍产出一个 `MediaRef` 但 `url: null`——留给下载阶段按失败占位（用户看得到「这里有个附件但没拿到」） |

`parseAesKey(hex?, base64?)`（研究 §9.2）：`hex` 是 32 位 hex → `Buffer.from(hex, 'hex')`；否则 `base64` 严格解码（长度 % 4 === 0、字符集校验）→
16 字节直接用；32 字节且全是 ASCII hex → 再 `from(…, 'hex')`；其它 → `null`。
`cdnDownloadUrl(media)`：有 `full_url` → `trustedCdnUrl(full_url, 'download')`（`https` + host 恰为 `CDN_HOST` + 端口空或 443 + path 以 `/c2c/` 开头 + 无 userinfo，
通过后清掉 `hash`；不通过 → `null`）；否则有 `encrypt_query_param` → `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(param)}`；否则 `null`。

**文字在前、媒体在后**：iLink 的 `item_list` 虽然有序，但一条消息里文字与媒体真正交错的情况没有来源证实（微信客户端把「文字 + 图」发成一条还是多条**未查到**）；
dsh-im / openclaw 都把文字与媒体分开处理。按「`body` 在前、`media` 按 `item_list` 顺序在后」组装气泡，理由与 telegram / qq 相同：
`bubble[0]` 是 text 才能让 `/pending add 看看这个` + 图走 `/pending` 的投递路径（media.md §4.5），也让 `/status` + 图得到明确的
`[错误] 命令不接受附件。`。

| 消息形状 | `body` | `media` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `text` | `[]` | `[text]` | 与今天相同 |
| 私聊纯图片 | `''` | `[image]` | `[image]` | 纯图片是有效输入（合同 §5）；也是一次有效输入，固定窗口 |
| 字 + 图 | 字 | `[image]` | `[text, image]` | 文字在前（见上） |
| 纯文件 | `''` | `[file]` | `[file]`（`path` 来自 `stage`，`name` 来自 `file_name`） | |
| 图 + 文件 | `''` | `[image, file]` | `[image, file]` | 按 `item_list` 顺序；各自下载，一个失败只占位该个 |
| 语音有转写 | 转写 | `[]` | `[text(转写)]` | 与今天相同（`extractBody`） |
| 语音 + 字 | 字 | `[]` | `[text]` | 转写不进气泡（今天也是只取文字项；语音本身不下载） |
| 视频（type 5） | `''` | `[video]` | `[text('[视频]')]` | 拍板点 1：留一行占位、不下载；是有效输入，固定窗口 |
| 视频 + 字 | 字 | `[video]` | `[text('字\n[视频]')]` | 同上，占位与相邻文字合并 |
| 图片下载失败 / `aesKey: null` / `url: null` | 字 | `[image]` | `[text('字\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`pushText`）；原因只进日志 |
| 文件 `len > 200 MiB` | `''` | `[file]` | `[text('[文件 <name>: 平台不支持下载]')]` | 预检，不下载 |
| 文字恰为 `/set-window-here`（可带图） | `/set-window-here` | — | 不调 `input` | §3.6 同步段截获，媒体不下载 |
| 引用一张图 +「这是什么」 | 字 | `[]` | `input([text], quote)` | §13.5：quote 只有被引用的文字（`title` 等），图片不下载 |

### 13.4 入站：到达序链与下载 / 解密 / stage

**到达序 Promise 链。** 今天 `runLoop` 用同步 `for` 逐条调 `handle`（`runtime.ts:278-296`），一批消息在同一个同步段里处理完。下载是异步的，
合同 §2 要求「异步处理仍按到达序调用 `input`」，所以改为 telegram / feishu / qq 同款的链：

```ts
let inboundTail: Promise<void> = Promise.resolve()       // createRuntime 体内建一次
const inboundAbort = new AbortController()                // stop() 时 abort
…
for (const message of orderMessages(batch.msgs)) {
  if (stopped) return
  if (isBacklog(message)) { dropped += 1; continue }      // 启动前到达的：照旧丢弃（wechat-env-credentials.md §4）
  inboundTail = inboundTail
    .then(() => handle(message))
    .catch((error) => log('warn', `处理入站消息失败（${describeError(error)}）`))
}
```

轮询循环本身不等链（继续 `getUpdates`、推进游标）；链保证一条处理完（含下载、解密、`stage`、`input`）才处理下一条。代价是 media.md §2.1
已接受的：一个大文件的下载会推迟同一 backend 之后的输入（含 `/set-window-here` 与它的回执）。

**`handle`（async）**，第 1～8 步与 §3.2 / §3.6 完全相同且保持同步（在第一个 `await` 之前完成，所以过滤顺序、窗口固定、预算重置都不变）：

```ts
async function handle(message: unknown): Promise<void> {
  if (stopped || !isRecord(message)) return
  // 1. message_type === 2   2. from / botId   3. group_id   4. allowedUsers      —— 与 §3.2 相同
  const body = extractBody(message)
  if (isWindowCommand(body)) { /* 5. 截获：acceptFrom + flushPendingNotice + sendNotice */ return }
  if (pin !== null && pin !== from) return                                  // 6. 其它聊天静默忽略
  const media = mediaRefs(message.item_list)
  const quote = quoteText(message, sentTexts)                       // 只文字（拍板点 6）；判空之前先算
  if (body.trim() === '' && media.length === 0 && quote === '') return // 7. 没有正文、没有媒体、引用也没有文字
  acceptFrom(from, message); flushPendingNotice()                           // 8. 固定窗口（bootstrap）、重置预算
  log('info', `accepted message from user ${from}`)
  // ---- 全部过滤通过后才下载（合同 §16）----
  const bubble = await bubbleOf(body, media)
  if (stopped || (bubble.length === 0 && quote === '')) return
  callInput(bubble, quote === '' ? undefined : textBubble(quote))
}
```

注意 `acceptFrom` 仍只在「会调用 `input` 的消息」上调用（与 §3.2 第 7 步放在第 8 步之前的理由一致）：纯视频 / 空消息不固定窗口、不重置预算。
带媒体的消息即使下载全部失败也会调用 `input`（气泡里是占位文字），所以它照样固定窗口——这是对的：用户确实发了东西。

**段 → 气泡**：

```ts
/** 文字（非空时）在前、媒体按序在后；视频一行占位；任一媒体失败只让它变成一行占位文字，与前面的文字合并。 */
async function bubbleOf(text: string, refs: readonly MediaRef[]): Promise<Bubble> {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const ref of refs) {
    if (stopped) break
    if (ref.kind === 'video') { pushText(parts, '[视频]'); continue }
    try { parts.push(await load(ref)) }
    catch (error) {
      if (stopped) break                                           // stop 打断的下载不记 warn
      log('warn', `inbound ${ref.kind} download failed (${describeError(error)})`)   // 原因只进日志
      pushText(parts, downloadPlaceholder(ref))
    }
  }
  return parts
}
function pushText(parts: BubblePart[], text: string): void {      // 不出现连续 text（合同 §16）
  const last = parts.at(-1)
  if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
  else parts.push({ type: 'text', text })
}
function downloadPlaceholder(ref: MediaRef): string {
  return ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]`
}
```

**下载 → 解密 → 部件**（直接用注入的 `fetch`，不带任何鉴权头——研究 §9.2；`redirect: 'error'`，CDN 不该重定向）：

```ts
async function load(ref: DownloadableRef): Promise<BubblePart> {
  if (ref.url === null) throw new Error(`${ref.kind} has no download URL`)
  if (ref.aesKey === null) throw new Error(`${ref.kind} has no usable AES key`)
  if (ref.kind === 'file' && ref.size !== undefined && ref.size > DOWNLOAD_FILE_MAX_BYTES) throw new Error(`file is ${ref.size} bytes, limit ${DOWNLOAD_FILE_MAX_BYTES}`)
  const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])   // 每个媒体各自计时，覆盖整个正文
  const response = await fetch(ref.url, { method: 'GET', signal, redirect: 'error' })
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`download failed with HTTP ${response.status}`) }
  if (response.body === null) throw new Error('download returned no body')
  if (ref.kind === 'image') {
    // 图片整读：解密本就整块，字节进内存可接受（media.md §4.1）；不设本地上限，受 DSH 单图 50 MiB 约束（与 feishu 拍板点 2 一致）
    const data = decryptEcb(new Uint8Array(await response.arrayBuffer()), ref.aesKey)
    return { type: 'image', data }                                  // 不填 mediaType：核心按魔数嗅探（研究 §9.2）
  }
  const path = await stage(ref.name ?? 'file', decryptStream(response.body, ref.aesKey))   // 解密流原样交核心落盘，不聚合
  return { type: 'file', path, ...(ref.name === undefined ? {} : { name: ref.name }) }
  // catch：未 stop 而 signal 已中止 → 改写成 `download exceeded N ms`，日志里能区分超时与平台错误
}
```

- **解密**（`src/crypto.ts`，纯函数，`node:crypto`）：`decryptEcb(ciphertext, key)` = `createDecipheriv('aes-128-ecb', key, null)`
   → `update` + `final`；密文长度不是 16 的倍数、`final` 抛（PKCS#7 错，issue #193 的 FILE 去重场景）→ 抛 `Error` → 占位。
   `decryptStream(body, key)` 是一个 `async function*`：`for await (const chunk of body) yield decipher.update(chunk)`（空输出跳过），末尾 `yield decipher.final()`。
   ECB 不需要等齐，`update` 自己缓冲不足 16 字节的尾巴，并且**扣留最后一个整块**直到 `final` 去填充——所以明文 chunk 的边界与密文不同，但数量相当；
   流中途出错 / 中止时 `for await` 抛出，`stage` 以流错误 reject（合同 §16：核心不留半写文件）。Web `ReadableStream` 在 Node 里直接可异步迭代。
- **超时覆盖整个正文**：`AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)` 与 `inboundAbort.signal` 合成后交给 `fetch`；超时或 `stop()` 让
  `arrayBuffer()` 抛错、或让 `response.body` 流报错 → 解密生成器抛 → `stage` 以流错误 reject（合同 §16：核心不留半写文件）→ `load` 抛 → 占位。
  每次 `load` 各自建计时器，所以上限是「每个媒体 60 s」，不是整条消息。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：`load` 抛 → 占位。
- **`stop()`**：`stopped = true` → `inboundAbort.abort()` → 在途下载随之中止；已 `stage` 的文件由核心在 shutdown 时随进程目录删除。
  `handle` 在 `input` 前再查一次 `stopped`。`stop` 不等链：靠 `stopped` 守卫保证 stop 后不再 `input`（与 telegram §11.11 第 5 条相同）。
- 不做 host 白名单之外的校验、不做 Range 分片、不重试；`full_url` 不受信任时直接按「没有 URL」占位（不回退到拼 URL——`encrypt_query_param`
  这时可能也没有）。
- **`fetch` 的 `redirect: 'error'`**：dsh-im `redirect: 'manual'` 并把 3xx 当错误 [S34]，效果相同；选 `'error'` 少一个分支。

### 13.5 入站：引用只带文字（拍板点 6）

- `quoteText(message, sentTexts)` **不变**：`findRefMsg` → `quotedText`（`message_item.text_item.text` → `voice_item.text` → `ref.title` → 按 `msg_id` 查
  `sentTexts`）→ `truncate(1000)` + 换行归一 + 去尾空行；`''` 时 `quote` 为 `[]`。quote 气泡就是 `textBubble(quote)`。
- **被引用消息的媒体不下载**：`ref_msg.message_item` 里的 `image_item` / `file_item` 是否带可下载的 `media` 未查到（研究 §9.4），两份参考实现都没走
  「按 `ref_msg` 里的 `media` 下载」这条路（dsh-im 只产标签、openclaw 靠本地引用缓存）。本 backend 不实现本地引用缓存（AGENTS.md：不做恢复类可靠性功能），
  也不按 `ref_msg` 下载；引用一张图时 quote 是平台的 `title`（如 `[图片]`）或省略，模型至少知道用户回复了什么。
- 引用 bot 发出的媒体消息：按 `message_id` 查 `sentTexts`，得到发送时记下的标签 `[图片]` / `[文件 <name>]`（§13.6）。
- `ref_msg.partial_text`（引用子串）不处理：仍取整条被引用文字（dsh-im 同）。出站引用不做（协议没有字段，研究 §9.4）。

### 13.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`；形状检查 `!Array.isArray(bubble)` → `false`，`bubble.length === 0` → `true`
（对应今天的空字符串）。输出点快照与 §4.1 相同（`target = { userId, contextToken }`）。截止时间在 §4.4 的 60 s 之上按媒体数追加：

```ts
async function send(bubble: Bubble): Promise<boolean> {
  if (!started || stopped || gate !== null || pin === null || !Array.isArray(bubble)) return false
  if (bubble.length === 0) return true
  const target: Target = { userId: pin, contextToken }                              // 输出点，开始时快照
  const mediaCount = bubble.filter((part) => part?.type !== 'text').length
  const deadline = clock.now() + SEND_DEADLINE_MS + MEDIA_BUDGET_MS * mediaCount   // 拍板点 3
  return launch((signal) => deliver(bubble, target, deadline, signal))
}

/** 逐部件：文字分段；媒体上传后各成一条；失败原位占位。 */
async function deliver(bubble: Bubble, target: Target, deadline: number, signal: AbortSignal): Promise<boolean> {
  for (const part of bubble) {
    if (stopped || signal.aborted || clock.now() >= deadline) return false
    if (gate !== null) return false                                                  // 闸门关闭：不调用平台（§4.3）
    if (part.type === 'text') {
      if (!(await deliverText(part.text, target, deadline, signal))) return false   // §4.2 的分段 + escapeAngleBrackets + post
      continue
    }
    const outcome = await sendMedia(part, target, deadline, signal)                 // 'sent' | 'placeholder' | 'gave-up'
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part), target, deadline, signal))) return false
  }
  return true
}
```

- **不合并**：两份参考实现都把文字 caption 作为独立请求、`item_list` 恰含一个媒体项（研究 §9.3）；图文合并进一个 `item_list` 没有来源证实可行。
  `[text, image, text, file]` → `text`、`image`、`text`、`file` 四条 `sendmessage`，顺序不变。气泡以媒体结尾时 footer 是最后一个 text 部件，照常单独发。
- **回复预算**：每条物理消息（文字段、媒体、占位）派发时 `replies += 1`（§4.3），**上传本身（`getuploadurl` + CDN POST）不是 `sendmessage`，不计入**；
  `getuploadurl` 是认证请求但不是发消息——dsh-im 的 `WEIXIN_REPLY_QUOTA` 只数 `sendmessage` [S35]。媒体消息被 `-2` 拒绝时同样关闸 `'rejected'`。
- **顺序不照 dsh-im 的「媒体先发」**：dsh-im 把媒体排在文字前是为了微信界面阅读顺序 [S35]；本 backend 按合同 §1「按顺序发出，不得重排」保留核心给的顺序，
  与 feishu / qq / telegram 一致。
- **`sendMedia`**：

```ts
type MediaPart = Extract<BubblePart, { path: string }>                  // 出站的 image / file 部件只有 path 变体
async function sendMedia(part: MediaPart, target: Target, deadline: number, signal: AbortSignal): Promise<'sent' | 'placeholder' | 'gave-up'> {
  try {
    if (stopped || signal.aborted) return 'gave-up'
    const { size } = await stat(part.path)                             // node:fs/promises；ENOENT 等直接抛 → 占位，不发请求
    if (size === 0) throw new Error('file is empty')
    if (size > UPLOAD_MAX_BYTES) throw new Error(`file is ${size} bytes, the whole-file limit is ${UPLOAD_MAX_BYTES}`)
    const bytes = new Uint8Array(await readFile(part.path))             // 整读例外（backends/README §5.2）：getuploadurl 要明文 MD5 与密文长度
    const aesKey = randomBytes(16)
    const fileKey = randomBytes(16).toString('hex')
    const timeoutMs = Math.max(1, Math.min(deadline - clock.now(), UPLOAD_TIMEOUT_MS))
    const { uploadUrl } = await api.getUploadUrl({ …target, mediaType: part.type === 'image' ? 1 : 3, rawSize: size, rawFileMd5: md5Hex(bytes), aesKey, fileKey, signal, timeoutMs })
    const { downloadParam } = await api.uploadCdn({ url: uploadUrl, bytes: aesEcbEncrypt(bytes, aesKey), signal, timeoutMs })
    const mediaRef = { encrypt_query_param: downloadParam, aes_key: Buffer.from(aesKey.toString('hex')).toString('base64'), encrypt_type: 1 }
    const item = part.type === 'image' ? { type: 2, image_item: { media: mediaRef, mid_size: aesEcbPaddedSize(size) } }
                                      : { type: 4, file_item: { media: mediaRef, file_name: name, len: String(size) } }
    if (!(await post(target, deadline, signal, (r) => api.sendMedia({ …r, item }), mediaLabel))) return stopped ? 'gave-up' : 'placeholder'
    return 'sent'
  } catch (error) {
    if (stopped || signal.aborted) return 'gave-up'                    // 只有 stop / 截止 → 整体 false
    log('warn', `send ${part.type} ${part.path} failed (${describeError(error)}); sending a placeholder instead`)
    return 'placeholder'
  }
}
```

- **三步协议**（`api.ts`，研究 §9.3）：
  1. `getUploadUrl`：`POST ilink/bot/getuploadurl`，body `{ filekey, media_type: 1 | 3, to_user_id, rawsize: bytes.byteLength, rawfilemd5: md5(bytes), filesize: aesEcbPaddedSize(rawsize), no_need_thumb: true, aeskey: aesKey.toString('hex'), base_info }`，
     走现有 `requestJson`（业务码非 0 → `IlinkError('rejected')`）。响应 `upload_full_url` 优先，否则 `${CDN_BASE_URL}/upload?encrypted_query_param=<upload_param>&filekey=<filekey>`；
     两者都经 `trustedCdnUrl(url, 'upload')`（`https` + host 恰为 `CDN_HOST` + 端口 443 + path 恰为 `/c2c/upload` + 无 userinfo；失败 → `IlinkError('invalid', 'untrusted upload url')`）。
  2. `uploadCdn`：`fetch(uploadUrl, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': String(ciphertext.length) }, body: ciphertext, signal, redirect: 'error' })`——
     **不带** `Authorization` / `X-WECHAT-UIN` / `iLink-App-*`。`ciphertext` = `aesEcbEncrypt(bytes, aesKey)`（`createCipheriv('aes-128-ecb')` + PKCS#7 默认）。
     成功 = HTTP 200 且响应头 `x-encrypted-param` 非空；4xx → `IlinkError('http', …, { status })`（不重试）；5xx / 缺头 / 网络 → `IlinkError('http' | 'invalid' | 'network')`。
     **不重试**（AGENTS.md；两份实现都重试 3 次，本 backend 不做——上传是幂等的 CDN 写，重试安全，但按约定不做可靠性功能）。
  3. `sendMedia`：`POST ilink/bot/sendmessage`，body 与 `sendText` 同形，`item_list` 恰含上面那一个 item；`context_token` 照快照。响应的 `message_id` 进 `rememberSent`，标签是 `[图片]` / `[文件 <name>]`（成功发出的不是「未发送」），供用户引用 bot 的媒体消息时反查；占位文本经 `deliverText` 发出，自然也进缓存。
- **整读上限（backends/README §5.2 整读例外）**：`UPLOAD_MAX_BYTES = 100 MiB`。`stat.size` 超限或 0 字节 → 占位，不发请求、不读文件。平台上限没有官方数字（研究 §9.3），
  超限的平台拒绝表现为 `getuploadurl` 业务码或 CDN 4xx → 同样占位。内存：整读一份 + 密文一份 ≈ 2× 文件 + 16 B；100 MiB 文件峰值 ≈ 200 MiB，可接受。
- **文件名**：`part.name ?? basename(path)`；`file_item.file_name` 原样（不消毒——微信客户端显示用；`stage` 的消毒是核心的事，出站不涉及）。
  `image_item` 不带文件名（协议没有字段）。不按扩展名改判类型：`image.path` 一律 `media_type: 1`，`.svg` 之类由平台拒绝 → 占位；`file.path` 一律 `media_type: 3`
  （不把图片扩展名的文件升级成图片，media.md §5.2）。
- **超时**：每个媒体部件的三步共用 `min(剩余预算, UPLOAD_TIMEOUT_MS)`（拍板点 3）；`stop()` 中止 `signal` → `fetch` 抛 → `gave-up`。
  `launch` 的截止计时（§4.4）改成 `deadline - clock.now()`，其余机制不变。
- **`-14` / `-2`**：`getuploadurl` 返回 `-14` 同样关闸 `'stale'`、返回 `-2` 关闸 `'rejected'`（与 `post` 的分类一致，抽一个 `closeGateOn(error)` 共用）。关闸之后占位与后续部件都不再发——`send` 为 `false`，与文字段一致。
- **`send` 的调用栈内不调用 `input`**：入站只从 `runLoop` → 链进入。固定回执 `sendNotice` 不变（仍是文字）。

### 13.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | `image_item` / `file_item` 没有 `media`，或既无 `encrypt_query_param` 也无 `full_url`；`full_url` 不在 `novac2c.cdn.weixin.qq.com` | 不下载，该媒体占位 | 模型看到 `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]` |
| 入站 | 密钥缺失 / 格式不对（两种 base64 编码都不是） | 不下载，占位 | 同上 |
| 入站 | 下载非 2xx、网络错误、超过 60 s（响应头或正文）、重定向 | 占位 + warn（含 HTTP 状态或原因） | 同上 |
| 入站 | 解密失败（密文长度非 16 倍数、PKCS#7 错——含 issue #193 的 FILE 去重场景） | 占位 + warn | 同上；README 披露「同一文件重发可能拿不到」 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 文件 `len > 200 MiB` | 预检占位，不下载 | `[文件 <name>: 平台不支持下载]` |
| 入站 | 视频（type 5） | 不下载，气泡里留一行 `[视频]`（拍板点 1）；是有效输入，固定窗口 | `[视频]` |
| 入站 | 图片不是 PNG / JPEG / GIF / WEBP（核心嗅探不出） | 作 image 交给核心；核心按声明值兜底（这里没声明）→ 核心占位 | `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | 被引用消息带媒体 / 已撤回 | quote 只有被引用的文字（`title` 等）或省略；不下载，不记日志 | 与今天相同 |
| 入站 | `stop` 时在途下载 | abort，不再 `input`，不记 warn；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 出站 | `stat` 读不到、0 字节、> 100 MiB | 占位，不发请求、不读文件 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | `getuploadurl` 业务码非 0（含 `-1` 无 URL、`-2`、`-14`） | warn（含 providerCode）；`-2` 关闸 `'rejected'`、`-14` 关闸 `'stale'`（之后占位不发、`send` 为 `false`）；其余占位继续 | 同上 / `[发送失败] 消息未送达。` |
| 出站 | `getuploadurl` 没给 `upload_full_url` / `upload_param`，或 URL 不受信任 | 占位 | 同上 |
| 出站 | CDN POST 4xx（含 413）、5xx、缺 `x-encrypted-param`、网络错误、超时 | 占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传成功但媒体 `sendmessage` 被拒 | 其它业务码：占位继续、`true`；`-2` / `-14`：关闸，占位不发、`send` 为 `false` | 同上 / `[发送失败] 消息未送达。` |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 预算用尽 | 媒体消息与文字一样：闸门关闭后不再发 | 下一条消息时的提示 |
| 出站 | `stop` 或截止时在途上传 | `send` 立即 `false`，**不再发占位** | 无 |

### 13.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `createFakeApi` 新增脚本项与记录：`getUploadUrl(call)`（记录 `{ mediaType, rawsize, rawfilemd5, filesize, aeskey, filekey }`，默认返回 `{ uploadUrl: new URL('https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up_fake&filekey=fk') }`，
  可脚本化抛 `errors.rejected('-1')` / `errors.stale()` / 挂起）；`uploadCdn(call)`（**消费 `call.bytes`** 统计字节数，断言等于 `filesize`；默认返回 `{ downloadParam: 'dp_fake' }`，
  可脚本化抛 `http(413)` / `invalid()`（缺头）/ 挂起）；`sendMedia(call)`（记录 `{ item, toUserId, contextToken }`，复用 `SendHandler` 脚本：成功 / `rejected(-2)` / `stale` / `network` / `timeout` / 挂起）。
  `sent` 数组改为 `Array<{ kind: 'text'; call: SentCall } | { kind: 'media'; call: MediaCall }>`，现有用例按 `kind === 'text'` 过滤（或保留 `sent` 只记文字、另开 `mediaSent`——推荐后者，改动最小）。
- `createTestRuntime` 多 `stage?: StageFn`、`fetch?: FetchLike`、`downloadTimeoutMs?`、`uploadTimeoutMs?`、`mediaBudgetMs?` 注入：默认 fake `stage` 收集
  `{ name, chunks: Uint8Array[] }` 进 `stageCalls`，返回 `/fake/inbound/<n>-<name>`；默认 fake `fetch` 按 `downloads: Record<url, Uint8Array | Response | Error>` 返回 `Response`
  （把字节切成两个 chunk，用来证明流式透传），记录每次请求的 URL 与 `signal` 进 `fetchCalls`。`TestRuntime` 新增 `bubbles: Bubble[]` / `quoteBubbles: Array<Bubble | undefined>`
  记录原始气泡（现有 `inputs` / `quotes` 的文本形式保留，由它们经 `bubbleToText` 派生）、`nextInput()`（`input` 被调用时 resolve）。
- 消息构造器新增 `imageItem({ aeskey?, aesKey?, encryptQueryParam?, fullUrl? })`、`fileItem({ fileName?, len?, aesKey?, encryptQueryParam?, fullUrl? })`；
  `refMsg` 构造器支持 `{ message_item: imageItem(...) }`。测试用的密文用测试内的 `aesEcbEncrypt`（从 `src/crypto.ts` 导出）现算。
- 下载链多了几层 `await`：现有 `deliver(h, …msgs)` 改为 async（推完后 `await settle()` 或等 `nextInput()`），现有用例全部 `await deliver(...)`、`send(textBubble(...))`；
  带计时器的用例（超时、挂起的 fetch）用 `fake.push` + `nextInput()` / `eventually`。
- **现有用例要改语义**：`runtime-inbound.test.ts:30-42`「attachments are dropped」→ 改为「文字 + 图 → `[text, image]`；纯图 + 纯文件 → 各自一次 input」；
  `:168-172`「a message without text does not pin the window」→ 改用空消息（`items: []`）：纯视频现在是 `[视频]` 占位、是有效输入，会固定窗口（拍板点 1）。

| 文件 | 用例 |
|---|---|
| `text.test.ts` | `mediaRefs`：type 2 → `{ kind:'image', aesKey(16 字节), url }`，`aeskey`（hex）优先于 `media.aes_key`，hex 无效时回落到 `media.aes_key`；type 4 → `{ kind:'file', name, size: Number(len), … }`；type 5 → `{ kind:'video' }`；`parseAesKey` 两种 base64 编码（16 字节 / 32 字节 hex）都解出同一密钥；非法密钥 → `aesKey: null`；没有 `media` → `url: null`；`trustedCdnUrl`：只认 `https` + host 恰为 `novac2c.cdn.weixin.qq.com` + 默认端口 + 无 userinfo + `/c2c/` 前缀（上传恰为 `/c2c/upload`），`full_url` 在此之外 → `url: null` 且**不回落** `encrypt_query_param`；`#hash` 被清掉；type 1 / 3 / 11 跳过；顺序 = `item_list` 顺序 |
| `crypto.test.ts` | `aesEcbPaddedSize(0) = 16`、`(15) = 16`、`(16) = 32`；`aesEcbEncrypt` / `decryptEcb` 对 0–48 字节往返等于明文；密文长度非 16 倍数、错密钥都抛；`decryptStream` 对非对齐 / 对齐 / 单块切分都往返等于明文、不出空 chunk；坏填充与 body 中途抛错都 reject；`md5Hex` / `randomAesKey` / `randomFileKey` 形状 |
| `runtime-inbound.test.ts` | 私聊图片 → `bubbles[0]` 为 `[{ type:'image', data }]`（无 `mediaType`、无 `name`），`data` 等于 fake 密文解密后的明文，`fetchCalls[0].url` 是拼出的 CDN 下载地址且 `init.headers` 为 undefined（不带鉴权头）；私聊文件 → `stageCalls[0].name === file_name`、chunks ≥ 2、拼接解密后等于明文、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-x.pdf', name }]`，`input` 在 `stage` resolve 之后才调用；字 + 图 → `[text, image]`；纯图 → `[image]` 且**固定窗口**（之后 `send` 发往该用户）；只回复不说话、被引用有文字 → `bubbles[0]` 为 `[]`、`quotes[0]` 为 `[text]` 且固定窗口；图 + 文件 → `[image, file]`；`url: null` / `aesKey: null` / `full_url` 不受信任 → 占位且 `fetchCalls` 为空；下载 HTTP 500 / fetch 抛错 / 解密失败（乱密文）/ `stage` reject / 文件 `len` 超 `DOWNLOAD_FILE_MAX_BYTES` → `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因（`len` 超限不发请求）；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调用 input）；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；下载挂起超过 `downloadTimeoutMs`（设短）→ 占位且 `fetchCalls[0].signal.aborted`；引用纯文字 → 与今天相同（`quoteBubbles` 为 `[{text}]`）；引用图片（`message_item` 带 `image_item` + `media`）→ quote 是 `title` 文字或省略，`fetchCalls` 为空；视频 → `[text('[视频]')]` 且固定窗口，视频 + 字 → `[text('字\n[视频]')]`，`fetchCalls` 不含视频；到达序：第一条带文件且 fake fetch deferred、第二条纯文本 → `inputs` 顺序仍是到达序；非白名单 / bot 自己 / 其它窗口 / `/set-window-here` + 图 → `fetchCalls` 与 `stageCalls` 为空；`stop` 时在途下载 → `fetchCalls[0].signal.aborted`、不再 `input`、不记 warn |
| `runtime-send.test.ts` | `[text, image, text, file]` → 四次调用：`text`、`media(image_item)`、`text`、`media(file_item)`，顺序不变；`getUploadUrl` 记录 `mediaType` 1 / 3、`rawSize` 等于文件大小、`rawFileMd5` 等于明文 MD5、`aesKey` 16 字节（每次新随机）、`fileKey` 为 32 位 hex；`uploadCdn` 消费的 `bytes.length === aesEcbPaddedSize(rawSize)`，且用 `aesKey` 解密后等于明文；`image_item` 为 `{ media: { encrypt_query_param: 'dp_fake', aes_key: base64(hex(key)), encrypt_type: 1 }, mid_size: filesize }`；`file_item` 为 `{ media: …, file_name: name ?? basename, len: String(rawsize) }`；`sendMedia` 带 `contextToken`；`getUploadUrl` 抛 `rejected(-1)` → 下一条 `text('[图片 未发送]')` 且 `send` 为 `true`；`uploadCdn` 抛 `http(413)` / `invalid()` → 占位且 `true`；`sendMedia` 抛 `rejected(-2)` → `false`、关闸（占位不发，之后 `send` 为 `false`，下一条用户消息先收 rejected 提示）；`getUploadUrl` 抛 `rejected(-2)` 同样；`sendMedia` 抛 `stale()` → `false`、关闸 `'stale'`；`stat` ENOENT → 占位且 `getUploadUrl` 未调用；0 字节 → 占位；稀疏文件 101 MiB → 占位且 `getUploadUrl` 未调用；`uploadCdn` 永不返回且 `uploadTimeoutMs` 很短 → 占位继续、`send` 为 `true`；占位文字自身发送失败 → `false`；截止时间随媒体数增加（虚拟时钟推进 60 s 后带一个媒体的在途 `send` 仍未放弃）；预算：`[image, text]` 在第 10 个名额之后 `send` 返回 `false`，`getUploadUrl` 不计名额（一条用户消息后发 `[image]` 成功 10 次，第 11 次才 `false`）；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn；`stop` 中止在途媒体消息 → `send` 立即 `false` 且不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` → `true`，`send('x')` / `send(7)` → `false`；现有文字用例全部保留 |
| `api.test.ts` | `getUploadUrl`：POST `ilink/bot/getuploadurl`，body 字段齐全、`no_need_thumb: true`、不带 `thumb_*`，请求头与 `sendText` 相同（含 `Authorization`、`X-WECHAT-UIN`）；响应只给 `upload_param` → 返回拼出的 `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=…&filekey=…`；给 `upload_full_url` → 原样（去 `hash`）；`upload_full_url` 在别的 host / `http:` / 带 userinfo → 抛 `invalid`；两者都没有 → 抛 `invalid`；`ret: -1` → `rejected`。`uploadCdn`：POST 到给定 URL，`init.headers` 只有 `content-type: application/octet-stream` 与 `content-length`（**不含** `Authorization` / `iLink-App-*`），`init.duplex === 'half'`，`init.redirect === 'error'`，`new Response(init.body).arrayBuffer()` 等于传入密文；响应 200 + `x-encrypted-param` → 返回它；200 无头 → `invalid`；413 → `http`（`status: 413`）；网络错误 → `network`；超时 → `timeout`；错误信息不含 URL 查询串与 token。`sendMedia`：POST `ilink/bot/sendmessage`，`item_list` 恰一项，`message_type: 2`、`message_state: 2`、`client_id` 前缀 `dsh-imi-`，`context_token` 有值时出现；`ret: 0` 带 `message_id` → 返回它 |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`imi_backend_send` 对非数组返回 `false`；`index.ts` 源码检查：`stage` 传给 runtime、`runtime.send(bubble)` 原样转发、无 `bubbleToText`；源码检查：文件清单含 `src/crypto.ts`，fs 加载仍全禁，唯一例外是 `runtime.ts` 一行 `import { readFile, stat } from 'node:fs/promises'`，所有写接口（`writeFile` / `appendFile` / `mkdir` / `unlink` / `rename` / `rm` / `createWriteStream` 及 `Sync` 变体）在任何文件都禁 |

真机验证（不入 `node --test`）：私聊发图片 / GIF / PDF / 30 MB 文件 / 200 MB 文件（`len` 预检）；回复一张图问「这是什么」；回复一个文件；
模型输出 `![](/tmp/x.png)` 与 `present` 一个 20 MB 文件；发视频（确认忽略）；重发同一文件两次（确认 issue #193 的表现：第二次占位）；
`getuploadurl` 在真机上是否返回 `upload_full_url`；CDN 响应头 `x-encrypted-param` 能否被 Node 内置 `fetch` 读到（issue #149）。

### 13.9 不做什么

- 视频（type 5）与语音的下载 / 发送（`media_type` 2 / 4、SILK 转码、缩略图 `thumb_*`）；入站语音不下载，只用平台转写文字（现状）。
- 出站 caption（文字 + 媒体合并进一个 `item_list`）：没有来源证实可行（研究 §9.3）；媒体各成一条。
- 「媒体先发、文字后发」的顺序重排（dsh-im 做法）：违反合同 §1「不得重排」。
- 重试（CDN 5xx、`getuploadurl` 网络错误）、断点续传、进度、清理、本地引用缓存（被引用 bot 消息的媒体不回读）、`partial_text` 子串引用、按 `ref_msg` 下载被引用消息的媒体（拍板点 6）。
- 出站流式加密 + 两遍读文件（先 MD5 再加密）：整读 ≤ 100 MiB 已足够；若将来要发大文件再考虑。
- 入站图片的本地大小上限（交给 DSH 单图 50 MiB 兜底）、格式 / 尺寸校验、转码、压缩；入站 host 白名单之外的 URL 回退。
- 出站图片转码（TIFF / HEIC 由平台拒绝 → 占位）；文件名消毒（`file_item.file_name` 原样）。

### 13.10 已拍板（lead，2026-12-20）

1. **视频（type 5）**：留一行 `[视频]` 占位、不下载（与 qq 一致）；是有效输入，固定窗口。语音照现状只取转写，不留 `[语音]` 占位。
2. **入站文件：流式解密**——下载流过 `decryptStream`（`async function*`，`src/crypto.ts`）交 `stage`，内存有界；`DOWNLOAD_FILE_MAX_BYTES = 200 MiB` 只防磁盘 / 时间。入站图片整读（解密后 `data`，mime 由核心嗅探）。
3. **预算**：`UPLOAD_TIMEOUT_MS = 300 s` / 媒体部件、`MEDIA_BUDGET_MS = 120 s` / 媒体部件、`DOWNLOAD_TIMEOUT_MS = 60 s` / 入站媒体。
4. **出站整读上限**：`UPLOAD_MAX_BYTES = 100 MiB`（README 已注明）。CDN 上传不重试；`getuploadurl` / CDN POST 不占回复名额。
5. **引用只带文字**（拍板点 6）：不按 `ref_msg.media` 下载被引用消息的媒体（§13.5）。
6. 过滤（白名单 / 私聊判定 / 窗口）全部通过后才下载；URL 必须过 `https + host 恰为 novac2c.cdn.weixin.qq.com + /c2c/` 校验，否则占位。

### 13.11 与 README / 合同不一致的地方

1. **整读例外**（backends/README §5.2）：出站媒体整读，上限 `UPLOAD_MAX_BYTES = 100 MiB`——`getuploadurl` 需要明文 MD5 与密文长度、CDN POST 需要显式 `Content-Length`，协议要求整块（研究 §9.3）。
2. **入站图片不设本地上限**（与 feishu 拍板点 2 一致）：整读交给 DSH 单图 50 MiB 兜底。
3. **引用只带文字**（拍板 6）：被引用消息的图片 / 文件不下载；引用一张图时 quote 是平台 `title`（如 `[图片]`）或省略。
4. **CDN 上传不重试**：两份参考实现都重试 3 次，本 backend 按 AGENTS.md 不做。

### 13.12 实现偏离

1. **`rememberSent` 对媒体记 `[图片]` / `[文件 <name>]`**，不是伪码里的 `mediaPlaceholder(part)`（`[图片 未发送]`）——成功发出的消息不该被缓存成「未发送」（lead 拍板）。
2. **常量与 `trustedCdnUrl` 放 `text.ts`**（§13.2 原写 `api.ts`）：`api.ts` 已 import `text.ts`，反过来会成环。AES 四函数 + `md5Hex` / `randomAesKey` / `randomFileKey` 单独 `src/crypto.ts`。
3. **`getUploadUrl` 入参是 `rawSize` / `rawFileMd5` / `aesKey` / `fileKey`**，不传整个 `bytes`：md5 与加密在 runtime 用 `crypto.ts` 算，api 只做传输；`uploadCdn` 收到的已是密文。
4. **CDN POST 不带 `duplex: 'half'`**：它只对流式 body 有意义，这里是定长字节；`content-length` 显式给出。
5. **`fetchBounded`**：`requestJson` 的超时 / 中止 / 错误归一抽成带 `read` 回调的公共函数，让裸字节 POST 与 JSON 请求共用；定时器盖住响应头与 body 读（与原实现一致）。
6. **`-2` / `-14` 关闸后 `send` 为 `false`**（§13.8 原写媒体 `sendmessage` 被拒 `-2` 时「占位、`true`」）：闸门关闭后占位与后续部件都不能发（§4.3），与文字段一致。
7. **`index.test.ts` 的 fs 源码检查放宽**：原来全禁；现在文件清单加 `src/crypto.ts`，唯一例外是 `runtime.ts` 一行 `import { readFile, stat } from 'node:fs/promises'`，并新增对所有写接口（含 `Sync` 变体）的禁令（`truncate` 不在列——`text.ts` 有同名字符串助手，且它不在放行的 import 里）。
8. **`Runtime.send(bubble)` 严格只收 `Bubble`**：现有测试的 `send('x')` 全部改成 `send(textBubble('x'))`，`send('')` → `send([])`；`login.test.ts` 的 fake API 补了三个「not used by login」桩。
9. **测试文件**：crypto 用例放在新文件 `tests/crypto.test.ts`（与 `text.test.ts` 一文件对一源码的约定一致），不在 §13.8 原写的 `text.test.ts`。
10. **`UPLOAD_TIMEOUT_MS` 在单媒体气泡下不生效**（总预算 180 s < 300 s；多媒体气泡的首个部件会触及它），常量与注释保留（拍板点 4）。
11. **`load` 的超时日志**：`fetch` 因超时中止时把原因改写成 `download exceeded N ms`（未 stop 而 signal 已中止），便于与平台错误区分；§13.4 未写。
