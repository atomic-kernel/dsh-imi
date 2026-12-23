# WhatsApp backend 设计（`whatsapp`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 逐部件发送（图片 / 文件各成一条消息）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法。**图片 / 文件 + 引用带图的设计见 [§14](#14-媒体与引用设计2026-12-20-追加)**（2026-12-20 追加并实现，实现偏离记在 §14.11；事实依据是调研 [§9](../research/whatsapp.md#9-媒体与引用baileys-事实与参考2026-12-20-补查)）。

> 状态：已审核，按审核意见修订（2026-12-18）。依据：合同 `docs/design/backend-contract.md`、公共约定
> `backends/README.md`、平台调研 `docs/research/whatsapp.md`（下文用 [S*n*] 指它的出处编号）、共享分段
> `backends/shared/src/segment.ts`。写本文时另外读了 Baileys v7.2.3 标签下的源码与文档、npm registry 的
> 包元数据，列在 §13，用 [D*n*] 指代。
>
> **前提**：本 backend 通过非官方的 WhatsApp Web 协议（Baileys）把用户本人的 WhatsApp 账号关联为一台
> 设备，没有独立的 bot 账号。若干事项没有官方说明或无法确认，本文不把它们写成定论：§9 逐条给出取舍和
> 出错时的行为，§10 列出用户文档必须向用户披露的风险。
>
> **凭据、密钥和登录输出以 [`whatsapp-env-credentials.md`](whatsapp-env-credentials.md) 为准**：凭据只通过环境变量
> `DSH_IMI_WHATSAPP_CREDENTIALS` 传入，密钥只保存在内存里，backend 不读写任何文件。本文与它冲突的地方以它为准。

## 0. 六个关键决定

1. **用 Baileys 关联设备，不用官方 Cloud API**（§1.1）。代价是使用非官方协议带来的封号风险，由用户
   文档披露（§10）。
2. **访问控制只有一个配置键 `allowedUsers`，为空表示只响应账号所有者本人**（§3.3）。这与合同 §5
   不同，理由见 §12 第 1 条。
3. **Baileys 不进仓库依赖，模块顶层不引用它**（§2.1）。`imi_backend_start` 内部延迟导入；没安装时
   `start` 抛出带安装命令的错误；源码靠一份最小的本地类型声明通过编译。
4. **连接的结局分两类**（§3.1）：网络类断开退避重连；登录失效、连接被顶替等停止重连、记日志，由
   用户处理并重启 dsh。
5. **出站尽量少动手**（§4、§7）：每段最多 4000 个 UTF-16 单元，文本原样发送，不转换 Markdown、
   不读核心的 `markdown` 键，不做限流。
6. **凭据只通过环境变量传入，密钥只保存在内存里**（[`whatsapp-env-credentials.md`](whatsapp-env-credentials.md)）。
   登录脚本把登录时刻的快照输出到终端；运行时从环境变量恢复它，不读写任何文件。

## 1. 目标与范围

### 1.1 路线选择

两条路线的事实见调研 §2–§4。按任务给的三条标准衡量，三条都指向 Baileys：

- **方案是否简单**：Baileys 是一个进程内的长连接；Cloud API 要实现公网可达、带有效证书的 HTTPS
  Webhook 及其签名校验、去重和排序 [S38][S39]。
- **是否满足合同**：合同 §5 要求用平台 mention 元数据判定群里的 `@`，Cloud API 的群消息 webhook 没有
  这个字段 [S52]；合同 §1 要求 `send` 随时可用，Cloud API 的非模板消息受 24 小时服务窗口限制 [S40]。
- **用户能否照文档从零跑起来**：Baileys 只需「装一个包、扫码」；Cloud API 需要 Meta 商家资产、
  System User 令牌和一个不能再用 WhatsApp 应用的专用号码 [S37][S43][S48]。

Cloud API 还按条计费 [S44]，其商家平台条款对通用 AI 助手有限制 [S45]。

### 1.2 支持

- **自己跟自己的对话**（WhatsApp 的「Message yourself」，下称自聊）：用户在手机上发给自己账号的
  消息进入核心；回复发回同一个对话。
- **私聊**：`allowedUsers` 里列出的联系人发给登录账号的消息。
- **群聊**：`allowedUsers` 里列出的成员（含所有者本人）在群里真正 `@` 登录账号的消息；回复发到群里，
  全群可见。
- **引用**：用户回复另一条消息时，被引用的文字拼成 `> ` 引用块放在正文前（§3.5）。
- **文字加附件**：图片、视频、文件的说明文字（caption）当作正文；只有附件、没有文字的消息也进入核心（图片 / 文件原样，视频、语音各留一行占位，§14.3）。
- **断线期间到达的消息**：重连后补处理（§3.2）。dsh 没有运行时到达的消息不处理；dsh 重启后，离线期间到达的
  消息可能无法解密，日志会告警（见变更设计 §4、§6）。
- **窗口固定**：首条有效输入自动固定；`/set-window-here` 在任何允许的聊天里重新固定并发回执。
- **出站**：文字按 4000 个 UTF-16 单元无损分段顺序发送；图片 / 文件各成一条消息流式上传（§14）。

### 1.3 不支持

- 收发图片、文件、语音、视频、贴纸；下载、转写。
- 投票、表情回应、编辑、撤回、已读回执、「正在输入」状态。
- 只引用或回复登录账号但不 `@` 的群消息（合同 §5 要求以 mention 元数据为准）。
- 出站引用；话题（WhatsApp 没有话题）；多个账号。
- Markdown 转换（§7.3）。

## 2. 模块划分

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；校验 `context`；模块级保存当前 runtime | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |
| `src/config.ts` | 校验配置；读取凭据环境变量；把 `allowedUsers` 的每一项归一成 JID | `parseBackendConfig(raw)`、`normalizeAllowedUser`、`credentialsText(env)`、`CREDENTIALS_ENV`、`LOGIN_COMMAND`（类型 `BackendConfig`） |
| `src/session.ts` | 唯一接触 Baileys 的文件：延迟导入、组装 socket 选项、内存密钥存储、从快照恢复登录状态、建立一次连接、把 SDK 事件转成三个回调、发送、关闭 | `loadBaileys`、`socketOptions`、`createMemoryKeyStore`、`restoreAuth`、`openSession({ auth, logger, events, loadSdk? })`、`SDK_MISSING_MESSAGE`（类型 `Session`、`SessionEvents`、`BaileysModule`、`MemoryKeyStore`） |
| `src/inbound.ts` | 纯函数：JID 归一、账号别名、拆包装、取正文、判定 @、剔除 `@`、拼引用块、识别命令、入站过滤 | `normalizeInbound(raw, { account, allowedUsers, recentIds })`，以及它用到的各个小函数、`QUOTE_MAX`（类型 `Account`、`InboundResult`） |
| `src/runtime.ts` | 生命周期与重连、入站处理顺序、窗口固定、回声与去重、分段发送、回执、停止 | `createRuntime({ config, auth, logger, input, openSession, now?, sleep?, sendDeadlineMs? })`，常量 `TEXT_MAX`、`SEND_DEADLINE_MS`、`RECONNECT_MIN_MS`、`RECONNECT_MAX_MS`、`APPEND_SKEW_MS`、`RECENT_IDS_MAX`、`WINDOW_RECEIPT`、`UNDECRYPTABLE_WARN_INTERVAL_MS` |
| `src/log.ts` | 日志前缀、logger 的形状、不会抛出的日志调用 | `RuntimeLogger`、`log` |
| `src/util.ts` | 各模块共用的小工具 | `isRecord`、`reasonOf`、`withTimeout`、`defaultSleep` |
| `src/baileys.d.ts` | 本 backend 用到的 Baileys 接口的最小声明 | 无（环境模块声明） |
| `src/tsconfig.verify.json` | 校验用的编译配置：排除上面的声明，改用安装后的 Baileys 自带的类型 | 无 |
| `login/login.ts` | 扫码登录脚本（`login/` 下只有这一个文件）：登录成功后把快照输出到标准输出，不写文件 | `runLogin(options)`、`parseLoginArgs`、`exportLine`、`SNAPSHOT_SETTLE_MS`、`LoginError`、`USAGE`；作为脚本运行时的 `main` |

依赖方向：`index` → `config`、`runtime`、`session`；`runtime` → `inbound`、`../shared/src/segment.js`
与 `session`（只取 `Session` 类型，自己不创建连接，连接由 `openSession` 参数注入）；`session` →
`config`；`login/login.ts` → `../src/session.js`、`../src/config.js`；`runtime`、`session`、`index` 都用
`log.ts`。`util.ts` 的四个函数各有两个以上的使用方：`isRecord`（`inbound`、`session`、`runtime`、
登录脚本）、`reasonOf`（`session`、`runtime`、登录脚本）、`withTimeout`（`session`、登录脚本）、
`defaultSleep`（`runtime`、登录脚本）。`session.ts` 的 `loadBaileys`、`socketOptions`、`disconnectCodeOf`、
`createMemoryKeyStore` 各有两个使用方（backend 与登录脚本）；它们只与协议库对接，不保存任何东西，所以登录
脚本和运行时共用它们不影响「登录与运行只通过环境变量衔接」。

```ts
// session.ts
export type BaileysModule = typeof import('@whiskeysockets/baileys')

// session.ts
interface SessionEvents {
  open(user: unknown): void                        // connection.update 为 'open'；user 是 socket.user
  close(code: number | null, qr: boolean): void    // 连接结束；qr 为 true 表示平台要求扫码，session 已主动结束 socket
  message(raw: unknown, appended: boolean, undecryptable: boolean): void   // messages.upsert 的每条消息；appended 表示 type 不是 'notify'；undecryptable 表示无法解密的占位消息
}
interface Session {
  sendText(jid: string, text: string, options: { messageId: string; signal: AbortSignal }): Promise<{ key?: { id?: string } } | undefined>
  end(): Promise<void>                // 幂等；调用 socket.end()，不调用 logout()
}
openSession({ auth, logger, events, loadSdk? }): Promise<Session>   // 只做本地工作，不等连接建立；auth 是 { creds, keys }
createMemoryKeyStore(): MemoryKeyStore                                 // 内存密钥存储；dump() 给出全部条目
restoreAuth(sdk, text): Promise<AuthenticationState>                    // 从环境变量里的 JSON 恢复登录状态
// runtime.ts（now、sleep、sendDeadlineMs 是测试注入点）
createRuntime({ config, auth, logger, input, openSession, now?, sleep?, sendDeadlineMs? }): { start(); stop(); send(text) }
```

`RuntimeLogger` 是 backend 自己定义的 `{ info(message), warn(message) }`，与核心传入的 logger 形状一致；
backend 不 import 核心的类型。`session.ts` 顶层对 Baileys 只有一处 `import type`（编译后不存在），
`GROUP_METADATA_TTL_MS` 也定义在这个文件里。

- **没有 `segment.ts`、没有单独的 `quote.ts`、没有 `markdown.ts`**：分段直接用共享模块，引用只有入站
  一个使用方，Markdown 不转换。
- **实现时清理旧文件**：删除 `src/*.mjs`、`tests/*.mjs`、`login/login.mjs` 和 `docs/` 下被取代的六份
  旧文档；用户文档写到 `backends/whatsapp/README.md`（按 README §7 的八项，必须披露的内容见 §10）。
- `login/login.ts` 由 `tsc -p tsconfig.build.json` 编译成 `dist/backends/whatsapp/login/login.js`，用
  `node dist/backends/whatsapp/login/login.js` 运行。

### 2.1 延迟导入与本地类型声明

- `src/` 下所有 `.ts` 文件的顶层只有 `node:` 内置模块、`../shared/src/segment.js` 和本 backend 的其它
  文件。`qrcode-terminal` 只被 `login/login.ts` 用 `createRequire(import.meta.url)` 加载，并断言为一个
  本地接口（与 wechat 的登录脚本相同）；它没有类型声明，不新增 `.d.ts`。
- `loadBaileys()` 在 `imi_backend_start`、`openSession` 和登录脚本里调用，内部 `await import('@whiskeysockets/baileys')`；
  模块加载之后，再次调用直接得到已经缓存的模块。
  Baileys 7.2.3 是纯 ESM 包（`"type": "module"`，没有 `exports` 字段，入口 `lib/index.js`）[D6]，所以
  必须用 `import()`。导入失败时：错误的 `code` 是 `ERR_MODULE_NOT_FOUND` 且消息里含
  `@whiskeysockets/baileys`，抛出 `SDK_MISSING_MESSAGE`；其它错误原样抛出，前面加「Baileys 加载失败」
  （两者都由 `sdkLoadError` 完成）。
  `SDK_MISSING_MESSAGE` 的内容：
  `dsh-imi whatsapp: 未安装 @whiskeysockets/baileys。请在 dsh-imi 的包根目录运行：npm install @whiskeysockets/baileys@7.2.3`
- `src/baileys.d.ts` 是环境模块声明，只列出用到的部分，让仓库里没装 Baileys 也能通过
  `tsc -p tsconfig.json`。它声明：`BaileysLogger`（pino 风格的空方法集）、
  `SignalKeyStore`（`get`、`set`、`clear?`、`listIds?`）与 `SignalDataSet`、`SignalDataTypeMap`、`AuthenticationCreds`、
  `AuthenticationState`、`initAuthCreds`、`BufferJSON`、`proto.WebMessageInfo.StubType.CIPHERTEXT`、
  `SocketConfig`（§3.1 表里的各个选项）、`WASocket`（`user`、`ev.on`、`sendMessage`、`groupMetadata`、`end`）、
  `makeWASocket`、`Browsers.macOS`。清单见变更设计 §8.4。入站消息在 `src/` 里一律按
  `unknown` 处理，用 `inbound.ts` 的小函数逐层读取，所以声明里没有消息的类型。
- **本地声明会优先于 `node_modules` 里的真实类型**，所以另加 `src/tsconfig.verify.json`：它继承
  根 `tsconfig.json`，只包含本 backend 的文件，并排除 `src/baileys.d.ts`。发布前临时安装
  `@whiskeysockets/baileys@7.2.3`，运行 `tsc -p backends/whatsapp/src/tsconfig.verify.json`，用 Baileys
  自带的类型把本 backend 编译一遍；通过即说明本地声明与真实接口一致。这一步不写进 `npm run build`。

### 2.2 要求用户安装的包

```sh
cd <dsh-imi 的包根目录>        # 有 package.json 的那一层；从源码使用时就是仓库根目录
npm install @whiskeysockets/baileys@7.2.3
```

- **版本选 7.2.3**（npm 上的 latest [S7]），不用旧实现固定的 `7.0.0-rc14`。理由是许可证：rc14 依赖的
  `libsignal@6.0.0` 是 GPL-3.0，而本仓库是 MIT；7.2.x 换成了 MIT 许可的 `libsignal@7.0.1` [S8][S9]。
  另外 7.2.3 把 `sharp`、`jimp`、`better-sqlite3` 等全部标为可选依赖，npm 不会自动安装它们 [S7]；rc14
  的 `sharp` 没有标可选，在受限环境可能安装失败 [S6]。这一许可证结论来自 registry 元数据，正式采用前
  应由法务复核。
- 不加 `--no-save`：那样装出来的包是「多余的」，用户下一次运行 `npm install` 时会被 npm 删掉。代价是
  Baileys 会被写进 dsh-imi 包的 `package.json`；升级 dsh-imi 后需要重新安装一次。
- Baileys 自带 Node 版本检查（要求 Node 20 以上）[S13]，dsh-imi 要求 `^24.22.3 || >=26.13.1`。
- `baileys` 和 `@whiskeysockets/baileys` 是同一份代码的两个包名，只能装其中一个 [S13]。
- 不安装 Baileys 时，只有 `whatsapp` backend 不可用。

## 3. 入站数据流

### 3.1 连接、重连与停止

`imi_backend_start` 依次：校验 `context` → `parseBackendConfig` → `credentialsText(process.env)`（没有设置环境变量
时抛错，此时还没有导入 Baileys）→ `loadBaileys()` → `restoreAuth(sdk, text)`（解析环境变量里的快照）→
`createRuntime({ config, auth, logger, input, openSession })` → `runtime.start()`。`start()` 只做本地工作，然后返回：

1. `openSession({ auth, … })`：延迟导入 Baileys（§2.1）、用 `auth` 创建 socket、挂三个事件的监听。任何一步出错
   都向上抛，插件加载失败。之后每次重连都把同一个 `auth` 对象交给 `openSession`。
2. 启动后台循环（不等待），记一条 info「已开始，等待连接」。

`start` 不等连接建立：网络不通也要让 dsh 的界面正常启动。登录失效这类错误只有连上平台之后才能知道，
它们在后台按下面的规则处理。

**socket 选项**（`socketOptions(sdk, state)`，backend 与登录脚本共用）：

| 选项 | 值 | 理由 |
|---|---|---|
| `auth` | `{ creds, keys }`：从环境变量里的快照恢复的登录状态，密钥存储在内存里（§5.2） | 唯一必填项 [S14] |
| `logger` | 一个全部方法为空、`level: 'silent'` 的对象 | Baileys 的日志里会出现协议细节；本 backend 只记自己整理过的事件 |
| `browser` | `Browsers.macOS('dsh-imi')` | 这个名字会显示在手机的「已关联的设备」列表里，用户据此找到要移除的设备 [D1] |
| `markOnlineOnConnect` | `false` | 不让手机停止推送通知 [S14][S23] |
| `syncFullHistory`、`shouldSyncHistoryMessage` | `false`、`() => false` | 不拉取历史消息，避免把旧消息当成新输入，也避免拖慢启动 [S14][S16] |
| `generateHighQualityLinkPreview` | `false` | 不需要 `link-preview-js` |
| `emitOwnEvents` | `false` | Baileys 默认会把本 socket 发出的消息再以 `messages.upsert` 抛给本进程一次 [D7]；关掉它，见 §3.6 |
| `getMessage` | `async () => undefined` | 7.2.x 自带最近已发消息的缓存，文本消息的重发不依赖它 [D1]；投票等不处理 |

backend 的连接另加 `cachedGroupMetadata`（登录脚本不发消息，不需要）：每条发往群的消息都要用到群的
成员列表，不缓存时每条都会向平台请求一次，容易触发限流 [S24][S26][D1]。实现是一个
`Map<群 JID, { metadata, expiresAt }>`：命中且未过期就直接返回，否则调用 `sock.groupMetadata(jid)`、
存入后返回，有效期 `GROUP_METADATA_TTL_MS`（5 分钟）。连接重建时缓存随之丢弃。

**后台循环**。`session.ts` 把 Baileys 的三个事件转成 `events` 回调，向 runtime 报告状态：

- `connection.update` 的 `connection === 'open'`：触发 `open(socket.user)`。
- `connection.update` 的 `connection === 'close'`：触发 `close(code, false)`，`code` 是状态码。每次连接
  只触发一次 `close`。
- `connection.update` 里出现 `qr` 字段：不等连接关闭，直接结束这个 socket，触发 `close(null, true)`。
  二维码的内容不向外交出。
- `messages.upsert` 的每条消息：触发一次 `message(raw, appended, undecryptable)`，`appended` 表示这一批的 `type` 不是
  `'notify'`，`undecryptable` 表示这是一条无法解密的占位消息。runtime 同步处理完一条再处理下一条，所以到达顺序就是进入核心的顺序。

```ts
function connect(): Promise<void> {           // 每次建立连接都新建一组回调和「已关闭」信号
  const done = deferred<void>()               // 几行的小函数：返回 { promise, resolve }
  closed = done.promise
  resolveClosed = done.resolve
  return openSession({ auth, logger, events: {
    open: (user) => {
      connected = true
      account = buildAccount(user)            // 登录账号的 JID 别名（§3.3）
      failures = 0
      logger.info(`已连接：${mask(account)}`)
    },
    close: (code, qr) => {
      connected = false
      appendCutoffMs = now() - APPEND_SKEW_MS  // 之后补投的消息只有不早于这个时刻的才处理（§3.2）
      outcome = classify(code, qr)
      done.resolve()
    },
    message: handle,                          // §3.2
  } }).then((opened) => { session = opened })
}

async function start(): Promise<void> {       // imi_backend_start 调用；出错即向上抛
  await connect()
  void loop()                                 // 后台处理断开与重连，不等待
}

async function loop(): Promise<void> {
  while (!stopped) {
    await closed                              // 等待当前连接关闭；stop() 也会唤醒它
    if (stopped) return
    if (outcome.terminal) { logger.warn(outcome.message); return }   // 终止：不再重连
    if (outcome.delay > 0) {
      logger.warn(`连接已断开（${outcome.code ?? '无状态码'}），${outcome.delay}ms 后重连`)
      await sleep(outcome.delay, stopSignal)  // stop 时立即结束
      if (stopped) return
    } else {
      logger.warn(`连接已断开（${outcome.code ?? '无状态码'}），立即重连`)   // 只有 515 走到这里
      immediateRestarts += 1                   // 每次 open 后归零；超过上限时 classify 返回终止
    }
    try { await connect() }
    catch (error) { logger.warn(`无法重新建立连接：${reason(error)}`); return }
    if (stopped) { await session.end(); return }  // stop 发生在建连期间：关掉刚建好的连接
  }
}
```

`classify(code, qr)` 按下表把一次关闭归成三种结果之一：`{ terminal: true, message }`（终止）、
`{ terminal: false, delay: 0 }`（立即重连）、`{ terminal: false, code, delay }`（退避重连）。延迟从
`RECONNECT_MIN_MS`（1 秒）起每次翻倍，上限 `RECONNECT_MAX_MS`（30 秒），每次 `open` 后归零。同一时刻
只有一个连接、一个等待中的重连。重连时 `openSession` 抛错只会是本地问题（Baileys 被卸载、无法创建
socket），所以同样终止。

| `connection.update` 的情况 | 分类 | 行为 |
|---|---|---|
| `qr` 字段出现 | 终止：需要重新登录 | 记 warn「平台要求重新扫码，请重新运行登录脚本，用它输出的新值替换环境变量后重启 dsh」。二维码不记录、不渲染 |
| `close`，状态码 401（含 `device_removed`、`516`） | 终止：登录失效 | 记 warn，提示重新运行登录脚本、用它输出的新值替换环境变量后重启 dsh [S15][S24][D2] |
| `close`，状态码 440 | 终止：连接被顶替 | 记 warn「一份凭据同一时间只能给一个进程使用；请停止另一个 dsh 进程或登录脚本后重启 dsh」[S25][D2] |
| `close`，状态码 403、411、419 | 终止 | 记 warn（含状态码），提示升级 Baileys 后重启 dsh [S15][D2]。419 在 7.2.3 里与 401、403 同属未授权 |
| `close`，状态码 515 | 立即重连 | `delay = 0`，每次记一条 warn [S15][D2]。中间没有连上就连着收到 515 时，最多重连 `MAX_IMMEDIATE_RESTARTS`（3）次；再收到就终止，记 warn 并提示升级 Baileys，避免形成一个不等待的紧密循环 |
| 其它 `close`（408、428、500、503、没有状态码） | 退避重连 | 记 warn（含状态码和延迟）[S15][D2] |

状态码从 `lastDisconnect.error.output.statusCode` 读取。平台用 408 报告心跳超时，所以连接悄悄断掉
时最多约 35 秒就会被发现（心跳间隔 30 秒加 5 秒）[D1]。调研中提到的 405 没有出现在 Baileys 文档的
状态码表里，含义未确认 [S22]；本设计把它归入「其它 close」，退避重连。

**停止**见 §4.5。终止状态与停止的区别：终止后进程还在运行，但没有连接，`send` 返回 `false`；恢复的
办法只有用户处理原因后重启 dsh。

### 3.2 一条消息的处理顺序

`handle(raw, appended, undecryptable)` 是同步函数，依次做下面各步，任何一步不通过就返回。顺序保证了合同和 README
的几条约束：`allowedUsers` 过滤先于命令截获，命令截获先于窗口过滤，窗口在调用 `input` 之前固定。

| 步骤 | 条件 | 行为 |
|---|---|---|
| 1 | 已停止或未连接；或者这条消息是补投的（`appended`），而它的时间戳早于上一次断开的时刻 | 忽略。时间戳与断开时刻都允许有 `APPEND_SKEW_MS`（60 秒）的偏差，用来抵消手机与本机的时钟差 |
| 2 | `key` 不是对象，或 `key.id` 不是字符串，或 `key.id` 在 `recentIds` 里 | 忽略：后者是本 backend 自己发出的消息的回显，或重复投递的消息（§3.6） |
| 3 | `key.remoteJid` 不是群 JID，也不是用户 JID（如 `status@broadcast`、频道） | 忽略 |
| 4 | `messageStubType` 是非 0 的整数（入群、撤回等系统事件） | 忽略。其中无法解密的占位消息（CIPHERTEXT）在更前面一步就计数并节流告警，见变更设计 §6 |
| 5 | 拆掉包装后取不到正文、媒体，引用也没有内容 | 忽略：协议消息、表情回应、投票 |
| 6 | 是群消息，但 `contextInfo.mentionedJid` 不含登录账号 | 忽略 |
| 7 | 剔除 `@` 后的正文去首尾空白后为空，没有媒体，引用也没有内容 | 忽略（只 `@` 了一条，或只有空白）；引用有内容则 `input([], quote)` |
| 8 | 发送者不允许（§3.3） | 忽略；不是所有者的发送者记一条 warn，每个发送者只记一次 |
| 9 | 剔除 `@` 后、去首尾空白的正文恰好是 `/set-window-here` | 截获：把这条消息的 id 记入 `recentIds`，把窗口固定到这个聊天，发送回执，不调用 `input`（§3.7） |
| 10 | 窗口已固定，且不是这个聊天 | 静默忽略：不调用 `input`、不回复、不记日志 |
| 11 | — | 把 `key.id` 记入 `recentIds`；窗口未固定时固定到这个聊天；调用一次 `input(引用块 + 正文)` |

**补投的消息**。7.2.3 把带有 `offline` 属性的消息一律以 `append` 类型投递 [D7]：连接断开期间到达的
消息，重连后都是这样补投的。所以第 1 步放行时间戳不早于断开时刻的补投消息；早于这个时刻的是 dsh
没有运行时的旧消息，不处理，以免把旧的输入（例如几小时前的审批回复）当成新输入，或者让旧消息决定
窗口位置。dsh 刚启动时，断开时刻取启动的时刻。时间戳取消息上的 `messageTimestamp`（秒）[D7]；没有
时间戳的补投消息不处理。

**拆包装与取正文**（`inbound.ts`）。消息内容可能被 `ephemeralMessage`、`viewOnceMessage`、
`viewOnceMessageV2`、`viewOnceMessageV2Extension`、`documentWithCaptionMessage` 包住，要逐层取出
其中的 `message` [S21]。正文按顺序取第一个去首尾空白后非空的项：`conversation`、
`extendedTextMessage.text`、`imageMessage.caption`、`videoMessage.caption`、`documentMessage.caption`
[S16][S21]。`contextInfo` 从 `extendedTextMessage`、`imageMessage`、`videoMessage`、`documentMessage`
上取 [S21]。不拆 `editedMessage`：编辑不是新的输入。

**JID 的写法**。群是 `<id>@g.us`；用户是 `<数字>@s.whatsapp.net`（手机号形态）或 `<数字>@lid`
（不透明标识），同一个用户可能同时有两种形态 [S17]。JID 可能带设备后缀（如 `:2`），比较前要去掉
后缀并转成小写 [S17]。`normalizeJid` 只接受这三种写法（`@c.us` 当作 `@s.whatsapp.net` 的旧写法），
其它一律视为无效。

### 3.3 访问控制与 `allowedUsers` 的匹配

没有独立的 bot 账号，所以合同 §5 的「私聊 bot」在本 backend 对应两种聊天：自聊，以及 `allowedUsers`
里的联系人发来的私聊。规则只有三条：

1. **自聊始终允许。** 判定条件：不是群、`key.fromMe === true`，并且 `key.remoteJid` 或
   `key.remoteJidAlt` 归一后属于登录账号的 JID 别名。别名在连接建立时从 `socket.user` 取：`id`、
   `lid`，以及存在时的 `phoneNumber` [S21][D7]。
2. **其它聊天按发送者匹配 `allowedUsers`。** 发送者的 JID 取两个：私聊是 `key.remoteJid` 和
   `key.remoteJidAlt`，群聊是 `key.participant` 和 `key.participantAlt` [S17][D7]。只要其中任意一个等于
   名单里的任意一项就允许。同时看两个地址，是因为同一个人可能以手机号形态或 `lid` 形态出现。
3. **登录账号的所有者在任何聊天里都允许**（包括在群里从手机上 `@` 自己的账号）：发送者的 JID
   属于账号别名即可。

`allowedUsers` 的每一项是字符串，写法有两种，在 `parseBackendConfig` 里归一成 JID：

- 手机号：`8613800138000` 或 `+8613800138000`，归一成 `8613800138000@s.whatsapp.net`。YAML 里要加
  引号。
- 完整 JID：`<数字>@s.whatsapp.net`、`<数字>@lid`（`@c.us` 也接受）。

去重后保留顺序；有一项不合法就抛出带键名的错误，错误信息不回显那一项的内容。名单匹配是尽力而为：
手机号会被回收，`lid` 与手机号的对应关系也可能缺失（§9）。

`fromMe === true` 的非自聊私聊消息（所有者在手机上发给别人）一律忽略。

### 3.4 群聊里判定是否 `@` 了登录账号，以及怎样剔除

- **判定**只看平台元数据：`contextInfo.mentionedJid` 是被提及者的 JID 数组 [S21]。数组里有一项
  归一后属于登录账号的 JID 别名，才算 `@` 了登录账号。正文里出现 `@` 字样不算数；只引用或回复
  登录账号的消息也不算。
- **剔除**只对群消息做，私聊（包括自聊）的正文原样使用。WhatsApp 客户端在消息正文里用
  `@<数字>` 表示提及（参考实现的读法 [S21]）。`stripAccountMentions` 把正文中所有
  `@<登录账号的数字>` 删掉，其它人的 `@<数字>` 保留：

  ```ts
  text.replace(/(^|[^A-Za-z0-9_@])@(\d+)(?![A-Za-z0-9_])/g, (match, before: string, digits: string) =>
    account.userParts.has(digits) ? before : match)
  ```

  前后不能紧挨字母、数字、下划线或另一个 `@`，这样不会误删 `foo@1234567890.com` 这样的文字。登录账号
  的数字部分可能有两个（手机号和 `lid`），都算。删完后去首尾空白；结果为空且没有媒体、引用也没有内容时不调用 `input`。
- **引用内容里的 `@` 不剔除**：剔除发生在拼引用块之前，只作用于正文（合同 §6）。

### 3.5 引用拼装

用户回复另一条消息时，被引用的内容在 `contextInfo.quotedMessage` 里，是一份内容快照 [S21]。
用与正文相同的方法拆包装、取文字：文字统一换成 `\n` 换行，超过 `QUOTE_MAX`（1000 个 UTF-16 单元）
时截断并加 `…`（不切在代理对中间），去掉末尾的空行，每行前面加 `> `，最后以一个换行结束。被引用的
是纯图片或文件、取不到文字时，省略引用块，只送正文（合同 §6）。

送入核心的文本是 `引用块 + 剔除 @ 并去首尾空白后的正文`，一次气泡只调用一次 `input`。

### 3.6 回声与重复消息

自聊里，用户在手机上发出的消息和本 backend 发出的消息都是 `fromMe: true`，只能靠消息 id 区分。
`recentIds` 是一个有界的集合（`RECENT_IDS_MAX`，1000 条，满了删最早的），同时承担两件事：

- **回声抑制（机制）**：`send` 每发一段之前先生成一个 20 位十六进制的 `messageId`，记入
  `recentIds`，再调用 `sock.sendMessage(jid, { text }, { messageId })`（参考实现同样自定义
  `messageId` [S21]，Baileys 的发送接口接受这个选项 [D7]）。发送完成后把返回的 `key.id`（如果与生成
  的不一样）也记入。入站消息的 id 在集合里就丢弃。这是唯一能挡住平台把本设备发出的消息回显给本
  设备的办法；平台是否会这样回显没有说明（§9）。
- **去重**：被接受的消息把 id 记入集合（第 11 步），同一进程内重复投递的同一条消息（包括先以
  `notify` 收到、重连后又以 `append` 补投）只处理一次。

另有两个各有独立用途的设置，它们不针对平台的回显：`emitOwnEvents: false` 关掉 Baileys 把本 socket
发出的消息再抛给本进程的行为 [D7]；关闭历史同步（§3.1）让 `append` 里不出现旧的历史消息。三层都
便宜，所以都保留。是否真的不会把自己的回复当成输入，要靠真机验收确认（§11）。

集合只在内存里，进程重启后为空。

### 3.7 `/set-window-here` 与窗口固定

命令被截获后（§3.2 第 9 步），runtime 先把命令的 id 记入 `recentIds`（同一条命令被重复补投时不再发第二次
回执），把 `pin` 设为命令所在的聊天，调用 `sendReceipt`（§4.4），不调用 `input`。其它消息在第 10、11 步里检查窗口、把 id 记入 `recentIds`，窗口未固定时固定到这个聊天，最后
调用一次 `input(引用块 + 正文)`。

- **窗口身份**是聊天的 JID：自聊、每个私聊、每个群各不相同。同一个聊天如果以两种地址形态出现，会
  被当成两个窗口（§9）。固定只在内存里，进程重启后为空（合同 §7）。
- **识别命令**用剔除 `@` 之后、拼引用块之前的正文。引用回复另一条消息、正文恰好是命令时也算；用户
  手打的 `> ` 开头的行是正文的一部分；带参数、多行、大小写不同都不算命令（README §4）。在群里，
  这条消息同样必须先 `@` 登录账号。
- **放行顺序**：`allowedUsers` 过滤（第 8 步）先于截获（第 9 步），截获先于窗口过滤（第 10 步）。
  因此允许的任何聊天都能重新固定窗口；不在名单里的发送者发的命令被忽略。同一窗口重复执行也固定
  并发回执。

## 4. 出站数据流

### 4.1 输出点与 `send`

输出点就是 `pin`。`send` 在开始执行时读取它，并把本次发送绑定到当时的连接：之后窗口被重新固定，
本次 `send` 的剩余分段仍发往旧窗口；中途连接断开，剩余分段不会改在新连接上继续发，这条逻辑消息以
`false` 结束（合同 §7）。

未 `start`、已 `stop`、未连接（包括重连期间和终止状态）、没有输出点，或参数不是字符串时，`send`
返回 `false`。空字符串不产生气泡，返回 `true`。

### 4.2 分段与逐条发送

`send` 的顺序是：读取 `pin` 作为目标、读取当前连接，然后建一个 `AbortController`（登记进 `active`）
和一个到 `sendDeadlineMs` 就中止它的计时器；对 `segmentText(text, TEXT_MAX)` 的每一段，先看信号是否
已中止，再调用 `sendChunk`；全部发完返回 `true`，任何一段抛出就记 warn 并返回 `false`；最后取消计时器、
从 `active` 移除这个控制器。

- `TEXT_MAX = 4000`，按 UTF-16 code unit 计（§7.1）。分段规则由共享模块保证：拼接无损，最后一行
  （footer）落在最后一段，不拆代理对和 CRLF。
- `sendChunk` 生成 `messageId` 并先记入 `recentIds`，调用 `session.sendText(target, chunk,
  { messageId, signal })`，再把返回的 `key.id` 记入 `recentIds`（§3.6）。`session.sendText` 用
  `Promise.race` 让 `signal` 中止时立即以异常结束，不等待 Baileys 的 `sendMessage` 返回。
- 发往群的消息会用 §3.1 的群成员列表缓存。
- 核心保证 `send` 串行调用（合同 §1），所以这里没有队列。调用顺序就是气泡顺序。部分分段已发出、
  后面的分段失败时返回 `false`，已发出的气泡不撤回。

### 4.3 有限时间与失败处理

- **截止时间**：每次 `send` 从调用起有 `SEND_DEADLINE_MS`（60 秒），覆盖全部分段。到点或 `stop`
  时 `controller.abort()`：在途的 `sendMessage` 立即被视为失败，`send` 返回 `false`，后面的分段不再
  发。Baileys 自己对一次请求最多等待 60 秒 [D1]，截止时间与它相同。
- **失败不重试、不抛出**：`sendMessage` 抛出或超时都只记一条 warn 并返回 `false`。不重试是因为请求
  可能已经到达平台、只是响应丢失，重发会造成重复消息；核心在 `false` 之后会自行补发提示。
- **发送超时不关闭连接**。旧实现在超时后关闭 socket 并重连，为的是不让后一条消息先于超时的消息
  送达。本设计不做这件事：超时的分段即使稍后送达，也只是顺序颠倒；而关闭连接会让后续所有输出在
  重连期间都发不出去。

### 4.4 固定回执

`sendReceipt(chat)` 在连接正常时用与 `sendChunk` 相同的方式发送一条 `WINDOW_RECEIPT`，有自己的
截止时间和中止信号；不等待它完成，失败只记 warn，窗口固定不回滚，也不重试。命令本身只在连接
正常时才被处理（§3.2 第 1 步），所以回执总能在连接上发出；断线期间发出的命令在重连后作为补投消息
被处理。回执不经过核心，没有 footer，不调用 `input`，也不与在途的 `send` 串行（README §4）。

### 4.5 `stop`

```ts
async function stop(): Promise<void> {
  if (stopped) return
  stopped = true          // 此后 handle 不再调用 input，send 直接返回 false
  stopController.abort()  // 正在等待的重连延迟立即结束（stopSignal 是它的 signal）
  resolveClosed()         // 唤醒正在等待「连接已关闭」的循环；它看到 stopped 后退出
  for (const controller of active) controller.abort()   // 在途的 send 以 false 结束；在途回执放弃
  await session?.end().catch((error) => logger.warn(`关闭连接失败（${reason(error)}）`))   // 内部限时 2 秒
}
```

`stop` 不调用 `logout()`（那会移除手机上的关联设备），不保存任何状态，不碰 DSH 会话。`end()` 会
先取下事件监听，所以 `stop` 返回后不会再调用 `input`。`imi_backend_stop` 先把模块变量里的 runtime
清空再调用 `stop`；重复调用没有副作用。

## 5. 配置与凭据

### 5.1 读取的键

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `allowedUsers` | 可选 | `[]` | 允许使用 bot 的联系人的手机号或 JID。**为空表示只响应登录账号的所有者本人**（自聊，以及所有者在群里 `@`），不是「不限制」；理由见 §12 |

未知键与核心的键（包括 `markdown`）忽略。类型不对时 `imi_backend_start` 抛出带键名的错误，插件
加载失败。配置解析只做类型校验，不读磁盘，也不读环境变量（凭据环境变量由 `imi_backend_start` 读取）。

旧实现的 `accessMode`、`sendTimeoutMs`、`webVersion`、`outboundQuote` 不再是配置项：访问模式并入
`allowedUsers`（§3.3），发送超时用一个固定值（§4.3），WhatsApp Web 版本号由 Baileys 自带（§9），
出站引用不支持。

### 5.2 凭据与密钥

凭据只通过环境变量 `DSH_IMI_WHATSAPP_CREDENTIALS` 传入，不读写任何文件：登录脚本输出登录时刻的快照（登录凭据
`creds` 和一组密钥 `keys`），运行时从环境变量恢复它，密钥存储由 backend 用内存实现。格式、解析规则、运行期间的
数据流和重启后的行为都写在 [`whatsapp-env-credentials.md`](whatsapp-env-credentials.md)，这里不重复。要点：

- 两部分必须一起保存和恢复，缺任何一个会话都会失效 [S15]；快照把它们放在同一段 JSON 里，用户只需要复制一个值。
- 凭据内容不进日志，错误信息里也不回显环境变量的内容。
- 一份凭据同一时间只能给一个进程使用：两个进程会互相把对方的连接顶掉（440）[S25]。登录脚本运行期间占用它
  正在登录的设备，所以脚本先断开连接再输出凭据。
- 运行期间更新的密钥只保存在内存里，进程重启后丢失，因此重启后离线期间的消息可能无法解密（变更设计 §4、§6）。

### 5.3 写成常量、不做成配置的项

| 常量 | 值 | 说明 |
|---|---|---|
| `TEXT_MAX` | 4000 | 分段上限（UTF-16 code unit，§7.1） |
| `SEND_DEADLINE_MS` | 60 000 | 一次 `send` 或一条回执的总预算 |
| `RECONNECT_MIN_MS` / `RECONNECT_MAX_MS` | 1 000 / 30 000 | 重连延迟的起点与上限 |
| `APPEND_SKEW_MS` | 60 000 | 判断补投消息时允许的时钟偏差（§3.2） |
| `MAX_IMMEDIATE_RESTARTS` | 3 | 连续收到 515 时立即重连的次数上限（§3.1） |
| `GROUP_METADATA_TTL_MS` | 300 000 | 群成员列表缓存的有效期 |
| `RECENT_IDS_MAX` | 1000 | 回声抑制与去重集合的大小 |
| `QUOTE_MAX` | 1000 | 引用块截断长度（UTF-16 code unit） |
| 登录超时 | 180 秒 | 登录脚本的整体超时 |
| `SNAPSHOT_SETTLE_MS` | 15 000 | 登录脚本在连接打开之后等待同步完成的最长时间（变更设计 §3） |
| `SNAPSHOT_GRACE_MS` | 3 000 | 收到「离线通知已投递完毕」之后、取快照之前的等待时间（变更设计 §3） |
| `UNDECRYPTABLE_WARN_INTERVAL_MS` | 60 000 | 两条「无法解密」告警之间的最小间隔（变更设计 §6） |

## 6. 登录

登录脚本、快照的格式和输出的确切内容以 [`whatsapp-env-credentials.md`](whatsapp-env-credentials.md) §3 为准。本节只写
与 README 对应的要点。

### 6.1 用户要做的步骤（README 按此写）

1. 安装 Baileys（§2.2）。
2. 在 dsh-imi 的包根目录运行 `node dist/backends/whatsapp/login/login.js`（通过 npm 安装时，先找到已安装的 dsh-imi 包
   所在的目录）。可以用 `--timeout <秒>` 指定整体超时（默认 180 秒）。
3. 终端里出现二维码后，打开手机 WhatsApp → 设置 → 已关联的设备 → 关联设备，扫码 [S27]。二维码
   过期时脚本会自动显示新的二维码。
4. 看到「登录成功」后，脚本输出脱敏的账号、一行 JSON（登录时刻的凭据快照）和一行可以直接执行的
   `export DSH_IMI_WHATSAPP_CREDENTIALS='…'`，然后退出。脚本不打印二维码的内容。
5. 粘贴执行 `export` 行，在 profile 的 `cordis.patch.yml` 里写 `backend: whatsapp`，按需填写 `allowedUsers`，
   然后 `dsh --profile <name>`。之后启动不再需要扫码。
6. 在 WhatsApp 的「给自己发消息」里发一条消息。dsh 日志里出现「已连接」和「已接受一条消息」说明
   链路正常。要让别人也能使用，把对方的手机号加进 `allowedUsers`；对方用的是 `lid` 形态时，先让
   对方发一条消息，日志里「已忽略不在 allowedUsers 中的发送者」这一行会给出可以填写的 JID。
7. 收不到回复时先看 dsh 的日志。日志提示登录失效、需要重新扫码、连接被顶替或有消息无法解密时，按提示
   处理后重启 dsh。需要重新登录时：停止 dsh，重新执行第 2～5 步，用新的输出替换环境变量。

### 6.2 `login/login.ts` 做什么

```sh
node dist/backends/whatsapp/login/login.js [--timeout <seconds>] [--help]
```

1. 解析参数；`--help` 直接打印用法并退出，不导入 Baileys。
2. `loadBaileys()`：没安装时输出 `SDK_MISSING_MESSAGE`，退出码 1。
3. `creds = sdk.initAuthCreds()`，`keys = createMemoryKeyStore()`，用与 backend 相同的 `socketOptions`
   创建 socket。登录状态只保存在内存里。
4. 监听 `connection.update`：

   | 事件 | 处理 |
   |---|---|
   | `qr` | 提示扫码步骤，用 `qrcode-terminal` 把二维码画到终端。再次收到时提示「二维码已刷新」并重新画 |
   | `open` | 开始等待：收到 `receivedPendingNotifications` 后再等 3 秒，或者连接打开后满 15 秒，以先到者为准，然后取快照 |
   | `close`，状态码 515 | 扫码后平台会主动断开连接，这是正常现象 [S27]：用同一份登录状态重新创建 socket，最多重建 3 次 |
   | `close`，状态码 401 | 平台拒绝了这次登录：报错退出（退出码 1），提示重新运行本脚本 |
   | `close`，状态码 440 | 另一个进程顶替了连接：提示先停止其它 dsh 进程或登录脚本，退出码 1 |
   | 其它 `close` | 提示连接关闭及状态码，退出码 1 |

5. 监听 `creds.update`，把更新合并进内存里的 `creds`；密钥由协议库直接写入 `keys`。
6. 取快照：`JSON.stringify({ creds, keys }, sdk.BufferJSON.replacer)`，其中 `keys` 是内存存储的全部条目。先 `end()`
   断开连接，再输出账号、JSON 和 `export` 行，退出码 0。
7. 整体超时到期退出码 1（连接打开之后不再受整体超时限制）；Ctrl+C 退出码 130。脚本始终用 `end()` 关闭，不调用 `logout()`。不读写任何文件。

`runLogin` 接受注入的 `loadSdk`、`renderQr`、`stdout`、`signal`、`sleep`、`now`，测试用替身
驱动整个过程，不需要终端，也不访问网络。

### 6.3 backend 启动时怎样使用凭据

见 §3.1 的启动顺序。运行中不重新读取环境变量；重新登录之后需要替换环境变量并重启 dsh。

## 7. 平台限制的应对

### 7.1 单条消息长度

没有查到 Baileys 路线的官方上限 [S21]。唯一的官方数字来自 Cloud API：文本消息最多 4096 个字符
[S41]，两条路线发出的都是 WhatsApp 的文本消息。选 **4000**（UTF-16 code unit）：

- 比 4096 留了一点余量。按 code unit 计数不小于按字符计数，所以每一段都不会超过 4096 个字符。
- 参考实现和旧实现用的都是 4000 [S21]。
- 选大了的代价不对称：一段过长会被平台拒绝，这段内容就丢了（本 backend 不重试）；选小了的代价
  只是气泡多一点。

### 7.2 回复预算与发送节奏

平台事实：Baileys 文档没有公布任何发送频率上限或封号阈值 [S25]；能确认的只有两点——收件人举报会
导致号码被封，没有任何发送节奏能让未经请求的消息变得安全 [S25]；不缓存的群成员列表查询容易触发
限流 [S24][S26]。

本 backend **不做限流，也不设本地的回复条数上限**：

- 这个 backend 只会在被固定的那一个聊天里、回复所有者或名单里的联系人，不会主动给其他人发消息；
  而平台担心的是未经请求的大量消息。
- 没有可以对照的平台数字。凭空定一个上限，超出后只会让输出丢失，而且没有任何证据表明这样可以
  降低封号风险。
- 实际做的两件事：缓存群成员列表，避免每条群消息都请求一次（§3.1）；`markOnlineOnConnect: false`。

README 写明：没有公布额度；一轮回复拆成很多条气泡时可能引起平台注意，可以用核心的
`outputIntervalSec` 合并气泡。封号风险的披露见 §10。

### 7.3 Markdown

WhatsApp 客户端的文字格式语法没有官方说明；调研只找到一份参考实现的转换规则 [S31]，以及一条
间接线索 [S56]（调研 §5）。

本 backend **不读取核心的 `markdown` 键，文本原样发送，不做任何转换**：

- 没有官方语法可以对照。按参考实现的规则转换，需要先识别并保护代码和 URL，否则代码里的下划线、
  星号会被改坏；这是最容易「把文本弄坏」的一步。
- `markdown` 的含义是「输出使用 markdown 模式」，它只改变核心输出文本的形状。核心默认
  `markdown: false`，输出是纯文本，backend 不需要为它做任何事。
- 客户端会不会把正文里的 `*`、`_`、`~` 渲染成格式，由客户端决定，backend 无法关闭。README 建议
  保持 `markdown: false`，并说明代码里的这些符号可能被客户端渲染（§10）。

## 8. 错误处理

尺度：记日志（核心的 `BackendLogger` 只有 `info` 和 `warn` 两级）、返回 `false`、让插件加载失败。
不自建重试框架。日志前缀 `[dsh-imi:backend:whatsapp]`，不打印二维码、凭据和消息正文。连接断开的
各种情况见 §3.1 的表，发送失败见 §4.3；下表只列其余的路径。

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context` 缺 `logger` 或 `input` | `start` 抛错 | 插件加载失败 |
| 配置键类型错误，或 `allowedUsers` 有不合法的项 | `start` 抛出带键名的错误 | 插件加载失败 |
| 没有设置环境变量 `DSH_IMI_WHATSAPP_CREDENTIALS` | `start` 抛错，信息里有变量名和登录脚本的运行方法；此时还没有导入 Baileys | 插件加载失败 |
| 没有安装 Baileys | `start` 抛出 `SDK_MISSING_MESSAGE`（§2.1） | 插件加载失败 |
| 环境变量不是登录脚本输出的 JSON | `start` 抛错并指出原因，不回显内容（变更设计 §2） | 插件加载失败 |
| 发送者不在 `allowedUsers` 里 | 忽略；不是所有者时记 warn（含发送者的 JID），每个发送者只记一次 | 日志 |
| 收到无法解密的消息 | 计数并节流告警，提示重新扫码、替换环境变量后重启（变更设计 §6） | 日志 |
| 固定窗口之外的聊天 | 静默忽略 | 无（README 的约定） |
| 单条入站消息处理时抛异常 | 记 warn，继续处理后面的消息 | 日志 |
| `input` 抛出或返回的 promise 被拒绝 | 记 warn | 日志 |
| 固定回执发送失败 | 只记 warn；窗口固定仍然生效 | 日志 |
| `stop` 时在途的 `send` 与回执 | `send` 返回 `false`；回执放弃 | 无 |
| 日志调用本身抛异常 | 吞掉 | 无 |

被拒绝的发送者只记一次日志：个人账号会收到所有联系人的私聊，每条都记会刷屏，也会把大量联系人
标识写进日志。第一次记录保留用户的 JID，够用来把对方加进名单。

## 9. 调研中「未确认」事项的取舍

| 事项 | 现状 | 本设计的取舍 | 出错时怎样知道 |
|---|---|---|---|
| Baileys 路线的单条消息长度上限 | 没有官方数字；Cloud API 是 4096 [S41] | 4000（§7.1） | 过长的分段被拒绝：该条 `send` 返回 `false`，日志有 warn |
| 发送频率上限与封号阈值 | 没有公布 [S25] | 不限流，缓存群成员列表（§7.2）；风险写进用户文档 | 无法检测；若发生，只能从日志里的发送失败或连接关闭看出来 |
| 登录凭据的有效期，手机长期不打开 WhatsApp 是否会被登出 | 没有说明 [S24] | 不假设有效期；以平台返回的 401 或 `qr` 为准，届时终止并提示重新登录 | 日志；收不到回复 |
| 状态码 405 的含义 | 只出现在参考实现的代码里 [S22] | 归入「其它断开」，退避重连；不提供修改 Web 版本号的配置 | 日志里反复出现同一个状态码；届时升级 Baileys |
| 群消息正文里提及的写法是 `@<数字>` | 参考实现的读法 [S21] | 按此剔除；剔除不到时正文里会多出一段 `@…`，不影响其余内容 | 模型看到的正文带有多余的 `@`；真机验收 |
| 平台是否把自己发出的消息回显给发送它的设备 | 没有说明。参考实现为此登记了发送时使用的 id [S21] | 按消息 id 丢弃（§3.6） | 最坏情况是自聊里把自己的回复当成输入，形成循环；真机验收专门检查 |
| 补投消息的时间戳与本机时钟的偏差 | 没有说明 | 允许 60 秒的偏差（§3.2） | 偏差更大时，断线期间的消息不被处理，用户需要重发 |
| 账号的 JID 别名是否齐全 | `lid` 与手机号形态可能只有一种 [S17] | 同时比较主地址和备用地址；都没有时按不匹配处理 | 自聊或名单里的联系人被忽略；日志里有被忽略的记录 |
| 同一个聊天的两种地址形态 | 未确认是否会同时出现 | 视为两个窗口 | 在另一种形态的聊天里发消息会重新固定窗口 |
| 重启后离线期间的消息能否解密 | 取决于环境变量里的快照是否带有相应的密钥，协议行为无法离线核实 | 接受可能丢失；出现时告警并提示重新扫码（变更设计 §6） | 日志里的「无法解密」告警 |
| 客户端的文字格式语法 | 没有官方说明 [S31][S56] | 不转换、不处理 | 代码里的符号可能被渲染；README 披露 |

入站的 `contextInfo.mentionedJid`、`quotedMessage`、`key.remoteJidAlt`、`key.participantAlt`、
`socket.user` 的字段和状态码映射，都已对照 v7.2.3 的源码确认存在 [D7]，
不再列为未确认。它们在真机上的实际取值仍由 §11 的真机验证检查。

## 10. 用户文档必须向用户披露的风险

`backends/whatsapp/README.md` 的「前置条件」「回复预算」「Markdown 渲染」「限制与安全注意事项」各节
必须写明下面各条。前三条必须单独、醒目地写出。

1. **使用非官方协议，账号可能被限制或封禁。** Baileys 是独立的开源库，通过「已关联的设备」功能
   连接 WhatsApp Web 的协议，与 WhatsApp 无关，也不受其支持；它的 FAQ 原话是「Use it at your own
   discretion — do not spam, and do not build stalkerware」[S23]。WhatsApp 没有公布触发封号的阈值
   [S25]。建议用备用账号体验，不要用承载重要联系的号码；因封号造成的损失由用户自行承担。
2. **登录账号的所有者能做的事，拿到这份凭据的人都能做。** 环境变量里的凭据相当于私钥：拿到它的人
   可以以这个号码收发消息 [S15][S25]。不要发给别人，不要提交到版本库，不要共享，注意不要把 `export`
   命令留在 shell 的历史记录里。
3. **`allowedUsers` 为空时只有所有者本人可以使用。** 要让别人使用，把对方的手机号或 JID 加进名单。
   名单里的人能驱动 agent，也能回复审批提示；在群里，回复和审批提示对全群可见，所以不要把窗口
   固定到不信任的群。`/set-window-here` 同样受名单约束。
4. **关联设备会收到这个账号全部聊天的消息。** dsh-imi 只处理名单里的发送者和固定窗口里的消息，
   其它消息读出发送者之后就丢弃；消息正文不写入磁盘，也不写进日志。
5. **解除关联的方法**：在手机的 WhatsApp → 设置 → 已关联的设备 里移除名为「dsh-imi」的设备。
   之后 dsh 日志会提示登录失效，需要重新登录才能继续使用。
6. **一份凭据同一时间只能给一个进程使用；重启后离线期间的消息可能无法解密。** 两个进程同时使用
   同一份凭据会互相顶掉连接（440）或产生无法解密的消息；登录脚本运行期间占用它正在登录的设备。运行期间
   更新的密钥只保存在内存里，dsh 重启后丢失，所以离线期间到达的消息可能无法解密，需要重新扫码；日志会告警。
7. **没有公布的发送额度。** 一轮回复拆成很多条气泡时可能引起平台注意；可以用 `outputIntervalSec`
   合并气泡。发送失败时核心会补一条「发送失败」的提示，连接断开时这条提示也发不出来。
8. **连接断开或登录失效时收不到回复。** 处理办法是看 dsh 日志：登录失效、要求重新扫码、连接被
   另一个进程顶替、有消息无法解密，日志里都会给出做法，处理后重启 dsh。dsh 没有运行时收到的消息不会被处理，需要
   重发。
9. **每次登录都会新增一台关联设备。** 重新登录后可以在手机上移除旧的 dsh-imi 设备。
10. **会话可能意外失效。** 登录失效时日志会提示重新登录；按 README 的步骤重新扫码、替换环境变量后重启即可。
11. **Markdown 不可控。** 客户端的格式语法没有官方说明；backend 不转换文本，也无法关闭客户端的
    渲染。保持 `markdown: false`；代码里的 `*`、`_`、`~` 可能被显示成格式。
12. **媒体只收图片 / 文件**（§14）：语音、视频、贴纸、位置、联系人只留一行占位；投票 / 模板 / 按钮整条忽略。只引用或回复登录账号
    而不 `@` 的群消息不会得到回应。
13. **单条长度按 4000 分段。** 长回复会拆成多条；分段可能把一个代码块切在两条消息之间。
14. **需要手动安装 Baileys。** 它不是 dsh-imi 的依赖；升级 dsh-imi 之后要重新安装。安装前了解它的
    许可证情况（§2.2）。
15. **日志里会出现被拒绝的发送者的手机号或 JID**（每个发送者一次，§8），这是为了让用户能把对方
    加进名单。
16. **失败的消息可能稍后才出现。** 发送超时的消息不一定没有发出；`send` 已经报告失败之后它仍可能
    送达。
17. **凭据的大小受环境变量上限约束；有些消息丢失不会有告警。** Linux 上单个环境变量的大小上限约为 128 KB，
    群和消息很多的账号，登录脚本输出的快照可能接近这个上限，超过时 dsh 进程无法启动。另外，协议库对「缺少密钥」
    这种解密失败只回送否定确认，不产生无法解密的占位消息，这类丢失不会有告警：收不到回复而日志里也没有告警时，
    同样可以重新扫码。

## 11. 测试计划

全部用 `node:test` 与 `node:assert/strict`，不访问网络，不安装、不导入真实的 Baileys。注入点：

- **`createRuntime` 的 `openSession`**：`tests/helpers.ts` 的 `createFakeSession()` 返回形如 `Session`
  的替身，记录 `sendText` 的调用，可以脚本化为成功、抛错或挂起（直到 `signal` 中止）；测试通过
  `emitOpen(user)`、`emitClose(code, qr)`、`emitMessage(raw, appended, undecryptable)` 触发回调。
  `createFakeSessionFactory()` 记录每次创建的顺序，可以脚本化为抛错。
- **`createRuntime` 的 `now`、`sleep` 与 `sendDeadlineMs`**：虚拟时钟的 `sleep(ms, signal)` 在测试推进
  时间之后才结束；截止时间用很小的 `sendDeadlineMs`。
- **`openSession` 的 `loadSdk`**：`session.test.ts` 注入一个假的 `BaileysModule`（`makeWASocket` 返回带
  `ev`、`user`、`sendMessage`、`end`、`groupMetadata` 的假 socket，以及 `BufferJSON`、`initAuthCreds`、`proto` 的替身）。
- **`runLogin` 的 `loadSdk`、`renderQr`、`stdout`、`sleep`、`now`**。
- `silentLogger()` 收集日志，供断言日志里有或没有某些内容。

对应 `backends/README.md` §6：

| §6 条目 | 用例 | 替身 |
|---|---|---|
| 入站过滤 | 自聊的消息（手机号形态、`lid` 形态、通过 `remoteJidAlt` 识别）各调用一次 `input`；名单里的联系人私聊进入；不在名单里的私聊不进入，同一个发送者只记一次 warn；`fromMe` 且不是自聊的私聊不进入；群里 `mentionedJid` 含登录账号才进入，不含时不进入；只引用登录账号的消息不进入；所有者从手机上在群里 `@` 进入；id 已登记的消息不进入；`status@broadcast`、频道不进入；`messageStubType` 非 0 不进入；纯图片进入，带说明文字的图片以说明文字为正文；只 `@` 登录账号且没有引用时不进入，带引用时 `input([], quote)`；五种类包装都能解出正文。**`allowedUsers` 为空时，不是所有者的私聊和群聊 `@` 都不进入核心，所有者的都会进入；无法解密的占位消息不进入核心并告警** | 假 session 推送构造的消息 |
| 引用拼装 | 得到 `> 引用\n正文`，只 `@` 登录账号回复时 `input([], quote)`；多行、CRLF、末尾空行、超过 1000 单元的截断；被引用的是纯图片时没有引用块；引用里的 `@` 保留；群里先剔除 `@` 再拼引用 | 同上 |
| 窗口固定 | 首条有效消息之后 `send` 发往该聊天；固定后其它聊天的消息不进入 `input`，也不改变 `send` 的目标；`/set-window-here` 在另一个聊天里重新固定并把回执发到新聊天，之后的 `send` 发往新聊天；带参数的 `/set-window-here now` 进入 `input`；引用回复时的命令也算；同一窗口重复执行也发回执；同一条命令被重复投递时只发一次回执；不在名单里的发送者发的命令被忽略；在途的 `send` 期间重新固定：旧目标收到剩余分段 | 假 session；检查 `sendText` 的目标 |
| 回执 | 文本是 `[窗口] 已固定在此处。`，目标是命令所在的聊天；发送失败只记 warn，之后的 `send` 仍发往新窗口；回执不调用 `input`；`stop` 时在途的回执被放弃；断线期间发出的命令在重连后被处理 | `sendText` 返回失败或挂起 |
| 发送 | 两条逻辑消息按调用顺序发出；9000 字符的消息分成 3 段、顺序不变、`join('')` 等于原文、每段不超过 4000；没有输出点、未 `start`、未连接、已 `stop` 时返回 `false`；`send(42)` 返回 `false`；`send('')` 返回 `true` 且不调用平台；`sendText` 抛错时返回 `false` 且不抛；`sendText` 挂起时截止时间到后返回 `false`，替身看到的 `signal` 已中止；部分分段失败时不再发后面的分段 | 假 session、虚拟时钟 |
| `stop` | `stop` 之后推送的消息不再调用 `input`；挂起的 `send` 在 `stop` 之后立即以 `false` 结束；等待重连延迟时 `stop`，不再创建连接；`end()` 被调用且只调用一次；`stop` 发生在建连期间时，刚建好的连接被关闭；`imi_backend_stop` 在未 `start` 时没有副作用 | 挂起的 `sendText` |
| `send` 不调用 `input` | 在 `await send()` 期间置标志，断言 `input` 从未在标志置位期间被调用 | `input` spy |

另外覆盖本设计特有的行为：

- **连接与重连**（`runtime-lifecycle.test.ts`）：`start` 在 `openSession` 返回后立即返回，不等 `open`；
  `open` 之前 `send` 返回 `false`、入站消息不进入 `input`；状态码 515 立即重连并记 warn，中间没有连上
  就连续收到 515 时最多重连 3 次，之后终止并记 warn，连上之后次数重新计算；408 按 1 秒、2 秒、4 秒
  退避，每一档在时间到之前不会重连，上限 30 秒，每次记 warn；`open` 之后延迟归零；401、403、411、419、440 和 `qr` 之后不再
  创建连接，记一条含处理办法的 warn，`send` 返回 `false`；重连时 `openSession` 抛错同样终止；日志里
  没有二维码的内容。
- **补投的消息**：断开期间到达的 `append` 消息（时间戳不早于断开时刻）在重连后被处理；时间戳早于
  断开时刻的不处理；dsh 启动之前的不处理；同一条消息先以 `notify` 收到、再以 `append` 补投时只处理
  一次；没有时间戳的 `append` 消息不处理。
- **`index.test.ts`**：只导出三个合同函数；缺 `logger` 或 `input` 时抛错；没有设置凭据环境变量时 `start`
  抛出含变量名和登录命令的错误，并且此时没有尝试导入 Baileys；没安装 Baileys 时（本仓库的测试环境就是如此）
  `start` 抛出含 `npm install @whiskeysockets/baileys@7.2.3` 的错误；`start` 失败之后 `send` 返回 `false`、`stop`
  没有副作用、可以再次 `start`；源码检查：`src/`、`login/` 的 `.ts` 不引用文件系统，也不含凭据目录、凭据文件或
  协议库文件式存储的名字。「运行中重复 `start` 抛错」需要先成功启动，离线测试覆盖不到。
- **`session.test.ts`**：传给 `makeWASocket` 的选项与 §3.1 的表一致，`auth` 就是传入的登录状态；`connection.update`
  的 `open`、`close`、`qr` 分别转成 `open`、`close`、`close`（`qr = true`）回调，每次连接的 `close` 只回调一次；
  `messages.upsert` 把 `notify` 转成 `message(raw, false, false)`、`append` 转成 `message(raw, true, false)`，
  `messageStubType` 等于协议库 CIPHERTEXT 枚举值的消息以 `undecryptable = true` 转交；`sendText` 把 `messageId`
  传给 `sendMessage`；`creds.update` 的内容合并进 `auth.creds`；`end()` 之后不再转发事件，并且不调用 `logout`；
  群成员列表在有效期内只向 socket 请求一次；内存密钥存储的 `get`、`set`（含 `null` 删除）、`clear`、`listIds`、
  `dump`；`restoreAuth` 还原二进制数据、拒绝不是快照的内容且不回显它。
- **无法解密与两个实例**（`runtime-inbound.test.ts`、`runtime-lifecycle.test.ts`）：第一条立即告警，之后 60 秒内
  不再告警，累计数正确，补投的占位消息同样计数，其它占位消息不告警；两个 runtime 各用自己的 `auth`，密钥互不
  可见，重连时复用同一个 `auth`；无法解密的告警在距离上一条 59,999 毫秒时不再记录、满 60 秒才记录，累计数在重连之后
  不清零。
- **`config.test.ts`**：`allowedUsers` 的默认值；手机号（带与不带 `+`）和三种 JID 写法的归一与去重；
  不合法的项抛出含键名的错误且错误信息不含该项的内容；类型错误；`credentialsText` 未设置或只有空白时抛错，
  设置时原样返回内容。
- **`inbound.test.ts`**：`normalizeJid` 对设备后缀、大小写、`@c.us` 的处理和无效输入；`fromMe` 的四种
  情况；`stripAccountMentions` 删除所有 `@<登录账号>`、保留其他人的 `@`、不误删
  `foo@1234567890.com`；`isWindowCommand` 对带参数、多行、前后空白、大小写不同的输入。
- **`login.test.ts`**：`qr` → 配对 → `515` 重建 socket → `open` → `receivedPendingNotifications` 的主路径输出
  账号的脱敏形式、单行 JSON 和 `export` 行，`export` 行的值与 JSON 相同，快照包含连接打开之后写入的密钥和
  凭据，先断开连接再输出，从不调用 `logout()`，`HOME` 和工作目录里没有新增文件；收到通知后再等 3 秒，这期间写入的
  密钥也进入快照；等待期间以 515 断开时取消等待，重连后重新等待；`open` 之后没有等到通知时 15 秒后仍然输出；
  连接打开之后不再受整体超时限制；单引号按 POSIX shell 的写法转义；没安装 Baileys 时退出码 1 并给出安装命令；`401` 时提示重新运行本脚本；`440` 时
  提示先停止其它进程；`515` 超过 3 次退出；整体超时；以子进程运行 `--help`：退出码 0、打印用法、不产生文件。

真机验证（需要扫码，不纳入 `node --test`）：扫码后用环境变量启动 dsh 并自聊收发，确认没有把自己的回复
当成输入；重启 dsh 后再收发一条，确认没有「有消息因为无法解密而丢失」的告警；登录后重启 dsh，让一个新的联系人
发消息，确认能够解密；记录登录脚本输出的凭据的大小（Linux 上单个环境变量的大小上限约为 128 KB）；用两个账号各登录一次，启动两个
dsh 进程，各自收发正常；超过 4000 字符的回复分段正确；引用回复；私聊里的名单匹配；群里 `@` 的判定与 `@` 的剔除
（手机号形态和 `lid` 形态各试一次）；`/set-window-here`；断网后重连并补处理断线期间的消息；在手机上移除关联
设备后日志提示重新登录。

## 12. 与 `backends/README.md` 或合同不一致的地方

1. **`allowedUsers` 为空表示「只响应所有者本人」，不是「不限制」。** 合同 §5 的默认规则是空即不限制，
   但允许该 backend 的文档另有说明；本 backend 的 README 另有说明。WhatsApp 个人账号能给任何人发消息，
   不限制时，任何联系人都能驱动 agent、回复审批提示，也能用 `/set-window-here` 把窗口固定到自己的
   聊天里。使用场景是「所有者自己用」，所以默认只响应所有者，要放开就把对方加进名单。本 backend
   不提供「允许所有人」的写法。
2. **`allowedUsers` 按手机号或 JID 匹配。** 合同 §5 规定非空时按该 backend 文档定义的用户标识匹配，
   本 backend 定义的标识是手机号或 JID（WhatsApp 用 JID 识别用户），与合同一致。README 写明怎样
   填写（§6.1 第 6 步）。
3. **登录失效时不自动重试。** 合同 §4 把「认证失败重试」列为 backend 的职责。401 表示关联设备已被
   移除 [S15]，用同一份凭据重试没有意义；本 backend 停止重连并记日志，由用户重新登录（§6.1 第 7 步）。
WhatsApp 的多设备协议要求客户端在两次连接之间保持同一份登录凭据和会话密钥 [S15]；它们现在以快照的形式放在
环境变量里，与合同 §8 一致。

除以上三处外，其余都与 README 和合同一致。与旧实现相比：去掉了 `accessMode` 及其「开放」模式
（§3.3）；发送超时不再关闭连接（§4.3）；发送与回执不再共用内部串行链（README §4 明确两者不串行）；
不再有排队、取消和连接代际的状态；群成员列表加了缓存；断线期间到达的消息会在重连后补处理；
`allowedUsers` 为空时的含义从「只响应自聊」变为「响应所有者本人」（多了所有者在群里 `@` 的情况）。

## 13. 补充来源

源码均指 Baileys 仓库 `v7.2.3` 标签（`packages/baileys/src/` 下）；网页的访问日期为 2026-12-18。

- [D1] https://baileys.wiki/concepts/socket-config.md （`browser`、`markOnlineOnConnect`、`syncFullHistory`、
  `getMessage` 与 `recentMessageCache`、`cachedGroupMetadata`、超时与心跳的默认值、Message secrets）
- [D2] https://baileys.wiki/authentication/session-management.md （`useMultiFileAuthState`、Stream error
  status codes、完整重连示例、文件式存储不建议用于生产）
- [D3] https://baileys.wiki/authentication/qr-code.md （Basic setup、Scan the QR code）
- [D4] https://baileys.wiki/advanced/troubleshooting.md （Connection keeps dropping、Messages failing to
  send、Group messages failing or being slow、Session expired）
- [D5] `Utils/use-multi-file-auth-state.ts`（协议库自带的文件式存储。本 backend 已经不再使用它，只在对照密钥存储的
  接口语义时参考）
- [D6] https://registry.npmjs.org/@whiskeysockets/baileys/latest （7.2.3 的包元数据：`type: module`、
  `main`、`engines`、依赖与可选依赖、`preinstall`）
- [D7] `Socket/messages-recv.ts`（带 `offline` 属性的消息以 `append` 类型投递、`messageTimestamp` 的
  来源）、`Socket/messages-send.ts`（`emitOwnEvents` 的作用、发送接口的 `messageId` 选项）、
  `Types/Socket.ts`、`Types/Contact.ts`（`SocketConfig` 的选项、`user` 的字段）
- 密钥存储接口、`creds.update`、`BufferJSON` 和 CIPHERTEXT 的核实来源，以及 protococktail 包里 CIPHERTEXT 的数值，
  见 [`whatsapp-env-credentials.md`](whatsapp-env-credentials.md) §8。

## 14. 媒体与引用设计（2026-12-20 追加）

> 状态：**已实现（2026-12-20）**，与本节伪码的出入记在 [§14.11](#1411-实现偏离)（lead 已定的 5 条列在 §14.1；拍板结果见 §14.10）。事实依据是 [研究 §9](../research/whatsapp.md#9-媒体与引用baileys-事实与参考2026-12-20-补查)
> （下文 `[S57]`–`[S65]` 沿用该文编号；§14.13 列出本节直接依赖的条目）。合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；
> 总设计 [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与 [discord §11](../../discord/docs/design/discord.md#11-媒体与引用设计2026-12-20-追加)、
> [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加)、[feishu §13](../../feishu/docs/design/feishu.md#13-媒体与引用设计2026-12-20-追加)、
> [qq §12](../../qq/docs/design/qq.md#12-媒体与引用设计2026-12-20-追加)、[wecom §11](../../wecom/docs/design/wecom.md#11-媒体与引用设计2026-12-20-追加) 对齐，本节只写 WhatsApp 特有的部分。
>
> **来源限制**：本机未安装 Baileys（§2.2 要求用户手动安装），本节引用的 SDK 行为来自 `v7.2.3` 标签的源码（研究 §9.1），实现时用 `src/tsconfig.verify.json` 对着真实类型再核一遍。

### 14.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**。入站 `imageMessage`（含 `caption` 作正文）→ 下载整读 → `{ type:'image', data, mediaType: mimetype, name? }`；
   `documentMessage`（`fileName`）→ `mimetype` 以 `image/` 开头的当图片整读，其它流式 `context.stage(name, stream)` → `{ type:'file', path, name }`；
   `extendedTextMessage` / `conversation` 只取文字。`videoMessage` / `audioMessage` / 语音 / 贴纸 / 位置 / 联系人等**不下载**，气泡里留一行 `[视频]` / `[语音]` / `[贴纸]` / `[位置]` / `[联系人]`
   （有正文取正文，否则纯占位也算一次输入）。下载失败 → 占位。
2. **引用**：`contextInfo.quotedMessage` 若含 `imageMessage` / `documentMessage`，同样下载进 quote 气泡；需要拼 `{ key: { remoteJid, id: stanzaId, participant }, message: quotedMessage }`
   才能用 `sock.downloadMediaMessage`（并带 `reuploadRequest`）；`stanzaId` 缺失时退化为 `sock.downloadContentFromMessage` 直下。现有引用文字取法（§3.5）不变。
3. **出站**：image / file → `sock.sendMessage(jid, { image | document: { stream: createReadStream(path) }, mimetype, fileName }, { messageId, mediaUploadTimeoutMs })`——
   **`WAMediaUpload` 接受 `{ stream: Readable }`**（研究 §9.5），所以**流式，不触发整读例外**；caption **不合并**（文字单独发）；失败原位占位继续、返回 `true`；
   媒体消息同样走现有的 `messageId` 回声抑制与 `SEND_DEADLINE_MS` 预算（媒体按数追加，§14.6）。
4. **过滤**（白名单 / 自聊 / 私聊 / 群 @ / 窗口 / 命令截获）全部在同步段完成，通过后才进到达序链下载；下载在链上串行。
5. **不做**：语音、视频、贴纸的下载与发送；相册；HD 双上传；出站引用；重试、断点、清理、媒体缓存。

### 14.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/inbound.ts` | `CONTEXT_KEYS` 不变；`extractText` 不变（已取三种 caption）；新增 `mediaKind(content)`、`MediaRef`、`Quote`、`quoteOf(contextInfo)`；`InboundResult` 的 `accept` 多 `media: MediaRef[]`，`quote: string` 改为 `quote: Quote \| null`；丢弃条件从 `rawBody === ''` 改为 `rawBody === '' && media.length === 0 && !hasPlaceholder && quote === null`（两道门）；`quotedText` 不变 |
| `src/session.ts` | `Session` 多 `downloadMedia(message, { signal })`（下载 ctx 在内部拼）；`WASocket` 声明多 `downloadMediaMessage` / `updateMediaMessage`；`sendText` 改为 `send(jid, content: SendContent, { messageId, signal, mediaUploadTimeoutMs? })` |
| `src/baileys.d.ts` | 按上面补 `WAMediaUpload`、`downloadMediaMessage` 签名、`updateMediaMessage`、`sendMessage` 的媒体内容与 `mediaUploadTimeoutMs` 选项（仍只声明用到的部分） |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`RuntimeDeps` 多 `stage: StageFn`、测试缝 `downloadTimeoutMs?` / `mediaBudgetMs?` / `mediaUploadTimeoutMs?`；`handle` 保持同步，下载放进到达序链 `inboundTail`（§14.4）；文字 / 媒体 / 回执共用单原语 `deliverContent`（§14.6）；新增 `processInput` / `toBubble` / `materialize` / `load` / `sendMedia` / `uploadFile`；`stop()` 中止在途下载；新增常量（下表） |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 已在 `start` 校验，`index.ts:31`）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import（`index.ts:8`）与调用（`:59`） |
| `backends/shared/src/bubble.ts` | 不变：`mediaPlaceholder(part)`（`bubble.ts:15-17`）直接 import |
| `src/config.ts` | 不变 |

类型（`inbound.ts`）：

```ts
/** 一条消息里的一个媒体，顺序固定：WhatsApp 一条消息最多一个媒体，这里是数组只为与其它 backend 同形、并容纳 §14.9 之外的扩展。 */
export type MediaRef =
  | { kind: 'image'; mediaType: string; name?: string }                 // imageMessage，或 documentMessage 且 mimetype 以 image/ 开头
  | { kind: 'file'; mediaType: string | undefined; name: string }       // 其它 documentMessage；name 缺省 'file'（与 Baileys 发送侧缺省一致）
  | { kind: 'notice'; text: string }                                    // video / audio / sticker / location / contact …：不下载，留一行占位
/** 被引用消息：text 已按 §3.5 归一 / 截断（可为空串），media 是它的媒体；两者皆空时 quoteOf 返回 null。 */
export interface Quote { text: string; media: MediaRef[] }
/** 拆包装后的内容 → 媒体引用；没有媒体时返回 []。 */
export function mediaKind(content: unknown): MediaRef[]
/** contextInfo（对象 / null）→ Quote | null。 */
export function quoteOf(contextInfo: Record<string, unknown> | null): Quote | null
```

类型（`session.ts`）：

```ts
export type DownloadContext = { reuploadRequest: (message: unknown) => Promise<unknown>; logger: RuntimeLogger }
export interface Session {
  /** 发送一条内容：`{ text }`、`{ image: { stream }, mimetype }`、`{ document: { stream }, mimetype, fileName }`；signal 中止时立即 reject。 */
  send(jid: string, content: Record<string, unknown>, options: { messageId: string; signal: AbortSignal; mediaUploadTimeoutMs?: number }): Promise<{ key?: { id?: string } } | undefined>
  /** 下载一条媒体消息（需要 `{ key, message }`），固定用 'stream'（本 backend 不需要 'buffer'）；ctx 给了 reuploadRequest 时 404 / 410 会自动请求重传。 */
  downloadMedia(message: unknown, options: { signal: AbortSignal }, ctx: DownloadContext): Promise<Readable>
  /** 只下载内容（引用快照没有 key 时用）。 */
  downloadContent(content: unknown, options: { signal: AbortSignal }): Promise<Readable>
  end(): Promise<void>
}
```

`createRuntime` 的参数多两个注入（`import type { StageFn } from '../../../src/backends.js'`）：`stage: StageFn`；可选测试缝 `downloadTimeoutMs?`、`mediaBudgetMs?`、
`mediaUploadTimeoutMs?`（缺省即下表常量，不进配置）。`Readable` 用 `node:stream` 的类型。

新增常量（`runtime.ts`，与 §5.3 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 单个入站媒体「拿到流 + 读完」的总上界（与 discord / feishu / qq / wecom 一致；dsh-im 取 15 s 但它只下 5 MB 的图）；每次 `load` 各自计时 |
| `IMAGE_MAX_BYTES` | 16 MiB（16 777 216） | 出站图片上限（社区常见值、未经官方证实；Cloud API 官方数字是 5 MB [S65]，客户端路线未查到，拍板点 2 取偏高值）；`stat.size` 超过即占位，不读文件；真超限由平台拒绝 → 占位 |
| `FILE_MAX_BYTES` | 100 MiB（104 857 600） | 出站文件上限（同上） |
| `MEDIA_UPLOAD_TIMEOUT_MS` | 120 000 | 传给 `sendMessage` 的 `mediaUploadTimeoutMs`：Node 上是**空闲**超时（60 秒无网络活动切主机）[S64]，本 backend 放宽到 120 秒；dsh-im 同值 [S63] |
| `MEDIA_BUDGET_MS` | 120 000 | 每个媒体部件给本次 `send` 追加的截止时间（discord / wecom 同值）；拍板点 3 |
| `INBOUND_IMAGE_MAX_BYTES` | 50 MiB | 入站图片整读的本地护栏（= DSH 单图上限，合同 §16）；超过 → 占位 `[图片: 超过 50 MB]`。不靠 `fileLength` 预判 |

`SEND_DEADLINE_MS`（60 s）仍是纯文字气泡的总预算；带媒体时按 §14.6 追加。入站文件不设本地上限（流式，受 `DOWNLOAD_TIMEOUT_MS` 兜底）。

### 14.3 入站：消息形状 → 气泡

`normalizeInbound` 第 1–4 步不变（§3.2）；第 5 步「拆掉包装后取不到正文 → 忽略」改为：

```ts
const content = unwrapContent(raw.message)
const rawBody = extractText(content)                 // 不变：conversation / extendedTextMessage.text / 三种 caption
const media = mediaKind(content)                     // 新增：纯函数，只看字段形状
const quote = quoteOf(contextInfoOf(content))        // 引用在判空之前先算：正文空但引用有内容也是输入
if (rawBody === '' && media.length === 0 && quote === null) return IGNORE   // 协议消息、表情回应、投票、模板按钮等（它们没有 contextInfo）
```

`mediaKind(content)`（一条消息最多一个媒体，顺序就是它在消息里的位置）：

| 拆包装后的内容 | → `MediaRef` | 备注 |
|---|---|---|
| `imageMessage` 是对象 | `{ kind:'image', mediaType: <mimetype 小写，去 `;` 参数；缺失 → 'image/jpeg'>, name?: undefined }` | 图片没有文件名；`viewOnce` 不区分（dsh-im 单独处理一次查看，本设计不做，§14.9） |
| `documentMessage` 是对象，`mimetype`（小写）以 `image/` 开头 | `{ kind:'image', mediaType, name: fileName \| undefined }` | 当图片发（「以文档形式发图」是 WhatsApp 的常见操作；dsh-im 同样处理 [S63]） |
| `documentMessage` 是对象，其它 | `{ kind:'file', mediaType: mimetype \| undefined, name: fileName 非空时，否则 'file' }` | 与 Baileys 发送侧缺省 `'file'` 一致 [S59] |
| `videoMessage` / `ptvMessage` | `{ kind:'notice', text:'[视频]' }` | 不下载 |
| `audioMessage` | `{ kind:'notice', text:'[语音]' }` | 不下载（即使是音乐文件） |
| `stickerMessage` | `{ kind:'notice', text:'[贴纸]' }` | 不下载 |
| `locationMessage` / `liveLocationMessage` / `contactMessage` / `contactsArrayMessage` | `{ kind:'notice', text:'[位置]' / '[联系人]' }` | 只留一行；这些类型没有 caption |
| `pollCreationMessage*` / `templateMessage` / `buttonsMessage` / `interactiveMessage` | `[]` | 整条忽略（拍板点 1：不留占位）；它们没有 caption，所以正文也为空 |
| `albumMessage` | `[]`（相册预告，没有媒体） | 各张图是独立消息，各自进链 |
| 都没有 | `[]` | |

- **丢弃条件**：`rawBody === '' && media.length === 0 && quote === null` 才忽略；第 7 步剔除 `@` 后的第二道门同样加 `quote === null`。纯图片、纯文件、纯视频（`[视频]`）、只 `@` 账号回复一条消息都是有效输入（合同 §5）。
- **气泡固定为「文字在前、媒体在后」**：WhatsApp 的 caption 与媒体在同一个结构体里，没有交错信息。文字在前的理由与 discord §11.3 相同（`bubble[0]` 是 text 才能让
  `/pending add 看看这个` + 图走投递路径，media.md §4.5）。
- **群里的 @ 判定不变**：`contextInfo` 从 `extendedTextMessage` / `imageMessage` / `videoMessage` / `documentMessage` 上取（`CONTEXT_KEYS`，`inbound.ts:16`），图片带 caption 并 @ 账号时
  `mentionedJid` 在 `imageMessage.contextInfo` 上 [S62]。`stripAccountMentions` 作用于 caption。
- **命令截获不变**：`/set-window-here` 看剔除 @ 后的正文；带图片的命令同样截获、不下载、不调 `input`（README §4）。

| 消息形状 | `body` | `media` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | 字 | `[]` | `[text]` | 与今天相同 |
| 纯图片（`imageMessage`，无 caption） | `''` | `[image]` | `[image]`（`data` 是解密后的字节，`mediaType` = mimetype） | 有效输入，固定窗口 |
| 图 + caption | caption | `[image]` | `[text, image]` | 文字在前 |
| 文件 + caption（`documentMessage`，`application/pdf`） | caption | `[file]` | `[text, file]`（`path` 来自 `stage`，`name` = `fileName`） | 带说明文字的文件以 `documentWithCaptionMessage` 包装出现（§3.2 已拆） |
| 纯文件 | `''` | `[file]` | `[file]` | |
| 「以文档发图」（`documentMessage`，`image/png`） | 可有 | `[image]` | `[text?, image]` | 当图片 |
| 群里 `@账号` + 图 | 剔除后的 caption（可为空） | `[image]` | `[image]` / `[text, image]` | `mentionedJid` 判定不变 |
| 视频 + caption | caption | `[notice('[视频]')]` | `[text('caption\n[视频]')]` | 不下载 |
| 纯语音 / 纯贴纸 | `''` | `[notice]` | `[text('[语音]')]` | 纯占位也算一次输入（lead 第 1 条） |
| 图片下载失败 | 字 | `[image]` | `[text('字\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`toBubble`）；原因只进日志 |
| 纯图下载失败 | `''` | `[image]` | `[text('[图片: 平台不支持下载]')]` | 仍调 `input`、仍固定窗口 |
| 文件下载失败 / `stage` reject | `''` | `[file]` | `[text('[文件 <name>: 平台不支持下载]')]` | |
| 入站图片超过 50 MiB | `''` | `[image]` | `[text('[图片: 超过 50 MB]')]` | 读到上限就中止流 |
| 正文恰为 `/set-window-here`（可带图） | 命令 | — | 不调 `input`，不下载 | 同步段截获 |
| 引用一张图 +「这是什么」 | 字 | `[]` | `input([text], [image])` | §14.5 |

### 14.4 入站：到达序链与下载 / stage

**到达序 Promise 链。** 今天 `handle` 从入口到 `input()` 全程同步（`runtime.ts:171-206`），`messages.upsert` 的每条消息同步处理完再处理下一条（`session.ts:331-338`）。
下载是异步的，合同 §2 要求「异步处理仍按到达序调用 `input`」，所以把「下载 → stage → input」放进一条链；`handle` 本身**仍同步**：去重、补投时间、`allowedUsers`、
自聊 / 群 @ 判定、`/set-window-here` 截获、窗口过滤 / bootstrap 都留在这个同步段里，只有已接受的消息才进链。

```ts
let inboundTail: Promise<void> = Promise.resolve()      // createRuntime 体内建一次
const inboundAbort = new AbortController()               // stop() 时 abort

function handle(raw: unknown, appended: boolean, undecryptableMessage: boolean): void {   // 同步，签名不变
  if (stopped || !connected || account === null) return
  if (undecryptableMessage) { noteUndecryptable(); return }
  try {
    if (appended) { …与 §3.2 第 1 步相同… }
    const result = normalizeInbound(raw, { account, allowedUsers, recentIds })
    if (result.action === 'reject') { warnRejected(result); return }
    if (result.action === 'ignore') return

    if (isWindowCommand(result.body)) { …与 §3.7 相同：记 id、固定、回执… return }
    if (pin !== null && pin !== result.chat) return
    remember(recentIds, result.id, RECENT_IDS_MAX)
    if (pin === null) pin = result.chat
    info(`已接受一条消息（${result.kind}）`)
    const sock = session                                   // 下载绑定到接受时的连接：重连后不换新连接下载旧消息
    inboundTail = inboundTail
      .then(() => processInput(sock, result, raw))
      .catch((error) => warn(`处理入站消息失败（${reasonOf(error)}）`))
  } catch (error) {
    warn(`处理入站消息失败（${reasonOf(error)}）`)
  }
}

async function processInput(sock: Session | null, result: Accepted, raw: unknown): Promise<void> {
  if (sock === null) return
  const media = await materialize(sock, raw, result.chat, result.media)
  const quoteMedia = result.quote === null ? [] : await materialize(sock, raw, result.chat, result.quote.media, /* quoted */ true)
  if (stopped) return                                      // stop 之后不再 input
  const quote = result.quote === null ? [] : toBubble(result.quote.text, quoteMedia)
  callInput(toBubble(result.body, media), quote)
}
```

链保证一条处理完（含下载、`stage`、`input`）才处理下一条；代价是 media.md §2.1 已接受的：一个大文件的下载会推迟同一 backend 之后的输入（含 `/status`）。
`/set-window-here` 的截获与回执在同步段，不经链。「已接受一条消息」日志移到链之前，语义仍是「通过了全部过滤」。

**段 → 气泡**（与 discord §11.4 同形）：

```ts
/** 文字（非空时）在前、媒体按序在后；占位文字与前面的文字合并（合同 §16：不出现连续 text）。 */
function toBubble(text: string, media: readonly BubblePart[]): Bubble {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const part of media) {
    const last = parts.at(-1)
    if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
    else parts.push(part)
  }
  return parts
}

/** notice 直接变文字；image / file 逐个下载，任一失败只让该部件变成一行占位文字。 */
async function materialize(sock: Session, raw: unknown, chat: string, refs: readonly MediaRef[], quoted = false): Promise<BubblePart[]> {
  const parts: BubblePart[] = []
  for (const ref of refs) {
    if (stopped || inboundAbort.signal.aborted) break
    if (ref.kind === 'notice') { parts.push({ type: 'text', text: ref.text }); continue }
    try { parts.push(await load(sock, raw, chat, ref, quoted)) }
    catch (error) {
      if (stopped || inboundAbort.signal.aborted) break                 // stop 打断的下载不记 warn
      warn(`入站${ref.kind === 'image' ? '图片' : `文件 ${ref.name}`}下载失败（${reasonOf(error)}）`)   // 原因只进日志
      parts.push({ type: 'text', text: ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name}: 平台不支持下载]` })
    }
  }
  return parts
}
```

**`load`：构造下载用的消息形态**。`sock.downloadMediaMessage` 要 `{ key, message }`（研究 §9.3）：

```ts
/** 正文媒体：整条原始消息就是 WAMessage（key 来自平台）。引用媒体：拼一个 key（§14.5）。 */
function downloadable(raw: unknown, chat: string, quoted: boolean, contextInfo: Record<string, unknown> | null): { message: unknown; key?: unknown } | null {
  const content = unwrapContent((raw as { message?: unknown }).message)
  if (!quoted) return { message: content, key: (raw as { key?: unknown }).key }
  const quotedContent = unwrapContent(contextInfo?.quotedMessage)
  const stanzaId = typeof contextInfo?.stanzaId === 'string' ? contextInfo.stanzaId : undefined
  if (quotedContent === null || !isRecord(quotedContent)) return null
  if (stanzaId === undefined) return { message: quotedContent }            // 没有 key：只下载不重传
  const participant = typeof contextInfo?.participant === 'string' ? contextInfo.participant : undefined
  return {
    message: quotedContent,
    key: { remoteJid: chat, id: stanzaId, participant, fromMe: participant !== undefined && account.jids.has(normalizeJid(participant) ?? '') },
  }
}

async function load(sock: Session, raw: unknown, chat: string, ref: MediaRef, quoted: boolean): Promise<BubblePart> {
  const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])   // 每个媒体各自计时，覆盖整个正文
  const target = downloadable(raw, chat, quoted, quoted ? contextInfoOf(unwrapContent((raw as { message?: unknown }).message)) : null)
  if (target === null) throw new Error('quoted message has no downloadable content')
  const ctx = { reuploadRequest: (message: unknown) => sock.updateMediaMessage(message), logger }
  const stream = target.key === undefined
    ? await sock.downloadContent(target.message, { signal })
    : await sock.downloadMedia({ key: target.key, message: target.message }, { signal }, ctx)
  const body = stream as Readable
  if (ref.kind === 'image') {
    // 图片整读：字节进内存可接受（media.md §4.1）；本地护栏 50 MiB，超过即中止流
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of body) {
      const data = Buffer.from(chunk as Uint8Array); size += data.length
      if (size > INBOUND_IMAGE_MAX_BYTES) { body.destroy(); throw new Error(`image exceeds ${INBOUND_IMAGE_MAX_BYTES} bytes`) }
      chunks.push(data)
    }
    return { type: 'image', data: new Uint8Array(Buffer.concat(chunks, size)), mediaType: ref.mediaType, ...(ref.name === undefined ? {} : { name: ref.name }) }
  }
  const path = await stage(ref.name, body)                               // Readable 原样交核心落盘，不聚合；不 setEncoding
  return { type: 'file', path, name: ref.name }
}
```

- **超时覆盖整个正文**：`AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)` 与 `inboundAbort.signal` 合成后交给 `downloadMediaMessage` 的 `options.options.signal`（它传给 `fetch`，
  研究 §9.3）；拿到流之后由 `for await` / `stage` 消费，超时让 `fetch` 的 body 流报错 → `stage` 以流错误 reject（合同 §16：核心不留半写文件）→ `load` 抛 → 占位。
  Baileys 的 MAC 校验在流末尾（研究 §9.3），**只有读到结束没有错误才算成功**——`for await` 与 `stage` 都会传播这个错误。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：`load` 抛 → 占位。
- **MAC 失败、404 / 410 重传后仍失败、解密密钥缺失**（`Cannot derive from empty media key`）都是 `load` 抛错 → 占位；日志里有 Boom 的消息文本，不含消息内容。
- **重传的 `key.fromMe`**：被引用消息是本账号自己发的时 `participant` 是本账号，`fromMe: true`；否则 `false`。拼错时手机找不到原消息，重传失败 → 占位，不影响其它部件。
- **连接绑定**：`processInput` 用接受时的 `session`；连接在下载中断开时 `session.send` / `downloadMedia` 已有的 `ended` 检查（`session.ts:342`）让下载 reject → 占位。
- **`stop()`**：`stopped = true` → `inboundAbort.abort()` → 在途下载随之中止；`processInput` 在 `input` 前再查一次 `stopped`。`stop` 不等链；已 `stage` 的文件由核心在 shutdown 时随进程目录删除。
  `stop` 的其余行为（§4.5）不变。

### 14.5 入站：引用带图

- `quoteOf(contextInfo)`：不是对象 → `null`；否则 `{ text: quotedText(contextInfo), media: mediaKind(unwrapContent(contextInfo.quotedMessage)) }`
  （`quotedText` 与 §3.5 相同：换行归一、去尾空行、1000 截断、不加 `> `；被引用的是纯媒体时 `text === ''`）；`text === '' && media.length === 0` → `null`
  （合同 §6：引用内容缺失时省略）。`quotedMessage` 缺失（被引用消息已撤回、只剩系统提示）也是 `null`，不记日志。
- quote 气泡 = `toBubble(quote.text, quoteMedia)`：引用纯文字 → `[text]`（与今天一致）；引用一张图 → `[image]`；引用「caption + 图」→ `[text, image]`；引用文件 → `[file]`；
  引用里的媒体下载失败 → quote 气泡里留占位（模型看到 `> [图片: 平台不支持下载]`）；引用视频 / 语音 → `> [视频]`。
- **下载形态**：引用快照只有内容没有 `key`，`load(quoted = true)` 用 `downloadable` 拼出 §14.4 的 `{ key: { remoteJid: 当前聊天, id: stanzaId, participant, fromMe }, message }`，
  让 `sock.downloadMediaMessage` 在 404 / 410 时能用 `reuploadRequest` 请求发送方手机重传（研究 §9.4）。`stanzaId` 缺失 → `sock.downloadContentFromMessage` 直下、不重传。
- **跨聊天引用**：`contextInfo.remoteJid`（字段 4）只在引用另一聊天的消息时出现（Baileys 出站同样如此，研究 §9.4）；本设计**忽略它**，`remoteJid` 一律取当前聊天——
  跨聊天引用在 WhatsApp 客户端里罕见，且重传只是兜底，拼错时退化为下载失败 → 占位。
- **下载顺序**：正文媒体 → 引用媒体，串行，各自 60 s。引用里的媒体是**被引用消息**的内容，不与本条的媒体合并。
- **`remoteJid` 是群时 `participant` 必填**：群里引用别人的消息，`participant` 是原作者；缺失时 `downloadable` 仍拼 `{ remoteJid, id, fromMe: false }`，重传可能失败，下载不受影响。
- **出站引用不做**（§1.3 不变）：Baileys 的 `quoted` 选项可用（研究 §9.4），但本 backend 的输出不是对某条消息的回复。

### 14.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`；`!Array.isArray(bubble)` → `false`，`bubble.length === 0` → `true`（对应今天的空字符串）。输出点快照与 §4.1 相同
（`target = pin`，开始时读取一次）。截止时间在 §4.3 的 60 s 之上按媒体数追加：

```ts
async function send(bubble: Bubble): Promise<boolean> {
  if (!started || stopped || !connected || pin === null || !Array.isArray(bubble)) return false
  if (bubble.length === 0) return true
  const target = pin
  const sock = session
  if (sock === null) return false
  const mediaCount = bubble.filter((part) => part.type !== 'text').length
  const controller = new AbortController()
  active.add(controller)
  const timer = setTimeout(() => controller.abort(), sendDeadlineMs + mediaBudgetMs * mediaCount)   // 媒体按数追加；拍板点 3
  timer.unref?.()
  try {
    for (const part of bubble) {
      if (controller.signal.aborted) return false
      if (part.type === 'text') { if (!(await deliverText(sock, target, part.text, controller.signal))) return false; continue }
      const outcome = await sendMedia(sock, target, part, controller.signal)        // 'sent' | 'placeholder' | 'gave-up'
      if (outcome === 'gave-up') return false
      if (outcome === 'placeholder' && !(await sendChunk(sock, target, mediaPlaceholder(part), controller.signal))) return false
    }
    return true
  } finally {
    clearTimeout(timer)
    active.delete(controller)
  }
}

/** §4.2 的分段循环：segmentText + 逐段 sendChunk。 */
async function deliverText(sock: Session, target: string, text: string, signal: AbortSignal): Promise<boolean> {
  try {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (signal.aborted) return false
      if (!(await sendChunk(sock, target, chunk, signal))) return false
    }
    return true
  } catch (error) { if (!stopped) warn(`发送失败（${reasonOf(error)}）`); return false }
}

/** 一段文字：先登记 messageId（回声抑制），再发送，最后登记返回的 id。与今天的 sendChunk 相同，只是返回布尔。 */
async function sendChunk(sock: Session, target: string, text: string, signal: AbortSignal): Promise<boolean> {
  try {
    const messageId = randomBytes(10).toString('hex').toUpperCase()
    remember(recentIds, messageId, RECENT_IDS_MAX)
    const result = await sock.send(target, { text }, { messageId, signal })
    rememberReturned(result)
    return true
  } catch (error) { if (!stopped) warn(`发送失败（${reasonOf(error)}）`); return false }
}

type MediaPart = Extract<BubblePart, { path: string }>                  // 出站的 image / file 部件只有 path 变体

async function sendMedia(sock: Session, target: string, part: MediaPart, signal: AbortSignal): Promise<'sent' | 'placeholder' | 'gave-up'> {
  const messageId = randomBytes(10).toString('hex').toUpperCase()
  let stream: Readable | undefined
  try {
    const { size } = await stat(part.path)                                // node:fs/promises；ENOENT 等直接抛 → 占位，不发请求
    const max = part.type === 'image' ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
    if (size === 0 || size > max) throw new Error(`file is ${size} bytes, WhatsApp ${part.type} limit is ${max}`)   // 0 字节同样占位（discord §11.11 #3 同）
    const name = part.name ?? basename(part.path)
    const mimetype = part.type === 'image' ? (IMAGE_TYPES[extname(name).toLowerCase()] ?? 'image/jpeg') : (MIME_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream')
    stream = createReadStream(part.path)                                  // 首个 pull 才打开；Baileys 逐 chunk 读（研究 §9.6）
    const content = part.type === 'image'
      ? { image: { stream }, mimetype }
      : { document: { stream }, mimetype, fileName: name }
    remember(recentIds, messageId, RECENT_IDS_MAX)                        // 媒体消息同样要抑制回声（§3.6）
    const result = await sock.send(target, content, { messageId, signal, mediaUploadTimeoutMs: mediaUploadTimeoutMs })
    rememberReturned(result)
    return 'sent'
  } catch (error) {
    if (stopped || signal.aborted) return 'gave-up'                       // 只有 stop / 截止 → 整体 false
    warn(`发送${part.type === 'image' ? '图片' : `文件 ${part.name ?? part.path}`}失败（${reasonOf(error)}）；改为发送占位`)
    return 'placeholder'
  } finally {
    stream?.destroy()                                                     // 成功、失败、中止都关 fd
  }
}
```

- **不合并**（lead 第 3 条）：每个媒体部件各成一条物理消息，前后的 text 部件各自按 §4.2 分段发送；`[text, image, text, file]` → `text`、`image`、`text`、`file` 四条，
  顺序不变（合同 §1）。气泡以媒体结尾时 footer 是最后一个 text 部件，照常单独发（media.md §5.3）。WhatsApp 的 `caption` 字段可用（研究 §9.5），本设计不用——与 discord / feishu / qq 一致。
- **流式上传**（[backends/README](../../../README.md) §5.2）：`{ stream: createReadStream(path) }` 是 `WAMediaUpload` 的一种（研究 §9.5）；Baileys 内部 `getStream` 原样取用、逐 chunk 加密写到 `tmpdir()`、
  再从临时文件 `pipe` 到 HTTPS 请求（显式 `Content-Length`、空闲超时，研究 §9.6）。本 backend 不把文件读入内存，**不触发整读例外**。
  代价是 Baileys 自己落盘：原文与密文各一份，上传后删除；进程被强杀时残留（与 DSH 自己的 `attachments/v1/tmp` 同性质，不做清扫，§14.9）。
- **大小预检**：`stat.size` 超过 `IMAGE_MAX_BYTES` / `FILE_MAX_BYTES` → 占位，不发请求、不读文件；0 字节同样占位。上限取 Cloud API 的官方数字（研究 §9.7），
  客户端路线的真实上限未查到（拍板点 2）；超限时用户看到 `[图片 未发送]` / `[文件 <name> 未发送]`（README 写明）。
- **文件名与类型**：`part.name ?? basename(path)`。`document` 的 `mimetype` **必须显式传**（Baileys 缺省 `application/pdf`，研究 §9.5），按扩展名映射常见类型、
  其它 `application/octet-stream`；`image` 的缺省 `image/jpeg`，但 PNG / GIF / WEBP 按扩展名给出正确值。不按扩展名改判类型：`image.path` 一律作图片发（WhatsApp 把图片和文档分成两种消息，
  图片消息在客户端内联预览），`file.path` 一律作文档发（不把图片扩展名的文件升级，media.md §5.2）。文件名不消毒、不截断。
- **缩略图**：不装 `sharp` / `jimp`（§2.2），Baileys 生成缩略图失败只记 debug、消息照常发出（研究 §9.5）；接收端看到的是无缩略图的图片，点开才加载。
- **`mediaUploadTimeoutMs`**：传 `MEDIA_UPLOAD_TIMEOUT_MS`（120 s）。它是 Node 上的**空闲**超时（60 秒无网络活动切下一个上传主机），不是总时长；总时长由 `send` 的截止时间约束。
- **回声抑制**：媒体消息同样先登记 `messageId`（§3.6）；Baileys 把它用作 `key.id`（研究 §9.5）。
- **媒体失败 ≠ 逻辑消息失败**（合同 §1）：`sendMedia` 返回 `'placeholder'` 时占位文本走普通文字路径，占位自身发不出去才返回 `false`；`'gave-up'`（停止、截止）直接 `false`。
  占位文案来自 shared `mediaPlaceholder(part)`。
- **限流**：本 backend 没有限流（§7.2 不变）；WhatsApp 对关联设备没有公布发送频率上限（研究 §4.1）。媒体消息与文字走同一个预算。

### 14.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | `videoMessage` / `audioMessage` / `stickerMessage` / 位置 / 联系人 | 不下载，原位留一行 `[视频]` / `[语音]` / `[贴纸]` / `[位置]` / `[联系人]` | 模型看到占位文字 |
| 入站 | `downloadMediaMessage` 抛（非媒体、无 `url` / `directPath`、`mediaKey` 缺失、HTTP 非 2xx、MAC 不匹配、解密失败） | 占位 + warn（Boom 的 message，不含内容） | `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]` |
| 入站 | 媒体已过期（404 / 410）且重传失败（发送方手机离线） | 同上 | 同上 |
| 入站 | 下载超过 60 s（拿流或读流） | `signal` 中止 → 流错误 → 占位，warn 含原因 | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 图片超过 50 MiB | 中止流，占位 | `[图片: 超过 50 MB]` |
| 入站 | 图片不是 PNG / JPEG / GIF / WEBP（核心嗅探不出） | 作 image 交给核心；核心按声明值试 `saveImage`，DSH 拒 | `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | `quotedMessage` 缺失 / 无文字无媒体 | quote 为 `[]`，不记日志 | 与没有引用相同 |
| 入站 | 引用的媒体下载失败 | quote 气泡里留占位 | 模型看到 `> [图片: 平台不支持下载]` |
| 入站 | `stop` 时在途下载 | abort，不再 `input`，不记 warn；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 入站 | 下载中连接断开 | `session.downloadMedia` 以 `session closed` reject → 占位；该消息仍进 `input` | 占位文字 |
| 出站 | `stat` 读不到、0 字节、图片 > 16 MiB、文件 > 100 MiB | 占位，不发请求、不读文件 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | 平台拒绝（超限、坏文件）、全部上传主机失败（`Media upload failed on all hosts`） | warn（含 Boom message）→ `'placeholder'` → 占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传空闲超 120 s、网络错误、文件在上传中被改写（读流报错） | 同上 | 同上 |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 截止 / `stop` 时在途上传 | `send` 立即 `false`，**不再发占位**；`raceAbort` 让 `send` 立即返回（Baileys 的 `sendMessage` 继续到空闲超时后自行失败，临时文件由它的 `finally` 删除） | 无 |

### 14.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `FakeSession` 的 `sendText` 改为 `send(jid, content, options)`：`content` 记录进 `sent[]`（`{ jid, content, messageId, signal, mediaUploadTimeoutMs }`）；对 `{ image | document: { stream } }`
  的内容 `for await` 读完流并记录 `bytes` 与 `chunks`（证明流式、统计 `open` 次数）。`script` 语义不变（`'ok' | 'hang' | Error`）。
- 新增 `downloadMedia(message, { signal }, ctx)` / `downloadContent(content, { signal })` / `updateMediaMessage(message)`：按 `downloads: Map<key.id | 'quoted', Uint8Array | Error | 'hang'>`
  脚本化；返回把字节切成 **≥ 2 个 chunk** 的 `Readable`（证明透传不聚合）；`'hang'` 时挂起到 `signal` 中止后以错误结束；记录每次调用的 `message` 形状进 `downloadCalls[]`。
- `connectedRuntime` 多 `stage?: StageFn`、`downloadTimeoutMs?`、`mediaBudgetMs?`、`mediaUploadTimeoutMs?` 注入：默认 fake `stage` 收集 `{ name, chunks: Uint8Array[] }` 进 `stageCalls`，
  返回 `/fake/inbound/<n>-<name>`。`inputs` / `quotes` 的文本形式由原始气泡经 `bubbleToText` 派生；新增 `bubbles` / `quoteBubbles`。
- 下载链多了几层 `await`：`session.emitMessage(...)` 之后 `input` 不再同步发生——现有用例加 `await flush()` / `waitFor(() => inputs.length === N)`；
  `runtime.send('x')` → `runtime.send(textBubble('x'))`，`send('')` → `send([])`。帧构造器新增 `imageMessage({ caption?, mimetype?, url?, directPath?, mediaKey? })`、
  `documentMessage({ fileName?, mimetype?, caption? })`、`videoMessage()`、`audioMessage()`、`stickerMessage()`。

| 文件 | 用例 |
|---|---|
| `inbound.test.ts` | §14.3 表逐行：`imageMessage` → `[{ kind:'image', mediaType:'image/jpeg' }]`，`mimetype` 带参数 `image/webp; …` → `image/webp`、缺失 → `image/jpeg`；`documentMessage` `image/png` → image 且 `name: fileName`；`application/pdf` → file、`fileName` 缺失 → `name: 'file'`、`mimetype` 缺失 → `undefined`；`videoMessage` / `audioMessage` / `stickerMessage` / `locationMessage` / `contactMessage` → 对应 `notice`；`conversation` / `extendedTextMessage` → `[]`；`documentWithCaptionMessage` 包装的文件带 caption → `[file]` + `body` 为 caption；`body === ''` 且有媒体 → 不是 `ignore`；`body === ''` 且 `protocolMessage` / `reactionMessage` → `ignore`；`/set-window-here` + 图 → `body` 恰为命令（截获在 runtime 测）；`quoteOf`：`quotedMessage` 带 `conversation` + `imageMessage` → `{ text, media: [image] }`，只有图 → `text: ''` + `[image]`，只有文字 → `media: []`，都没有 / `null` / 缺失 → `null`，1000 截断保留；引用里的视频 → `media: [notice('[视频]')]` |
| `runtime-inbound.test.ts` | 自聊纯图 → `bubbles[0]` 为 `[{ type:'image', data, mediaType:'image/jpeg' }]`，`data` 等于 fake 两个 chunk 拼接，`downloadCalls[0].message.key` 等于原始消息的 `key`、`downloadCalls[0].message.message.imageMessage` 存在；私聊文件 → `stageCalls[0].name` 等于 `fileName`、chunks ≥ 2、拼接后等于原字节、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-x.pdf', name:'x.pdf' }]`，`input` 在 `stage` resolve 之后才调用；caption + 图 → `[text, image]`；纯图 → `[image]` 且**固定窗口**；「以文档发图」→ `[image]`；视频 + caption → `[text('caption\n[视频]')]`；纯语音 → `[text('[语音]')]` 且固定窗口；图下载 HTTP 404（fake 抛 Boom）→ `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调 input、仍固定窗口）；文件下载失败 / `stage` reject → `[text('[文件 x.pdf: 平台不支持下载]')]`；图片超过 `INBOUND_IMAGE_MAX_BYTES`（设短）→ `[text('[图片: 超过 50 MB]')]` 且流被 destroy；下载挂起超过 `downloadTimeoutMs`（设短）→ 占位、`downloadCalls[0].signal.aborted`、warn 含原因；引用图片 → `quoteBubbles[0]` 为 `[image]`，`downloadCalls` 含 `{ key: { id: stanzaId, remoteJid: chat, participant }, message: quotedMessage }` 且在正文媒体之后；引用「caption + 文件」→ `[text, file]`；引用图下载失败 → `[text('[图片: 平台不支持下载]')]`；`quotedMessage` 缺失 / 只有文字 → 无 quote / `[text]`；只 @ 账号回复一条消息 → `bubbles[0]` 为 `[]`、`quotes[0]` 为 `[text]`；`stanzaId` 缺失的引用图 → 走 `downloadContent` 而不是 `downloadMedia`；到达序：第一条带文件且 fake download deferred、第二条纯文本 → `bubbles` 顺序仍是到达序；非白名单 / 其它窗口 / `/set-window-here` + 图 → `downloadCalls` 与 `stageCalls` 为空；下载期间另一聊天 `/set-window-here` 照常截获；下载中连接断开 → 占位；`stop` 时在途下载 → `downloadCalls[0].signal.aborted`、不再 `input`、不记 warn；现有文字用例全部保留 |
| `runtime-send.test.ts` | `[text, image, text, file]` → 四次 `send`：`{ text }`、`{ image: { stream }, mimetype: 'image/jpeg' }`、`{ text }`、`{ document: { stream }, mimetype: 'application/octet-stream', fileName: 'x.bin' }`，顺序不变；fake 读到的字节数等于测试文件的 `stat`（用 `helpers.ts` 的路径，不写磁盘）、chunk ≥ 1；`part.name` 缺省 basename；`.png` → `image/png`、`.pdf` → `application/pdf`、`.bin` → `application/octet-stream`；`mediaUploadTimeoutMs` 等于 `MEDIA_UPLOAD_TIMEOUT_MS`；每次媒体 `send` 的 `messageId` 都已登记（自聊回显被忽略）；`send` 抛 500 / 400 / 网络错误 → 下一条 `send` 的 `content.text` 为 `[图片 未发送]` / `[文件 <name> 未发送]` 且 `send` 返回 `true`；`stat` ENOENT → 占位且 `sent` 里没有媒体；稀疏文件 16 MiB + 1 字节的图片 → 占位、流未被读（`open` 未被调用）；16 MiB 整 → 上传；100 MiB + 1 字节文件 → 占位；0 字节 → 占位；`send` 挂起 → 截止时间到后 `false` 且 `signal.aborted`；截止时间随媒体数增加（虚拟时钟推进 60 s 后带一个媒体的在途 `send` 仍未放弃）；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn、不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` → `true`，`send('x')` → `false`；回执仍是 `{ text }`；现有文字用例全部保留 |
| `session.test.ts` | `send` 把 `messageId` 与 `mediaUploadTimeoutMs` 原样传给 `socket.sendMessage`；`downloadMedia` 把 `(message, 'stream', { options: { signal, …withSocketDownloadDefaults } }, ctx)` 传给 `socket.downloadMediaMessage`，`ctx.reuploadRequest` 调 `socket.updateMediaMessage`；`downloadContent` 调 `socket.downloadContentFromMessage`；`end()` 之后两者立即 reject；`ended` 后不再转发事件（现有）；源码检查：`src/`、`login/` 仍不引用文件系统（`createReadStream` 是 `node:fs` 的读接口——更新 `index.test.ts` 的源码检查：允许 `node:fs` 的 `createReadStream` / `stat`，仍禁止 `writeFile` / `createWriteStream` / `mkdir` 等） |
| `index.test.ts` | `stage` 传给 runtime；`imi_backend_send` 对非数组返回 `false`；源码检查：`runtime.send(bubble)` 原样转发、无 `bubbleToText` 的 import |

真机验证（不入 `node --test`）：自聊发图片（JPEG / PNG / WebP / GIF）、以文档发图、PDF、100 MB 以内的文件；发视频、语音、贴纸、位置、联系人（确认占位）；
回复一张图问「这是什么」、回复一个文件；群里 `@账号` + 图；`/pending add 看看这个` + 图；发一张过期后再引用的图（确认重传路径，或占位）；
模型输出 `![](/tmp/x.png)` 与 `present` 一个 90 MB 文件、一个 110 MB 文件（确认超限的拒绝形态）、一个 6 MB 的图（确认是否被客户端路线拒绝）；
发图后关联设备是否收到自己的回显（确认 `messageId` 抑制）；`tmpdir()` 在上传结束后没有残留的 `*-enc` / `*-original` 文件；慢链路上传 90 MB 不被截止时间截断。

### 14.9 不做什么

- 语音 / 视频 / 贴纸 / 位置 / 联系人 / 投票 / 模板消息的下载与发送（只留一行占位）；相册（`albumMessage` 与 `MEDIA_ALBUM` 关联）；HD 双上传（`pairedMediaType`）；一次查看（`viewOnce`）的特殊处理。
- 出站引用（`quoted` 选项）、出站 caption、`mentions`、`gifPlayback` / `ptv` / `ptt`、缩略图（不装 `sharp` / `jimp`）。
- 重试（Baileys 自带的 404 / 410 重传除外）、断点续传、Range 分片、进度、清理（含 Baileys 残留的临时文件）、媒体缓存（`mediaCache`）。
- 入站 host 白名单（Baileys 已做：只信 `*.whatsapp.net`，研究 §9.2）、按 `fileLength` 预判大小、图片格式 / 尺寸校验、文件名消毒 / 截断、`mimetype` 缺失时按扩展名判图。
- 探测客户端路线的真实上限（恒按 Cloud API 的数字）。

### 14.10 待 lead 拍板（已定，2026-12-20）

1. **不支持的类型是否留占位。** lead 第 1 条已定「留一行 `[视频]` / `[语音]` 等，纯占位也算一次输入」（与 discord / qq / wecom 同向）。本文按此写；
   **占位文案的集合：`[视频]` `[语音]` `[贴纸]` `[位置]` `[联系人]` 五种，投票 / 模板 / 按钮类不留占位（整条忽略，除非有 caption——它们没有）。**
   备选 A：贴纸当图片（dsh-im 的做法 [S63]）——未采纳，贴纸是 WebP 且常带动画，核心嗅探不出时只会多一个「未入库」。
2. **出站大小上限的取值。** **图片 16 MiB、文件 100 MiB**（备选 A）。16 MiB 是社区常见值、未经官方证实（Cloud API 官方数字是 5 MB，研究 §9.7）；本地 cap 偏高安全——真超限由平台拒绝 → 占位。README 注明真机验证。
3. **时间预算**（§14.2 末表）：**`DOWNLOAD_TIMEOUT_MS = 60 s`、`MEDIA_UPLOAD_TIMEOUT_MS = 120 s`（空闲）、`MEDIA_BUDGET_MS = 120 s`**（每媒体部件），整体 deadline = `SEND_DEADLINE_MS + 120 s × 媒体数`。
   慢链路上 90 MB 在 120 s 内传不完 → 占位（README 写明）；要放宽只改常量。
4. **README 的落地时机。** README 已按本节写成最终行为（§14.12）。若实现晚于本次文档合入，需要决定是否先保留「图片 / 文件暂不处理」的旧说明、等实现时再切换。

### 14.11 实现偏离

实现（2026-12-20）与上文伪码的出入；行为上与 §14.1 的 5 条一致。

1. **`stanzaId` 缺失时不走 `downloadContentFromMessage`**（lead 拍板砍掉这条退化路径）：`Session` 没有 `downloadContent`，`downloadable` 在没有 `stanzaId` 时抛错 → 引用媒体占位。
2. **下载的 ctx 由 `session.ts` 自己拼**：`reuploadRequest → socket.updateMediaMessage`，logger 用 `silentLogger()`（pino 形状；核心注入的两级 logger 不能交给协议库）。`Session.downloadMedia(message, { signal })` 不带 ctx，§14.2 的 `DownloadContext` 类型不存在。
3. **`Session.send(jid, content: SendContent, { messageId, signal, mediaUploadTimeoutMs? })`**：`SendContent` 是 `session.ts` 导出的联合类型（`{ text }` / `{ image: { stream }, mimetype }` / `{ document: { stream }, mimetype, fileName }`），不是 `Record<string, unknown>`，对真实 Baileys 类型结构兼容、不需要 cast；`sendText` 没有保留。
4. **`Quote` 直接带拼 key 的材料**：`{ text, media, stanzaId, participant, content }`（`content` 是 `quotedMessage` 原样），runtime 不再重新拆 `raw.message` / `contextInfo`。
5. **出站底层是一个会抛的 `deliverContent`**（登记 messageId → `sock.send` → 登记返回的 id）：文字（`sendChunk`）、媒体（`sendMedia`）、回执各自 catch 记自己的日志，所以回执失败仍是「固定回执发送失败（原因）」。
6. **`load` 在拿到流之后显式 `signal.addEventListener('abort', () => body.destroy(...))`**，不完全依赖协议库内部的流错误传播。
7. **`MediaRef` 的 image 变体 `name` 可选**（以文档形式发送的图带 `fileName`，`imageMessage` 没有）。
8. **`INBOUND_IMAGE_MAX_BYTES` 的超限不是下载失败**：`load` 直接返回 `[图片: 超过 50 MB]` 文字部件，不记 warn。
9. **`baileys.d.ts` 新增的声明**：`WAMessage`（松形，只用于 `unknown as WAMessage`）、`WAMediaUpload = { stream: Readable }`、`AnyMessageContent`（三种内容）、`MediaDownloadOptions`、`downloadMediaMessageContext`、`WASocket.downloadMediaMessage` / `updateMediaMessage`、`sendMessage` 的媒体内容与 `mediaUploadTimeoutMs`。`tsconfig.verify.json` 在未安装 Baileys 的机器上无法运行，发布前需按 §2.1 跑一遍。

### 14.12 README 的对应改动

`backends/whatsapp/README.md` §1「附件」行与 §8「其它限制」改为下面的说法（已写入 README）：

- 支持：图片（JPEG / PNG / WebP / GIF，含「以文档形式发送」的图片）与任意文件进入 dsh；带说明文字的图片 / 文件，说明文字作为正文；视频 / 语音 / 贴纸 / 位置 / 联系人只留一行占位。
- 回复图片 / 文件时，被引用的图片 / 文件同样进入 dsh。
- 出站：图片与文件各成一条消息，文字单独发；图片 > 16 MiB、文件 > 100 MiB 不发送、以占位文字代替；Baileys 会把要发送的媒体临时写到系统临时目录，发送后删除。

### 14.13 本节直接依赖的来源

本节没有新增来源编号，全部沿用调研 §9.1 的 [S57]–[S65]（本机未安装 Baileys，SDK 行号以 2026-12-20 抓取的 `v7.2.3` 标签为准）：

| 事实 | 来源 |
|---|---|
| `WAMediaUpload` 接受 `{ stream: Readable }`；`image` / `document` 内容形状；`messageId`、`mediaUploadTimeoutMs` 选项 | [S57] |
| `getStream` 对 `{ stream }` 原样取用；`encryptedStream` 落盘到 `tmpdir()`；`downloadContentFromMessage` 的 `url` / `directPath` / `mediaKey` 要求与 MAC 校验；Node 上传的空闲超时 | [S58] |
| `mimetype` / `fileName` 缺省；缩略图失败不阻塞发送；`downloadMediaMessage` 签名、`'stream'` / `'buffer'` 返回、404 / 410 重传 | [S59] |
| socket 绑定的 `sock.downloadMediaMessage` / `sock.downloadContentFromMessage` / `sock.updateMediaMessage`；`sendMessage` 用 `messageId` 作 `key.id` | [S60] |
| `ContextInfo.stanzaId` / `participant` / `quotedMessage` / `remoteJid`；`ImageMessage` / `DocumentMessage` 字段；`documentWithCaptionMessage` 包装 | [S62] |
| dsh-im 的图片来源判定、下载器、`#sendArtifact` 的 `messageId` 与 120 s | [S63] |
| 文档站对三种 `WAMediaUpload` 形态、空闲超时、缩略图依赖的说明 | [S64] |
| Cloud API 的媒体大小上限（图片 5 MB、文档 100 MB） | [S65] |
