# WhatsApp backend 设计（`whatsapp`）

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
- **文字加附件**：图片、视频、文件的说明文字（caption）当作正文；只有附件、没有文字的消息不进入核心。
- **断线期间到达的消息**：重连后补处理（§3.2）。dsh 没有运行时到达的消息不处理；dsh 重启后，离线期间到达的
  消息可能无法解密，日志会告警（见变更设计 §4、§6）。
- **窗口固定**：首条有效输入自动固定；`/set-window-here` 在任何允许的聊天里重新固定并发回执。
- **出站**：纯文本，按 4000 个 UTF-16 单元无损分段，顺序发送。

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
- `login/login.ts` 由 `tsc -p backends/tsconfig.json` 就地编译成 `login/login.js`，用
  `node backends/whatsapp/login/login.js` 运行。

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
  `tsc -p backends/tsconfig.json`。它声明：`BaileysLogger`（pino 风格的空方法集）、
  `SignalKeyStore`（`get`、`set`、`clear?`、`listIds?`）与 `SignalDataSet`、`SignalDataTypeMap`、`AuthenticationCreds`、
  `AuthenticationState`、`initAuthCreds`、`BufferJSON`、`proto.WebMessageInfo.StubType.CIPHERTEXT`、
  `SocketConfig`（§3.1 表里的各个选项）、`WASocket`（`user`、`ev.on`、`sendMessage`、`groupMetadata`、`end`）、
  `makeWASocket`、`Browsers.macOS`。清单见变更设计 §8.4。入站消息在 `src/` 里一律按
  `unknown` 处理，用 `inbound.ts` 的小函数逐层读取，所以声明里没有消息的类型。
- **本地声明会优先于 `node_modules` 里的真实类型**，所以另加 `src/tsconfig.verify.json`：它继承
  `backends/tsconfig.json`，只包含本 backend 的文件，并排除 `src/baileys.d.ts`。发布前临时安装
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
- Baileys 自带 Node 版本检查（要求 Node 20 以上）[S13]，dsh-imi 要求 Node 22 以上。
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
| 5 | 拆掉包装后取不到正文 | 忽略：纯图片、文件、语音、贴纸、协议消息、表情回应、投票 |
| 6 | 是群消息，但 `contextInfo.mentionedJid` 不含登录账号 | 忽略 |
| 7 | 剔除 `@` 后的正文去首尾空白后为空 | 忽略（只 `@` 了一条，或只有空白） |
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
  的数字部分可能有两个（手机号和 `lid`），都算。删完后去首尾空白；结果为空时不调用 `input`。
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
2. 在 dsh-imi 的包根目录运行 `node backends/whatsapp/login/login.js`（通过 npm 安装时，先找到已安装的 dsh-imi 包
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
node backends/whatsapp/login/login.js [--timeout <seconds>] [--help]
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
12. **只处理文字。** 图片、文件、语音不进入核心；带附件的消息只取说明文字。只引用或回复登录账号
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
| 入站过滤 | 自聊的消息（手机号形态、`lid` 形态、通过 `remoteJidAlt` 识别）各调用一次 `input`；名单里的联系人私聊进入；不在名单里的私聊不进入，同一个发送者只记一次 warn；`fromMe` 且不是自聊的私聊不进入；群里 `mentionedJid` 含登录账号才进入，不含时不进入；只引用登录账号的消息不进入；所有者从手机上在群里 `@` 进入；id 已登记的消息不进入；`status@broadcast`、频道不进入；`messageStubType` 非 0 不进入；纯图片不进入，带说明文字的图片以说明文字为正文；只 `@` 登录账号时不进入；五种类包装都能解出正文。**`allowedUsers` 为空时，不是所有者的私聊和群聊 `@` 都不进入核心，所有者的都会进入；无法解密的占位消息不进入核心并告警** | 假 session 推送构造的消息 |
| 引用拼装 | 得到 `> 引用\n正文`；多行、CRLF、末尾空行、超过 1000 单元的截断；被引用的是纯图片时没有引用块；引用里的 `@` 保留；群里先剔除 `@` 再拼引用 | 同上 |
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
