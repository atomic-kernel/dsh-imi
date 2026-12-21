# WhatsApp 机器人接入方式调研：Baileys 关联设备 vs. 官方 Cloud API

> 调研日期：2026-12-17。只做调研，不改代码。正文里每条事实都带 `[S#]`，文末第 7 节逐条列出。
> 标记“**未确认**”的地方表示本次指定的来源里查不到，或来源之间有冲突；不要把它们当事实用。

## 1. 来源与版本

### 1.1 本地仓库

| 简称 | 仓库 | commit | 用到的路径 |
|---|---|---|---|
| `deepseek-harness` | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | `vendor/im/README.md`、`packages/connector/README.md`、`packages/client/ui-primitives/src/client/SiteGlyph.tsx` |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | `src/channels/whatsapp/*`、`package.json`、`package-lock.json`、`docs/访问模式.md`、`docs/方案/渠道原生能力建设方案.md` |

两个克隆的 `git rev-parse HEAD` 都与任务给定的 commit 一致。

**DeepSeek Harness 官方仓库里没有 WhatsApp 实现。** 对整个仓库做不区分大小写的 `whatsapp|baileys` 全文搜索只命中 6 处、4 个文件，全部在 `packages/client/ui-primitives`：`SiteGlyph.tsx` 为 `whatsapp.com`、`wa.me` 两个域名登记了链接图标 `siWhatsapp`，另有两处是 README 和测试对这两个域名的引用 [S3]。IM 适配器清单只有 Lark、QQ、Telegram（`vendor/im` 的 Manifest 表列出 `element/`、`core/`、`adapter-lark/`、`adapter-qq/`、`adapter-markdown/`、`adapter-telegram/`）[S1]；`packages/connector` 下是 feishu、tencent-meeting、dingtalk、linear、notion、tencent-docs、wecom 等 [S2]。因此 Baileys 路线的仓库级参考只能用备选来源 `dsh-im`。

`dsh-im` 的 WhatsApp channel 在 `src/channels/whatsapp/`，共 9 个文件：`whatsapp-runtime.mjs`（1010 行）、`whatsapp-controller.mjs`（484）、`whatsapp-web-session.mjs`（244）、`config-store.mjs`（210）、`whatsapp-markdown.mjs`（59）、`whatsapp-web-version.mjs`（47）、`state-store.mjs`（36）、`whatsapp-bridge.mjs`（18）、`harness-client.mjs`（11）。它把 `@whiskeysockets/baileys` 固定在 `7.0.0-rc14`，声明在 `devDependencies` 里 [S4]。

本仓库（`dsh-imi-dev`）的 `package.json` 不含 Baileys，调研时旧文档 `backends/whatsapp/docs/README.md:25-39`（现已删除）要求手动 `npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`。

### 1.2 网页

| 主题 | 来源 | 版本口径 |
|---|---|---|
| Baileys 文档站 | `https://baileys.wiki/*`（Mintlify 托管；每页有 `.md` 纯文本变体，本次用它取正文，页面索引见 `https://baileys.wiki/llms.txt`） | 站点标注最新版本为 **v7.2.3** [S12]，npm latest 也是 7.2.3 [S7]。文档描述的是 7.2.x 行为，而仓库用的是 7.0.0-rc14，差异在第 2、3 节单独标注 |
| Baileys 仓库说明 | `https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md` | master 分支 |
| npm registry | `https://registry.npmjs.org/@whiskeysockets/baileys/<version>` 等 | `7.0.0-rc14` 与 `7.2.3` 两份元数据 |
| Meta 开发者文档 | `https://developers.facebook.com/documentation/business-messaging/whatsapp/*`（同样有 `.md` 变体） | 访问日期 2026-12-17。任务给的旧路径 `docs/whatsapp/cloud-api/*` 已迁移：`cloud-api/overview` 会重定向到新路径，`cloud-api/webhooks/create` 返回 404 |

Meta 文档里的术语已经变化：旧称 WABA（WhatsApp Business Account）在当前文档里拆成 “WhatsApp account (WAAC)” 和 “Messaging account” [S36]。本文引用时保留文档原词。

### 1.3 调研时旧文档（只作线索，现已删除）

调研时仓库里有 `backends/whatsapp/docs/protocol.md` 和 `backends/whatsapp/docs/README.md`；任务提到的 `backends/whatsapp/login/README.md` **不存在**（调研时 `login/` 目录只有 `login.mjs`）。这两份文档的关键线索在第 6.5 节列出核实结果。这两份是调研时的旧文档（旧实现的文档），在按新设计重写 backend 时现已删除；现行的文档是同一 backend 目录下的 `backends/whatsapp/README.md`（面向用户）以及 `backends/whatsapp/docs/design/` 下的设计文档（`whatsapp.md`）。

## 2. 连接与收发消息

### 2.1 Baileys 路线（WhatsApp Web 多设备协议，非官方）

#### 建立连接

- 入口是 `makeWASocket(config)`，`auth` 是唯一必填项，类型为 `AuthenticationState`（`creds` + Signal key store）[S14]。开发期用 `useMultiFileAuthState(dir)` 得到 `{ state, saveCreds }`，把 `state` 传给 `auth`，并在 `creds.update` 事件里调用 `saveCreds` [S15]。
- 所有事件都从 `sock.ev` 取，用 `sock.ev.on(name, handler)` 或 `sock.ev.process(batch => …)` [S16]。
- `connection.update` 的载荷类型：`connection: 'open' | 'connecting' | 'close'`、`lastDisconnect`、`qr`、`receivedPendingNotifications`、`isOnline`、`isNewLogin` [S16]。
- Baileys **不会自动重连**，需要自己处理 `connection.update` [S24][S25]。
- `dsh-im` 实际使用的 socket 配置如下 [S22:139-149]：

  ```js
  makeSocket({ auth: state, version, browser: Browsers.macOS('DeepSeek Harness'),
    logger: SILENT_LOGGER, markOnlineOnConnect: false, syncFullHistory: false,
    shouldSyncHistoryMessage: () => false, getMessage: async () => undefined,
    generateHighQualityLinkPreview: false })
  ```

  其中 `markOnlineOnConnect: false` 的作用是让手机端继续收到通知 [S23]；`syncFullHistory: false` 表示不拉取完整历史 [S14]。

- 断开状态码的处理规则（7.2.x 文档）[S15][S25]：`515` `restartRequired` 立即重连（配对后属正常）；`408`/`428`/`500`/`503` 退避重连；`440` `connectionReplaced`、`401` `loggedOut`、`403` `forbidden`、`411` `multideviceMismatch` 不要重连。`401` 表示设备被移除，需要删除凭据重新配对。
- **版本差异**：文档说明 7.2.0 之前 stream error 的状态码映射不同（例如不带 `code` 的 `<conflict device_removed>` 被报成 `440`，带 `code` 的 `<conflict>` 按 `code` 上报，`516` 原样透传）[S15]。`dsh-im` 在 rc14 上把 `405` 当作 “Web 版本被拒” 并用最新版本号重试一次 [S22:183-202]；`405` 不在 Baileys 文档的状态码表里，其含义属于 **未确认**（仅来自 `dsh-im` 代码）。

#### 收消息事件

- 事件名 `messages.upsert`，载荷 `{ messages: WAMessage[], type: 'notify' | 'append', requestId? }`。`notify` 是在线实时收到的新消息；`append` 是历史或补投的消息，文档建议不要再次提醒用户 [S16]。
- 文本内容按消息类型取：普通文本在 `msg.message.conversation`，带链接预览或引用的文本在 `msg.message.extendedTextMessage.text`；媒体消息的文字在 `imageMessage.caption`、`videoMessage.caption`、`documentMessage.caption` [S16][S21:100-107]。消息可能被 `ephemeralMessage`、`viewOnceMessage*`、`documentWithCaptionMessage` 等包装，需要先 `normalizeMessageContent` [S21:34-44]。
- **私聊与群聊的区分**：看 `key.remoteJid` 的域名。群是 `<id>@g.us`；用户是手机号 JID `<数字>@s.whatsapp.net`（PNJID）或不透明标识 `<数字>@lid`（LIDJID）[S17]。群消息的发送者在 `key.participant`，备用标识在 `key.participantAlt`；私聊的备用标识在 `key.remoteJidAlt` [S17]。Baileys 提供 `isJidGroup`、`isJidBroadcast`、`isJidNewsletter`、`isLidUser`、`isPnUser` 等判断函数 [S17]。
- **PN/LID 双身份**：7.x 起新建的 Signal session 默认用 LID，同一个用户同时有 PNJID 和 LIDJID；`areJidsSameUser` 只比较 user 部分，**不会跨 PN/LID 匹配**，需要先用 `getLIDForPN` 转成同一形态 [S17]。文档要求不要用字符串切分或 `===` 比较 JID，因为 JID 可能带设备后缀 `:2` [S17]。
- **@ 提及的元数据**：入站消息的 `contextInfo.mentionedJid` 是被提及者的 JID 数组，`contextInfo` 可能挂在 `extendedTextMessage`、`imageMessage`、`videoMessage`、`documentMessage` 上 [S21:92-98,345-346]。这是 `dsh-im` 的读法；Baileys 文档只给出了发送时的写法（见下），没有单独描述入站字段。
- **引用/回复相关的字段**：入站在 `contextInfo.quotedMessage`（被引用消息的内容快照）、`contextInfo.stanzaId`（被引用消息的 id）、`contextInfo.participant`（被引用消息的作者）[S21:148-161]。

#### 发送文本（含回复某条消息）

- 统一入口 `sock.sendMessage(jid, content, options?)` [S18]。
- 纯文本：`sock.sendMessage(jid, { text: 'hello world' })` [S18]。
- 回复某条消息：把原始 `WAMessage` 对象放进 `options.quoted`：

  ```js
  await sock.sendMessage(jid, { text: 'hello world' }, { quoted: message })
  ```

  对所有消息类型都有效 [S18]。`dsh-im` 的写法相同，并额外传入自己生成的 `messageId` 用于抑制回显 [S21:548-552]。
- 编辑已发送的消息：`{ text: 'updated', edit: sent.key }`，`edit` 必须是原始消息的完整 key [S19]。
- @ 某人：正文里写 `@12345678901`，并在 content 里给 `mentions: ['12345678901@s.whatsapp.net']` [S18]。
- 删除：`{ delete: msg.key }`；已读：`sock.readMessages([key])`，一次只能标记具体消息，不能整聊标记 [S19]。
- 输入状态：`sock.sendPresenceUpdate('composing' | 'paused' | 'available' | 'unavailable' | 'recording', jid)`，约 10 秒过期，需要持续发送 [S19]。`dsh-im` 每 20 秒重发一次 `composing` [S21:696-711]。
- 表情回应：`{ react: { text: '💖', key: message.key } }`，`text` 传空字符串表示取消 [S18]。

#### 单条消息长度上限

Baileys 文档没有给出官方上限，属于 **未确认**。`dsh-im` 自行规定每段最多 4000 个 UTF-16 code unit，超出用 `splitMessageText` 切分后逐段发送，只有第一段带引用 [S21:33,508-516]。

#### 软件包、版本、许可证与安装注意事项

| 项 | `@whiskeysockets/baileys@7.0.0-rc14`（仓库当前固定） | `@whiskeysockets/baileys@7.2.3`（npm latest） |
|---|---|---|
| 许可证 | MIT [S6] | MIT [S7] |
| Node.js | `>=20.0.0`，由 `preinstall: node ./engine-requirements.js` 强制检查 [S6][S13] | 同左 [S7] |
| 加密/协议依赖 | `libsignal ^6.0.0`、`whatsapp-rust-bridge 0.5.4`、`protobufjs ^7.5.6`、`music-metadata ^11.12.3`、`ws`、`pino`、`@cacheable/node-cache` 等 [S6] | `libsignal ^7.0.1`、`baileys-core ^0.6.1`、`protococktail`、`long`、`ws`、`pino` 等 [S7] |
| `libsignal` 许可证 | **GPL-3.0**（`libsignal@6.0.0`）[S8] | **MIT**（`libsignal@7.0.1`，依赖 `baileys-core`，无安装脚本）[S9] |
| 可选 peer 依赖 | `jimp`、`audio-decode`、`link-preview-js` 标为 optional；**`sharp` 未标 optional** [S6] | `jimp`、`sharp`、`audio-decode`、`better-sqlite3`、`link-preview-js` 全部标为 optional [S7] |

安装方面的注意事项：

- **GPL 组件**：rc14 依赖的 `libsignal@6.0.0` 在 npm 元数据里标为 `GPL-3.0` [S8]，而本仓库与 `dsh-im` 都是 MIT。升级到 7.2.x 后，`libsignal` 换成 MIT 许可的 7.0.1 [S9]；这是按 registry 元数据得出的结论，正式采用前应由法务复核。
- **原生模块**：`sharp` 是带原生二进制的图像库；rc14 没有把它标为 optional，npm 7+ 会自动安装它，在受限环境可能失败。`dsh-im` 的锁文件也记录了 `hasInstallScript: true` [S5]。不装 `sharp`/`jimp` 时 Baileys 只是省略缩略图，消息仍能发送 [S20]。文档推荐 `jimp`（纯 JS，但默认不解码 WebP）或 `sharp`（更快）[S13]。
- `whatsapp-rust-bridge@0.5.4` 的许可证是 MIT，包描述为 “powered by Rust and WebAssembly” [S10]；按描述是 WASM 而不是原生插件。
- 7.2.x 还提供 `useSqliteAuthState`，需要可选的 `better-sqlite3`（原生模块）[S13]；rc14 的 peer 依赖里没有 `better-sqlite3` [S6]，rc14 是否提供这个函数属于 **未确认**。文档里标注 “since 7.2.0” 的功能都不能假定 rc14 可用。
- 文档明确不要从 GitHub URL 安装 Baileys：7.1.0 起仓库是 pnpm monorepo，根目录不是 `baileys` 包 [S13]；仓库 README 也说明 Baileys 应从 npm 安装，不需要克隆仓库 [S11]。
- `baileys` 与 `@whiskeysockets/baileys` 是同一份代码的两个包名（后者是前者的镜像名），只能装其中一个 [S13][S11]。

### 2.2 Cloud API 路线（官方 WhatsApp Business Platform）

Cloud API 构建在 Graph API 之上：发送用 HTTPS 请求，接收用 Webhook；两条通道都用 TLS 保护 [S36]。不需要任何 npm 包；Meta 指出 PyWa 之类第三方 SDK 不由 Meta 维护或背书 [S36]。

#### Webhook 的配置要求

- 端点必须是公网可达的服务器，能处理 GET 和 POST，并持有**有效的 TLS/SSL 证书，不支持自签名证书** [S39]。
- **GET 验证**：在 App Dashboard 设置或修改 Callback URL、Verify token 时，Meta 会发 `GET <CALLBACK_URL>?hub.mode=subscribe&hub.challenge=<HUB.CHALLENGE>&hub.verify_token=<HUB.VERIFY_TOKEN>`。服务端比对 `hub.verify_token` 与自己保存的字符串，一致时返回 HTTP 200 和 `hub.challenge` 的值，否则返回 400 级状态 [S39]。
- **POST 通知**：请求头 `Content-Type: application/json`、`X-Hub-Signature-256: sha256=<SHA256_PAYLOAD_HASH>`；签名是用 app secret 对原始 body 计算的 HMAC-SHA256。校验通过后返回 200 [S39]。
- 在 App Dashboard 的 WhatsApp › Configuration（用 “Connect with customers through WhatsApp” 用例创建的应用则在 Use cases › Customize › Configuration）填入 Callback URL 和 Verify token，然后订阅 `messages` 等字段 [S38][S39]。接收 `messages`、`calls` 需要 `whatsapp_business_messaging` 权限，其他 webhook 需要 `whatsapp_business_management` [S38]。
- 可靠性：单次 POST 最多聚合 1000 条更新，但不保证聚合，服务端要能逐条处理；失败会立即重试，并在 7 天内以递减频率继续重试，因此必须去重；payload 最大 3 MB；webhook 可能延迟或乱序，应使用 payload 里的 `timestamp` 而不是到达时间；没有拉取历史 webhook 的 API，需要自行保存 [S38][S39]。
- 排查：应用处于 Dev 模式时部分 webhook 不会发送，需要切到 Live [S38]。

#### 收消息

用户发来的文本消息触发 `messages` webhook，内容在 `entry[].changes[].value`：

```json
{ "contacts": [{ "profile": { "name": "…" }, "wa_id": "16505551234", "user_id": "US.…" }],
  "messages": [{ "from": "16505551234", "from_user_id": "US.…", "id": "wamid.…", "timestamp": "1749416383",
                 "type": "text", "text": { "body": "Does it come in another color?" } }] }
```

字段来自文档示例 [S49]。`from` 和 `wa_id` 在用户启用了用户名且手机号不可见时会省略，文档要求用 `user_id` / `from_user_id`（BSUID，business-scoped user ID）识别用户 [S38][S49]。商家状态为 `connected` 的号码才能通过 API 收发消息 [S48]。

#### 发消息

统一接口 `POST https://graph.facebook.com/<API_VERSION>/<PHONE_NUMBER_ID>/messages`，请求头 `Authorization: Bearer <ACCESS_TOKEN>` [S40]。文本消息的 body：

```json
{ "messaging_product": "whatsapp", "recipient_type": "individual", "to": "+16505551234",
  "type": "text", "text": { "preview_url": true, "body": "Hello!" } }
```

回复某条消息时在同层加 `"context": { "message_id": "<WAMID_TO_REPLY_TO>" }`，值是入站消息的 `id` [S42]。`recipient_type` 可取 `individual` 或 `group`，群消息的 `to` 填 group ID [S40]。

- **单条文本上限 4096 个字符** [S41]。
- 发送成功只表示请求被接受；送达、已读、失败状态通过 `messages` webhook 里的 `statuses` 返回 [S40]。
- 多条消息的送达顺序不保证与请求顺序一致；需要保序时要等到上一条的 `delivered` 状态再发下一条 [S40]。
- 非模板消息（文档现称 service messages）只能在 24 小时 customer service window 内发送；窗口外只能发预先审批过的模板消息 [S40]。
- `to` 里省略 `+` 和国家码时，Cloud API 会在前面补上**商家号码的国家码**，可能误投；文档建议始终带 `+` 和国家码 [S40]。
- 已读 + 输入指示：向同一接口 POST `{ "messaging_product": "whatsapp", "status": "read", "message_id": "<wamid>", "typing_indicator": { "type": "text" } }`，输入指示在回复后或 25 秒后消失 [S53]。

## 3. 登录与注册

### 3.1 Baileys 路线

#### 扫码登录的步骤

1. 创建 socket（没有凭据时 Baileys 会在 `connection.update` 里给出 `qr` 字符串）[S27]。
2. 自己渲染二维码（例如 `qrcode-terminal` 或 `qrcode`）。旧的 `printQRInTerminal` 选项已废弃并从库中移除 [S27][S14]。
3. 手机 WhatsApp 进入 Settings → Linked Devices → Link a Device 扫码 [S27]。
4. 扫码后 WhatsApp 会**主动断开** socket，以便带完整凭据重连；需要监听 `DisconnectReason.restartRequired` 并重开 socket [S27][S23]。
5. 配合 `useMultiFileAuthState`，之后重启不再需要扫码 [S27]。

另有一种**配对码**方式：`sock.requestPairingCode('<国家码+号码>')` 返回 8 位数字，手机端在 Linked Devices 选 “Link with phone number instead” 输入。文档说明这种方式每个手机号只能关联一台设备，它不是 Mobile API [S28]。

#### 会话凭据的保存与复用

- 凭据默认只在内存里，进程重启就丢失；`useMultiFileAuthState(folder)` 把凭据和 Signal session key 以 JSON 文件形式存进指定文件夹，每次 `creds.update` 时调用 `saveCreds` 即可保持最新 [S15]。
- `AuthenticationState` 由 `creds: AuthenticationCreds` 和 `keys: SignalKeyStore` 两部分组成，**必须一起保存和恢复**，缺任何一个会话都会失效 [S15]。每条消息收发都可能更新 `keys`，不保存会导致后续无法解密或发送 [S15]。
- 文档明确 `useMultiFileAuthState` **不推荐用于生产**，建议换成数据库-backed 的 `SignalKeyStore`，或 7.2.x 的 `useSqliteAuthState` [S15][S25]。自定义存储要用 `BufferJSON.replacer` / `BufferJSON.reviver` 序列化 [S15]。
- 安全要求：auth 目录里的文件等价于 SSH 私钥，不要提交到版本库；拿到 session 数据库的人可以以该号码收发消息 [S15][S25]。
- `dsh-im` 的做法：auth 目录权限收紧为目录 `0700`、文件 `0600`，每次写入后重新收紧；`saveCreds` 调用串行化到一个队列里 [S22:46-52,162-170]。

#### 多设备账号的注意事项

- 同一账号可以有多个关联设备，每台设备的 JID 带设备后缀，例如 `19999999999:2@s.whatsapp.net`；`:0` 与 `:2` 属于同一用户，所以不能用字符串切分 JID [S17]。
- **一个号码同一时间只能有一个活动 socket**：两个 socket 使用同一份凭据会以 `440` 互相顶掉，并发写入还可能损坏会话；多 worker 部署要按号码加锁，滚动发布要先停旧进程再连新进程 [S25]。文档另指出一份 session 的两个副本可能使其失效 [S25]。
- 关联设备作为前台设备会让手机停止推送通知；设置 `markOnlineOnConnect: false` 可保留手机通知 [S14][S23]。
- 群消息发送需要群成员列表来构造加密信封；不配置 `cachedGroupMetadata` 时每条群消息都会向 WhatsApp 请求一次成员列表，容易触发限流 [S24][S26]。

#### 被封号的风险

- Baileys 是独立的开源库，通过 WhatsApp 的 Linked Devices 功能连接 WhatsApp Web 的 WebSocket 协议，**不是** WhatsApp Business API；FAQ 的原话是 “Use it at your own discretion — do not spam, and do not build stalkerware.” [S23]。
- 生产指南：新号码要慢慢起步，只给愿意收到消息的人发，逐步加量；“No pace makes unwanted messages safe: recipients report them, and WhatsApp bans the number.” [S25]。
- 具体的发送频率阈值和封号阈值 Baileys 文档没有给出，属于 **未确认**。

#### 凭据有效期与重新扫码的条件

Baileys 文档没有给出凭据的固定有效期，只列出会导致登出的情况：

- 收到 `401` `loggedOut`（包括手机端移除关联设备，对应 `<conflict type="device_removed">`，或 `code="516"`）[S15]。此时必须删除 auth 状态文件夹并重新配对 [S24]。
- 用不完整或错误的数据调用 `chatModify`（例如 `lastMessages: []`），会触发 WhatsApp 的安全机制，把**所有**关联设备登出 [S24]。
- 没有在每次 `creds.update` 时保存凭据，是会话意外过期最常见的原因 [S24]。
- 手机长期不打开 WhatsApp 是否会被登出、时限多久：Baileys 文档没有说明，属于 **未确认**（调研时旧文档 `backends/whatsapp/docs/README.md` 的 “具体时长以真机为准” 同样没有来源，该文档已删除）。

#### `dsh-im` 的登录流程（可作为实现参考）

- `WhatsappController.startProvisioning()` 为每次扫码新建一个 UUID 命名的 auth 目录，收到 `qr` 后记录二维码并设置 60 秒有效期（`QR_TTL_MS`），状态机为 `starting → pending → connecting → connected | failed | cancelled` [S29:13-15,110-172]。
- 配对完成后从 `socket.user`（或 `creds.me`）取账号身份，归一化为 `<数字>@s.whatsapp.net` 或 `<数字>@lid`，再用 sha256 派生 `botId`，保存 `accountJid`、`authDirectory`、`name`、`accessMode`、`allowedNumbers` 等配置 [S22:54-65][S29:363-385][S32:27-31,159-167]。
- 运行时启动后如果又收到 `qr`，判定为关联设备失效，抛出 `relink-required` [S21:828-831]；连接后的账号身份与保存的不一致也会报错 [S21:886-888]。
- WhatsApp Web 版本号从 Baileys 仓库的 `src/Defaults/index.ts` 在线读取（5 秒超时，失败回退到 Baileys 自带版本），不使用 `fetchLatestBaileysVersion`，代码注释说明 rc14 的该函数会丢弃 `options.signal` [S30:3-46]。

### 3.2 Cloud API 路线

#### 注册与创建应用

Meta 的 Get Started 给出的步骤 [S37]：

1. 前置条件：Facebook 账号或 managed Meta account、完成开发者注册、一台能收发测试消息的 WhatsApp 设备。
2. 在 Meta App Dashboard 新建应用，选择 “Connect with customers through WhatsApp” 用例，并选择或新建一个 business portfolio。
3. 在 API Setup 页面把应用连接到一个 Messaging account（也可以新建），记下 Messaging account ID。
4. 点击 “Generate access token”，选择 From 号码，填 To 号码，发送第一条消息；收到后回复一次，即打开 customer service window。
5. 按测试 webhook 指南搭一个端点，观察收到的 payload。
6. 创建 system user 并生成长期 token（见下）。
7. 在 customer service window 内发送非模板消息。

平台资源要求：一个 business portfolio、一个 WhatsApp account、一个 Messaging account、一个 business app，以及相应的 access token 和权限 [S36]。

#### 申请电话号码

- 开始使用 Cloud API 时，Meta 会自动创建测试用的 WhatsApp account、Messaging account 和一个**测试电话号码**；测试号码的 messaging limit 较宽松，发送模板消息也不需要绑定付款方式 [S36][S48]。
- 正式号码：号码必须归你所有、带国家码和区号（不支持短码）；已经在使用 WhatsApp 的号码必须先删除 WhatsApp 账号才能注册；被封禁的号码需要先申诉解封 [S48]。注册后号码仍可正常接打电话和收发短信，但**不能再用于 WhatsApp 应用** [S48]。
- 注册只能通过 API 完成：先在 WhatsApp Manager 添加并验证号码（短信或电话验证码），再 `POST <PHONE_NUMBER_ID>/register`，body 为 `{ "messaging_product": "whatsapp", "pin": "<6 位数字>" }`，`pin` 是该号码的 two-step verification PIN [S47]。每个号码 72 小时内最多 10 次注册请求，超出返回错误码 `133016` [S47]。
- 新建的 business portfolio 最多注册 2 个号码；完成商家验证或 messaging limit 达到 2,000 后自动提升到 20 [S48]。

#### 获取访问令牌

- 直接开发者使用 **System User access token**（system token），它是长期有效的，代表商家或组织内的自动化服务；Tech Provider 和 solution partner 则使用 Business Integration System User access token（需要实现 Embedded Signup）[S43]。
- 生成步骤：Business settings › System users › 新建 system user（Admin 或 Employee）› Assign assets，给应用授予 Manage app，并给 WhatsApp account 和 Messaging account 授予访问权 › Generate token，勾选 `business_management`、`whatsapp_business_management`、`whatsapp_business_messaging` 三项权限 [S37][S43]。
- App Dashboard › WhatsApp › API setup 页面每次访问都会生成一个新的 User access token，但它很快过期，只适合首次测试 [S43]。
- token 是不透明字符串，长度可变，不要解析或对其格式做假设 [S43]。
- 如果 system user 对 WhatsApp account 或 Messaging account 没有访问权，接口会返回错误码 `200` [S43]。

#### 测试号码的限制

- 文档只说测试号码 “have relaxed messaging limits”，并且不需要付款方式即可发送模板消息 [S36]。测试号码每 24 小时能发往多少个用户、能主动发多少条模板消息等具体数字，在本次抓取的页面里没有出现，属于 **未确认**。
- 测试资源随 business portfolio 一并创建，删除需要满足：是该 portfolio 的 admin、没有其他应用关联、portfolio 未关联其他 WhatsApp account 或 Messaging account、WhatsApp account 未关联其他号码 [S36]。

## 4. 回复预算

### 4.1 Baileys 路线

- Baileys 文档没有公布任何发送频率上限或封号阈值，属于 **未确认**。能确认的只有定性的说明：收件人举报会导致号码被封，没有任何发送节奏能让未经请求的消息变得安全 [S25]；FAQ 要求不要 spam [S23]。
- 文档提到的唯一具体限流场景是群消息：不缓存群元数据时每次发送都要请求成员列表，会很快触发限流 [S24][S23]。
- `dsh-im` 的 WhatsApp runtime 里没有发送限流器；`RecentWhatsappOutboundIds`（256 条、5 分钟）只用于抑制自己消息的回显，不是限流 [S21:393-423]。
- 调研时旧文档 `backends/whatsapp/docs/README.md`（已删除）写的 “不做限流；dsh 一轮多气泡可能触发 WhatsApp 风控” 只是线索，没有外部来源可以核实具体阈值。

### 4.2 Cloud API 路线

- **24 小时 customer service window**：用户给商家发消息或打电话后开始计时，用户再次发消息或打电话会重置为 24 小时；窗口内可以发任意非模板（service）消息，窗口关闭后只能发模板消息 [S40]。超过 24 小时再发非模板消息会得到错误码 `131047` [S55]。
- **窗口内可回复的条数**：当前文档没有 “每条用户消息可免费回复 N 条” 的规则，窗口内对回复条数没有单独上限；约束来自下面两条。
- **按条计费**：Meta 自 2025-07-01 起按消息计费，只对商家发给用户且已送达的消息收费，用户发给商家的消息不收费 [S44]。service 消息在 2024-11-01 至 2026-09-30 期间免费；**自 2026-10-01 起恢复收费**，每个商家电话号码每月有 1,000 条免费送达的 service 消息额度，不累积、每月重置，第 1,001 条起按费率卡收费；未绑定付款方式时，免费额度内照常送达，额度用完后不再送达 [S44]。
- **同一用户的配对速率**：同一商家号码向同一用户最多每 6 秒 1 条（约每分钟 10 条、每小时 600 条），允许 6 秒内突发最多 45 条，但会预支后续额度；超限返回错误码 `131056`，建议按 4^X 秒退避重试 [S36][S55]。
- **吞吐量**：每个商家号码默认每秒最多 80 条消息，可以申请提升 [S36]。
- **主动消息上限（messaging limits）**：在 customer service window 之外，24 小时滚动周期内可触达的唯一用户数。新建 portfolio 为 250，可通过商家验证或 30 天内用高质量模板送达 2,000 条提升到 2,000，之后自动扩展到 10,000、100,000、不限；该上限在 portfolio 层级由所有号码共享 [S46]。
- **Graph API 请求速率**：对 Messaging account 的部分管理端点默认每应用每小时 200 次，已有注册号码的活跃 account 为 5,000 次 [S36]。
- **消息质量**：WhatsApp 依据用户举报、拉黑、静音等信号给号码打质量分，文档建议避免每天发送过多消息 [S40]；因大量消息被拉黑或举报而被限制发送时返回错误码 `131048` [S55]。
- **AI 供应商条款**：dsh-imi 属于通用 AI 助手类产品，需要特别注意这一条。WhatsApp Business Platform 服务条款（2026-01-15 更新）把 LLM、生成式 AI 平台、通用 AI 助手等的提供方定义为 “AI Providers”，**只在 Meta 法律上必须允许的市场允许其在平台上提供通用 AI 助手**；并且自 2026-02-16 起对部分市场的 service 消息单独收费（例如英国自 2026-12-15 起收费，巴西自 2026-03-11 起收费，土耳其自 2026-10-15 起不收费）。AI Provider 需要发邮件到 `wabp_aiprovider@meta.com` 申请 [S45]。这条对 Cloud API 路线是否可用于本产品、以及在哪些市场可用有直接影响，建议设计时单独评估。
- 群消息有单独的定价页面 `groups/pricing`，本次没有逐条阅读，群消息预算属于 **未确认**。

## 5. Markdown 渲染

- **官方说明：未确认。** 本次抓取的 Meta 文档页面（`messages/send-messages`、`messages/text-messages`、`reference/whatsapp-business-phone-number/message-api`、`templates/components`）里都没有关于 WhatsApp 客户端文本格式（粗体、斜体、删除线、等宽）及其语法的说明；WhatsApp 帮助中心（`faq.whatsapp.com`）的页面是客户端渲染的，本次未能取到正文。唯一的间接线索是 Messages API 参考里 interactive 消息 `body.text` 字段的描述：“Emojis and markdown are supported.” [S56]。
- **`dsh-im` 采用的方言**（它是仓库级唯一的实现证据，可视为社区经验而非官方规范）[S31]：

  | Markdown | 转换后 |
  |---|---|
  | `**x**` 或 `__x__` | `*x*` |
  | `*x*` | `_x_` |
  | `~~x~~` | `~x~` |
  | 行内代码 | 用反引号包裹 `` `x` ``；代码内本身含反引号时保持原样 |
  | 围栏代码块 | 去掉语言标记，保留三个反引号 |
  | `# 标题` | `*标题*`（标题里已有 `*`、`_`、`` ` `` 时不转换） |
  | `[label](https://url)` | `label (url)` |
  | 表格 | 原样保留 |

  它在转换前先把代码、URL 和转义字符暂存起来，避免它们被误当成格式标记 [S31:3-26]。`dsh-im` 的设计文档也只写了由渠道适配器把 Markdown 转成 “WhatsApp 格式” 或纯文本，没有列出语法细节 [S34]。
- **关闭方式：未确认。** 没有找到如何在消息里禁用格式渲染的官方说明。`dsh-im` 的做法是保护代码和 URL，而不是整体关闭渲染 [S31]。
- Baileys 路线与 Cloud API 路线发出的是同一种 WhatsApp 文本消息，客户端渲染规则理论上相同，但两条路线在各自官方文档里都没有确认；上线前应在真机上验证粗体、斜体、删除线、等宽四种样式的实际显示效果。
- 调研时旧文档 `backends/whatsapp/docs/README.md`（现已删除）把 “Markdown 转换” 列为不支持项，与上面的结论一致。

## 6. 其它对实现有用的事实

### 6.1 群聊里怎样判定一条消息 @ 了登录账号

- **Baileys 路线**：读取 `contextInfo.mentionedJid`，判断其中是否有本账号的 JID。难点在于 PN 和 LID 是两个独立的标识，`dsh-im` 的做法是把 `socket.user.id`、`socket.user.lid`、`socket.user.phoneNumber` 三个别名都算作本账号，先用 `jidNormalizedUser` 去掉设备后缀再比对 [S21:301-312,832-845]。它还把 “引用/回复了 bot 自己发过的群消息” 也视为被 @，条件是 `contextInfo.participant` 是本账号且 `stanzaId` 是已记录的 bot 消息 id [S21:349-351][S33:17-30]。`dsh-im` 的访问模式文档也说明开放模式会响应其他群成员对该账号的提及或回复 [S35]。
- **Cloud API 路线**：群功能需要商家是 Official Business Account（OBA）才能使用 [S50]。发送群消息时 `recipient_type` 填 `group`，`to` 填 Groups API 给出的 group ID [S51]。入站群消息 webhook 的 `messages[]` 里有 `group_id`、`from`、`text.body`、`type`，但文档给出的结构里**没有 mention 元数据字段** [S52]。因此怎样可靠地判断群里有人 @ 了商家号码，在本次来源里属于 **未确认**；如果只能靠匹配正文中的 `@商家名`，需要自行设计并验证。

### 6.2 会话凭据的有效期与重新登录的条件

| | Baileys 路线 | Cloud API 路线 |
|---|---|---|
| 凭据形态 | auth 目录里的 `creds` + Signal keys [S15] | access token（字符串）+ 业务号码注册状态 [S43][S47] |
| 有效期 | 文档未给出固定期限；见 3.1 列出的登出条件。手机长期不活跃的登出时限 **未确认** | system token 长期有效，User token 很快过期；具体时长文档未写，属于 **未确认** [S43] |
| 何时需要重新登录 | 收到 `401`；`chatModify` 误用导致全部设备登出；凭据未保存 [S15][S24] | token 失效时重新生成；号码 deregister 后必须重新 register 才能继续使用 [S47] |
| 多实例 | 一个号码一个 socket，否则 `440` [S25] | 无状态 HTTPS，可多实例；webhook 需自行去重 [S39] |

### 6.3 文件与图片

**Baileys 路线**

- 发送图片：`{ image: { url: '…' }, caption: '…' }`；`image` 的值可以是 `Buffer`、`{ url }` 或 `{ stream }`，文档建议优先用 `{ url }` 或 `{ stream }` 以降低内存占用 [S20]。发送文件用 `{ document: …, mimetype, fileName }`，发送图片用 `{ image, mimetype }`，这是 `dsh-im` 的 `sendFile` / `sendImage` 采用的内容形态 [S21:602-615]。
- 下载媒体：`downloadMediaMessage(msg, 'stream' | 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })`。WhatsApp 会在一段时间后删除服务器上的媒体，过期后下载返回 404；传入 `reuploadRequest` 后 Baileys 会在遇到 404 或 410 时自动请求另一台关联设备重新上传 [S20][S24]。
- 上传超时：Node.js 下某次上传 60 秒无网络活动就换下一个上传主机，可以用 `sendMessage` 的 `mediaUploadTimeoutMs` 调整 [S20]。`dsh-im` 把上传超时设为 120 秒、图片下载超时 15 秒、入站图片上限 5 MB [S21:29-32]。
- 音频需要在所有设备上正常播放时要转成 Ogg/Opus（`libopus`、单声道）[S20]；GIF 要以 `.mp4` 加 `gifPlayback: true` 发送 [S20]。
- 缩略图依赖可选的 `jimp` 或 `sharp`，视频缩略图依赖系统安装的 `ffmpeg` [S20][S13]。

**Cloud API 路线**

- 发送媒体需要先 `POST /<PHONE_NUMBER_ID>/media` 上传得到 media ID，或者直接在消息里给出公网可访问的 `link`；使用 `link` 时 Cloud API 会缓存 10 分钟 [S54][S40]。
- 大小上限：音频（AAC、AMR、MP3、M4A、OGG/Opus）16 MB；文档（txt、xls/xlsx、doc/docx、ppt/pptx 等）100 MB [S54]。
- 媒体下载需要单独的 Media Download API 接口 [S54]。

### 6.4 已知的坑

**Baileys 路线**

- 不要每次连接都调用 `fetchLatestWaWebVersion` 拉最新 Web 版本，新版本可能不兼容；文档建议使用 Baileys 自带的默认版本 [S23]。`dsh-im` 在收到 `405` 时才会刷新一次版本号 [S22:183-202]。
- 消息发送失败后对方看到 “this message can take a while”，原因是没有实现 `getMessage` 让 Baileys 重发原始消息 [S24][S16]。`dsh-im` 的 `getMessage` 固定返回 `undefined`，并因此无法可靠解密投票更新 [S22:147][S34]。
- 投票结果是加密的，通过 `messages.update` 事件到达而不是新消息，需要 `getMessage` 和 `getAggregateVotesInPollMessage` 才能解密 [S16][S24]。
- `messages.upsert` 的 `append` 类型会重复投递历史消息；`dsh-im` 只接受时间戳不早于会话启动前 60 秒的 `append` 消息 [S22:217-224]。调研时旧文档 protocol.md（现已删除）则直接丢弃全部 `append`。
- 自己发出的消息会以 `fromMe: true` 回流到 `messages.upsert`，自聊场景下与真人消息难以区分；`dsh-im` 在发送前先生成随机 `messageId` 登记，收到匹配的 id 就丢弃 [S21:537-560]。
- `dsh-im` 在 LID 形态的自聊里观察到关联手机收不到编辑，因此在该场景下不使用流式编辑，改为直接发送新消息 [S21:562-565]。
- 首次连接时如果 `syncFullHistory` 为 true，历史消息会通过 `messaging-history.set` 分批到达，大历史会明显拖慢启动 [S14][S16]。

**Cloud API 路线**

- webhook 会重试、会乱序、可能重复，必须按消息 `id` 去重并按 `timestamp` 排序 [S38][S39]。
- 发送接口返回成功只代表已受理，送达与否要看 `statuses` webhook；`failed` 状态不能被迟到的 `sent` 覆盖 [S40][S38]。
- 回复某条消息时，如果原消息已删除或已转入长期存储（通常 30 天后），或者回复的是模板消息，气泡上方不会显示被引用的消息 [S42]。
- 号码在 `register` 之前不能用来收发消息；注册请求 72 小时内上限 10 次 [S47]。
- 群功能只对 Official Business Account 开放 [S50]。

### 6.5 对调研时旧文档线索的核实结果（protocol.md、README.md 均已删除）

| 线索（出处） | 核实结果 |
|---|---|
| 固定 `@whiskeysockets/baileys@7.0.0-rc14`，MIT（README） | 已核实 [S6] |
| 传递依赖 `libsignal@6.0.0` 是 GPL-3.0（README、protocol.md） | 已核实 [S8]；7.2.x 已改为 MIT 的 `libsignal@7.0.1` [S9] |
| “required peer `sharp`”（README） | 已核实：rc14 中 `sharp` 是未标 optional 的 peer dependency [S6]；7.2.3 已标 optional [S7] |
| 同一 auth 目录只能一个进程，否则 close 440（protocol.md） | 已核实 [S25] |
| 401 为 loggedOut、515 为 restartRequired 需重连（protocol.md） | 已核实 [S15] |
| 405 表示 Web 版本被拒（protocol.md） | Baileys 文档未列出，仅见于 `dsh-im` 代码 [S22]，**未确认** |
| 文本上限 4000 UTF-16 code unit（protocol.md） | Baileys 文档无此数字；`dsh-im` 采用同一数值 [S21]，官方上限 **未确认** |
| 手机长期不打开 WhatsApp 可能被登出（README） | Baileys 文档未提及时限，**未确认** |
| 非官方客户端，有被封风险（README） | 已核实为定性说明 [S23][S25]，阈值 **未确认** |

## 7. 引用清单

仓库来源的格式为 `仓库短名 @ commit:路径:行号`；网页来源的格式为 `URL（访问日期，小节名）`。所有网页的访问日期均为 2026-12-17。

### 仓库

- [S1] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:vendor/im/README.md:9-14`（Manifest 表，列出全部 IM 包）
- [S2] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/README.md:28-35`（connector 插件清单）
- [S3] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/client/ui-primitives/src/client/SiteGlyph.tsx:38,87-88`（`siWhatsapp` 链接图标）
- [S4] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:package.json:129-132`（`devDependencies` 中的 `@whiskeysockets/baileys: 7.0.0-rc14`）
- [S5] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:package-lock.json:1500-1526`（rc14 的依赖、peer、`hasInstallScript`）
- [S21] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/whatsapp-runtime.mjs:5-13,29-56,92-107,148-161,301-312,314-375,393-423,508-560,562-615,696-711,828-845,886-888`
- [S22] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/whatsapp-web-session.mjs:3-8,46-65,139-149,162-170,171-216,217-229`
- [S29] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/whatsapp-controller.mjs:13-15,110-172,363-385`
- [S30] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/whatsapp-web-version.mjs:3-46`
- [S31] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/whatsapp-markdown.mjs:1-59`
- [S32] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/config-store.mjs:12-16,22-31,159-167`
- [S33] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/whatsapp/state-store.mjs:3,17-30`
- [S34] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:docs/方案/渠道原生能力建设方案.md:483,693,792`
- [S35] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:docs/访问模式.md:13`

### Baileys

- [S6] https://registry.npmjs.org/@whiskeysockets/baileys/7.0.0-rc14 （2026-12-17，包元数据：license、engines、scripts、dependencies、peerDependencies、peerDependenciesMeta）
- [S7] https://registry.npmjs.org/@whiskeysockets/baileys/latest （2026-12-17，7.2.3 包元数据）
- [S8] https://registry.npmjs.org/libsignal/6.0.0 （2026-12-17，license 字段）
- [S9] https://registry.npmjs.org/libsignal/latest （2026-12-17，7.0.1 license 与 dependencies）
- [S10] https://registry.npmjs.org/whatsapp-rust-bridge/0.5.4 （2026-12-17，license 与 description）
- [S11] https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md （2026-12-17，Baileys monorepo、Docs 章节）
- [S12] https://baileys.wiki/status.md （2026-12-17，Project status）
- [S13] https://baileys.wiki/installation.md （2026-12-17，Requirements、Install the stable release、Test unreleased changes、Optional peer dependencies、Summary of peer dependencies）
- [S14] https://baileys.wiki/concepts/socket-config.md （2026-12-17，Required options › auth、Identity and browser、Receiving full message history、markOnlineOnConnect、syncFullHistory、printQRInTerminal、Message reliability › getMessage、cachedGroupMetadata）
- [S15] https://baileys.wiki/authentication/session-management.md （2026-12-17，useMultiFileAuthState、How the auth state is structured、Saving Signal keys、Stream error status codes、Building a database-backed auth store）
- [S16] https://baileys.wiki/concepts/events.md （2026-12-17，Listening to events、connection.update、creds.update、messages.upsert、messages.update、messaging-history.set、Event sequence on first connection）
- [S17] https://baileys.wiki/concepts/jids.md （2026-12-17，JID formats、PN ↔ LID: the dual-identity model、Multi-device JIDs、JID helper functions、What not to do）
- [S18] https://baileys.wiki/messaging/sending-messages.md （2026-12-17，Text message、Quote / reply、Mention a user、Reaction message）
- [S19] https://baileys.wiki/messaging/message-actions.md （2026-12-17，Edit a message、Mark messages as read、Update presence）
- [S20] https://baileys.wiki/messaging/media-messages.md （2026-12-17，Sending media、Audio message、GIF message、Upload timeout、Thumbnail generation、Downloading received media、Re-uploading old media）
- [S23] https://baileys.wiki/faq.md （2026-12-17，Is Baileys affiliated with WhatsApp?、Why am I getting rate-limited or banned when sending to groups?、Should I always update to the latest WhatsApp Web version?、How do I stop notifications from disappearing on my phone?、Is the Mobile API supported?）
- [S24] https://baileys.wiki/advanced/troubleshooting.md （2026-12-17，Connection keeps dropping、Messages failing to send、Group messages failing or being slow、Getting logged out of all devices、Session expired、Media not downloading）
- [S25] https://baileys.wiki/production.md （2026-12-17，Self-hosting checklist：Store the session in a database、Keep one active socket per number、Reconnect by status code、Queue what you send、Plan for updates）
- [S26] https://baileys.wiki/features/groups.md （2026-12-17，Query group metadata、Caching group metadata）
- [S27] https://baileys.wiki/authentication/qr-code.md （2026-12-17，Basic setup、Scan the QR code、Keeping the connection alive）
- [S28] https://baileys.wiki/authentication/pairing-code.md （2026-12-17，Setup、Phone number format）

### Meta WhatsApp Business Platform 文档

- [S36] https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform （2026-12-17，WhatsApp Business Platform Cloud API、Webhooks、Key resources、Test resources、Throughput、Rate limits、Pair rate limits、Terms and policies）
- [S37] https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started （2026-12-17，Prerequisites、Step 1–7）
- [S38] https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview （2026-12-17，Permissions、Fields、Payload size、Webhook delivery failure、Webhook timestamps and delivery order、Troubleshooting）
- [S39] https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint （2026-12-17，TLS/SSL、GET requests、POST requests、Batching、Configure webhooks）
- [S40] https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages （2026-12-17，Customer service windows、Pricing、Message types、Message quality、Requests、Responses、Media caching、Delivery sequence of multiple messages、WhatsApp user phone number formats）
- [S41] https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/text-messages （2026-12-17，Request parameters）
- [S42] https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/contextual-replies （2026-12-17，Limitations、Post body）
- [S43] https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens （2026-12-17，System user access tokens、Generate system user access tokens、User access tokens、Token format）
- [S44] https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing （2026-12-17，How Meta charges for messages、Charges by message category、When Meta does not charge、Free tier of monthly service messages、Effective July 1, 2025 or prior）
- [S45] https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers （2026-12-17，Who this applies to、Why Meta is charging、What and where Meta will charge、Markets and effective dates）
- [S46] https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits （2026-12-17，正文、Increasing your limit、Automatic scaling）
- [S47] https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/registration （2026-12-17，Register a business phone number、Limitations、Parameters、Deregister a business phone number）
- [S48] https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/phone-numbers （2026-12-17，正文开头、Eligibility requirements、Registered number cap）
- [S49] https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/text （2026-12-17，Triggers、Syntax、Parameters）
- [S50] https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/get-started （2026-12-17，Eligibility for Groups API、Prerequisites、Step 2、Step 3）
- [S51] https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/groups-messaging （2026-12-17，Send group message）
- [S52] https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/group （2026-12-17，Triggers、Syntax）
- [S53] https://developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators （2026-12-17，正文与 Request syntax）
- [S54] https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media （2026-12-17，Supported media types）
- [S55] https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes （2026-12-17，Throttling errors：`131048`、`131056`、`133016`；`131047`、`131026`）
- [S56] https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api （2026-12-17，Components › BodyObject）

### 本仓库调研时的旧文档线索（不作为事实来源，现已删除）

- `backends/whatsapp/docs/protocol.md`
- `backends/whatsapp/docs/README.md`
- `backends/whatsapp/login/README.md`（不存在）

## 8. 机器人账号数量上限（2026-12-18 补查）

- **Cloud API · 号码**：一个 business portfolio（商务管理账号）新建时最多注册 **2 个**商家电话号码；完成商家认证、或 messaging limit 达到 2,000 后，Meta **自动**把上限提到 **20 个**，并触发 `business_capability_update` webhook（`max_phone_numbers_per_business` 为新上限）。计数单位是 business portfolio。来源：https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/phone-numbers（2026-12-18，小节 Registered number cap）。
- **Cloud API · 账号**：一个 WhatsApp account（WAAC）只持有一个号码（"Each business phone number maps to one WhatsApp account"），所以号码上限就是 bot 数量上限；business portfolio "initially limited to 20 WhatsApp account hierarchies"；一个 WhatsApp account 或 Messaging account 只能属于一个 portfolio。来源：https://developers.facebook.com/documentation/business-messaging/whatsapp/whatsapp-business-accounts（2026-12-18，正文开头；小节 Limitations）。
- **Cloud API · 能否提升**：2→20 是自动提升，无需申请；超过 20 个号码、超过 20 个 account hierarchy 的提额途径，以及一个 portfolio 能建多少个 Messaging account，上述两页都没有写——**未确认**。
- **Baileys · 一个账号能关联几台设备**：最多 **4 台**，原文 "You can stay connected by linking up to four devices at a time to your account"；关联设备 30 天不活跃会被自动断开；同页警告 "Your account may be temporarily or permanently banned if you link to an unofficial WhatsApp app or website"。来源：https://faq.whatsapp.com/378279804439436（2026-12-18，小节 About linked devices 正文；Keep your account safer；Unofficial apps）。该页是客户端渲染，直接抓取只得标题，正文经 r.jina.ai 渲染同一 URL 取得；Baileys FAQ 的 "Is Baileys affiliated with WhatsApp?" 条目也指向这一页（https://baileys.wiki/faq.md，2026-12-18）。
- **Baileys · 一份设备身份能否多个进程共用**：不能。同一份凭据的两个 socket 会以 `440`（`connectionReplaced`）互相顶掉，并发写入还会损坏会话；多 worker 部署要按号码加锁，滚动发布先停旧进程再连新进程；"two copies of one session can invalidate it"。来源：https://baileys.wiki/production.md（2026-12-18，小节 Self-hosting checklist › Keep one active socket per number；Move between them › Session import）。结论：一个 WhatsApp 账号最多跑 4 个各自配对的 Baileys 实例，每个实例只能单进程。

## 9. 媒体与引用：Baileys 事实与参考（2026-12-20 补查）

> 目的：为「图片 / 文件 + 引用」的设计（[设计 §14](../design/whatsapp.md#14-媒体与引用设计2026-12-20-追加)）核实协议库事实。
> **本机未安装 Baileys**（`node_modules/@whiskeysockets/baileys` 不存在，README 要求用户手动安装），本节的 SDK 事实全部来自 Baileys 仓库
> **`v7.2.3` 标签**的源码（`https://raw.githubusercontent.com/WhiskeySockets/Baileys/v7.2.3/packages/baileys/src/…`，2026-12-20 抓取，
> 下文路径省略前缀 `packages/baileys/src/`）、`packages/proto/WAProto.proto`（同一标签）与文档站 `baileys.wiki`（访问日期 2026-12-20）。
> 行号以这些抓取件为准；与安装后的 `lib/` 编译产物行号不同，实现时以真实类型为准（设计 §2.1 的 `tsconfig.verify.json` 校验）。
> dsh-im 事实来自仓库 `https://github.com/xmanrui/dsh-im`（commit `608e46cf`，与 §1.1 相同）。本节新增来源编号从 [S57] 起、[D8] 起。

### 9.1 新增来源

| 编号 | 来源 |
| --- | --- |
| S57 | Baileys `v7.2.3`：`Types/Message.ts:72-74`（`WAMediaUpload`）、`:116`（`DownloadableMessage`）、`:220-222` / `:252-255`（`image` / `document` 内容形状）、`:414`（`messageId`）、`:447`（`mediaUploadTimeoutMs`）、`:490`（`quoted`） |
| S58 | Baileys `v7.2.3`：`Utils/messages-media.ts:49`（临时目录 = `tmpdir()`）、`:391-411`（`getStream`）、`:697-716`（`encryptedStream` 落盘）、`:895-919`（`downloadContentFromMessage`）、`:936-1074`（`downloadEncryptedContent`、MAC 校验）、`:1125-1202`（Node 上传、空闲超时）、`:1281-1358`（逐主机上传） |
| S59 | Baileys `v7.2.3`：`Utils/messages.ts:84-90`（`MIMETYPE_MAP`）、`:140-177`（`prepareWAMessageMedia` 的 `fileName` / `mimetype` 缺省）、`:195`（缩略图条件）、`:338-368`（落盘与清理）、`:748`（媒体走 `prepareWAMessageMedia`）、`:764`（`mentions`）、`:886-887`（出站 `contextInfo.stanzaId` / `quotedMessage`）、`:939`（`id: options?.messageId`）、`:963-968`（`getContentType`）、`:977-1003`（`normalizeMessageContent`）、`:1016-1057`（`extractMessageContent`）、`:1231-1300`（`downloadMediaMessage`）、`:1303-1313`（`assertMediaContent`） |
| S60 | Baileys `v7.2.3`：`Socket/messages-send.ts:2421-2438`（socket 绑定的 `downloadMediaMessage` / `downloadContentFromMessage`，注释「extracted from a quoted message」）、`:2465-2479`（导出与 `updateMediaMessage`）、`:2526-2772`（`sendMessage`：`messageId` 生成、`generateWAMessage`、`relayMessage`） |
| S61 | Baileys `v7.2.3`：`Defaults/index.ts:100-103`（`MEDIA_PATH_MAP`：image → `/mms/image`，document → `/mms/document`） |
| S62 | Baileys `v7.2.3`：`packages/proto/WAProto.proto:1565-`（`ContextInfo`：`stanzaId = 1`、`participant = 2`、`quotedMessage = 3`、`remoteJid = 4`、`mentionedJid = 15`）、`:2722-`（`Message`）、`:2766`（`documentWithCaptionMessage = 53`，类型 `FutureProofMessage`）、`:3161-`（`DocumentMessage`：`url = 1`、`mimetype = 2`、`fileLength = 5`、`mediaKey = 7`、`fileName = 8`、`directPath = 10`、`jpegThumbnail = 16`、`contextInfo = 17`、`caption = 20`）、`:3444-`（`ImageMessage`：`url = 1`、`mimetype = 2`、`caption = 3`、`fileSha256 = 4`、`fileLength = 5`、`height = 6`、`width = 7`、`mediaKey = 8`、`directPath = 11`、`mediaKeyTimestamp = 12`、`jpegThumbnail = 16`、`contextInfo = 17`、`viewOnce = 25`） |
| S63 | `dsh-im @ 608e46cf:src/channels/whatsapp/whatsapp-runtime.mjs:29-32`（常量）、`:92-107`（`messageContext` / `messageText`）、`:110-161`（`whatsappReplyAttachments` / `whatsappReplyReference`）、`:164-248`（`downloadWhatsappImage`）、`:251-283`（`whatsappImageSource` / `whatsappFileSource`）、`:285-299`（`createWhatsappMediaDownloader`）、`:339-377`（`normalizeWhatsappMessage`：图片 / 文件来源、引用）、`:602-615`（`sendFile` / `sendImage`）、`:620-691`（`#sendArtifact`） |
| S64 | https://baileys.wiki/messaging/media-messages.md （2026-12-20，`WAMediaUpload` 三种形态、Sending media、Upload timeout、Thumbnail generation、Downloading received media、Re-uploading old media） |
| S65 | https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media （2026-12-20，Supported media types：图片 5 MB、文档 100 MB、视频 16 MB、音频 16 MB；Media message download constraints） |

### 9.2 入站媒体消息的字段

WhatsApp Web 协议用 protobuf 定义消息，字段以 [S62] 为准：

| 字段 | `imageMessage` | `documentMessage` | 用途 |
| --- | --- | --- | --- |
| `url` | `string`（字段 1） | `string`（字段 1） | 媒体下载地址；可能是 `a.whatsapp.net` 的占位地址（不解析），此时靠 `directPath`（`messages-media.ts` 注释「Some media messages … carry a `url` on `a.whatsapp.net`, which doesn't resolve」）[S58] |
| `directPath` | `string`（11） | `string`（10） | 下载路径，Baileys 拼到 `media_conn` 给出的主机或默认 `mmg.whatsapp.net` 上（`getUrlFromDirectPath`）[S58] |
| `mediaKey` | `bytes`（8） | `bytes`（7） | HKDF 派生 AES-256-CBC 密钥与 HMAC 密钥（`getMediaKeys`）；**没有它无法解密**（`Cannot derive from empty media key`）[S58] |
| `mimetype` | `string`（2） | `string`（2） | 平台声明的 MIME；文档消息可能缺失（dsh-im 做了缺失兜底）[S63] |
| `caption` | `string`（3） | `string`（20） | 说明文字；本 backend 已把它当正文（`src/inbound.ts` `extractText`，`:124-134`） |
| `fileName` | — | `string`（8） | 文件显示名；缺失时 Baileys 发送侧缺省为 `'file'`（`messages.ts:172-173`）[S59] |
| `fileLength` | `uint64`（5） | `uint64`（5） | 字节数；protobuf 里是 `number` / `Long` / `string` 三种之一，dsh-im 用 `mediaSize()` 做了三种形态的归一（`whatsapp-runtime.mjs:165-174`）[S63] |
| `fileSha256` / `mediaKeyTimestamp` / `jpegThumbnail` / `width` / `height` / `viewOnce` / `contextInfo` | 有 | 部分 | 本设计不读（`contextInfo` 已用于 @ 与引用） |

- **`url` 与 `directPath` 至少有一个**，否则 `downloadContentFromMessage` 抛 `No valid media URL or directPath present in message`（`messages-media.ts:916`）[S58]。
  Baileys **不信任消息里的 `url` 的主机**：`parseTrustedMediaUrl` 只接受 `https:`、无端口、无凭据、`*.whatsapp.net`（排除占位的 `a.whatsapp.net`），
  否则忽略 `url`、只用 `directPath`；重定向也只允许同主机或 WhatsApp 媒体主机（`isAllowedRedirect`，`:980`）[S58]。
- **一条消息只有一个媒体**：`Message` 的 `imageMessage` / `documentMessage` / `videoMessage` / `audioMessage` / `stickerMessage` 互斥（protobuf 的 `oneof`）[S62]。
  多图（相册）在 WhatsApp 里是多条消息（`albumMessage` 预告 + 每张图各一条，见 [S64]「Media album」）。
- **包装**：图片 / 文件可能被 `ephemeralMessage`、`viewOnceMessage*`、`documentWithCaptionMessage`（`FutureProofMessage`，字段 53）包住；
  本 backend 的 `unwrapContent`（`src/inbound.ts:103-112`）已经拆这五种，与 Baileys 的 `normalizeMessageContent`（`messages.ts:977-1003`，多拆 `editedMessage`、`associatedChildMessage` 等）[S59] 一致。
  **带说明文字的文件**在 WhatsApp Web 协议里以 `documentWithCaptionMessage { message: { documentMessage: { caption, … } } }` 出现（本仓库测试 `tests/runtime-inbound.test.ts:120` 已覆盖这种形态）。
- **`fileLength` 不能当作硬上限**：它由发送方声明；本设计不用它预判大小（设计 §14.9）。

### 9.3 `downloadMediaMessage`：签名、返回值与中止

签名（`messages.ts:1241-1245`）[S59]：

```ts
downloadMediaMessage<Type extends 'buffer' | 'stream'>(
  message: WAMessage,                       // 需要完整的 { key, message }
  type: Type,
  options: MediaDownloadOptions,            // { startByte?, endByte?, options?: RequestInit, agent?, host? }
  ctx?: { reuploadRequest: (msg: WAMessage) => Promise<WAMessage>; logger: ILogger }
): Promise<Type extends 'buffer' ? Buffer : Transform>
```

- **`'stream'` 返回 `Transform`**（Node `Readable` 子类），解密后的字节**边下载边吐出**（`downloadEncryptedContent`，`messages-media.ts:936-1074`）[S58]；
  **`'buffer'` 返回 `Buffer`**（内部 `for await` 聚合，`messages.ts:1289-1296`）[S59]。
- **MAC 校验在流末尾**：完整下载时扣留最后 10 字节做 HMAC-SHA256 比对，不匹配抛 `Media MAC mismatch`（statusCode 400）；截断抛 `Media file is truncated or malformed`；
  `aes.final()` 失败同样以流错误抛出。合同 §16 要求 `stage` reject 时不留半写文件，所以**消费者必须把流错误当作失败**（`pipeline` 转发源错误，`:1074`）[S58]。
- **中止**：`options.options.signal`（`RequestInit.signal`）传给 `getHttpStream` → `fetch`，`downloadMsg()` 在拿到流之前可被中止；拿到流之后需自行 `stream.destroy()`
  （dsh-im 的做法：`downloadSignal.addEventListener('abort', abortStream)`，`whatsapp-runtime.mjs:181-230`）[S63]。Baileys **不内置超时**。
- **媒体过期与重传**：WhatsApp 服务器上的媒体会在一段时间后删除；下载得到 404 / 410 时，若传了 `ctx.reuploadRequest`，Baileys 自动请求发送方的手机重新上传再重试一次
  （`REUPLOAD_REQUIRED_STATUS = [410, 404]`，`messages.ts:1236-1259`）[S59]；文档建议传 `reuploadRequest: sock.updateMediaMessage`（[S64]「Re-uploading old media」）。
  `updateMediaMessage` 内部用 `authState.creds.me.id` 构造重传请求，并以 `message.key.id` 等待 `messages.media-update`（`messages-send.ts:2479-`）[S60]。
  **它需要 `message.key` 完整**（`id`、`remoteJid`、`fromMe`、`participant`，见 `encryptMediaRetryRequest`）[S58]。
- **socket 绑定版本**：`sock.downloadMediaMessage(message, type, options, ctx)` 自动注入本连接的 `media_conn` 主机（`getMediaHost()`）与 `fetchAgent`，
  签名与独立工具相同（`messages-send.ts:2421-2436`）[S60]。文档站示例用的就是 `sock` 上的方法（[S64]）。
  **本设计用 `sock.downloadMediaMessage`**（有正确的主机，避免打到错误的分片）。
- **不是媒体消息**：`extractMessageContent(message.message)` 为空抛 `No message present`；内容上没有 `url` / `thumbnailDirectPath` 抛 `"<type>" message is not a media message`
  （`messages.ts:1265-1275`）[S59]。
- **缩略图消息**：`'thumbnailDirectPath' in media && !('url' in media)` 时下载的是缩略图（`mediaType = 'thumbnail-link'`）——本设计不碰。

### 9.4 引用消息的下载要求

引用快照在 `contextInfo.quotedMessage`（`Message` 类型，字段 3），附带 `stanzaId`（字段 1，被引用消息的 id）与 `participant`（字段 2，被引用消息的作者 JID）[S62]。
出站时 Baileys 自己也这样写（`messages.ts:886-887`）[S59]，所以两端一致。

**`downloadMediaMessage` 要的是 `WAMessage`（`{ key, message }`），而 `quotedMessage` 只是内容**。两条路：

1. **直接下载（不重传）**：把 `downloadMediaMessage` 拆开用——`extractMessageContent(quotedMessage)` → `getContentType` → `downloadContentFromMessage(media, mediaType, options)`
   （这正是 `downloadMsg()` 的内部步骤，`messages.ts:1264-1298`）[S59]。Baileys 在 socket 上导出了带主机注入的 `sock.downloadContentFromMessage`，注释明说用于
   「a `DownloadableMessage` (e.g. extracted from a quoted message)」（`messages-send.ts:2438-2470`）[S60]。**不需要 `key`**。
2. **拼一个 `WAMessage` 再调 `sock.downloadMediaMessage`**：`{ key: { remoteJid: <当前聊天>, id: stanzaId, participant, fromMe: participant 是本账号 }, message: quotedMessage }`，
   这样 404 / 410 时可以走 `reuploadRequest`。`encryptMediaRetryRequest` 用 `key.id`、`key.remoteJid`、`key.fromMe`、`key.participant` 构造 `<rmr>` 节点发给**自己的手机**
   （`to: jidNormalizedUser(meId)`），手机按 `remoteJid + id + participant + fromMe` 找到原消息重新上传（`messages-media.ts` `encryptMediaRetryRequest`）[S58]。
   `remoteJid` 取当前聊天的 JID 即可（引用跨聊天的情形见 `contextInfo.remoteJid`，字段 4，Baileys 只在跨聊天引用时写入，`messages.ts:890-897`）[S59][S62]。

本设计取 **路 2**（设计 §14.5）：多一个 `reuploadRequest` 的机会，且与正文媒体同一条代码路径；`stanzaId` 缺失时该媒体占位（原稿的「退化为路 1 直下」已砍掉，设计 §14.11）。
**重传是否成功取决于发送方手机是否在线**，无法离线核实——真机验证项（设计 §14.8 末）。

**dsh-im 的做法**：`whatsappReplyReference`（`whatsapp-runtime.mjs:148-161`）只取 `quotedMessage` 的文字与附件**描述**（`whatsappReplyAttachments`，`:120-146`，不下载），
真正下载发生在消费者需要时，用 `{ key: { remoteJid: messageId 中的聊天, id: stanzaId, participant }, message: quotedMessage }` 的形态调同一个 `download`（`:285-299` 的 downloader）[S63]。
它还把 `documentMessage` 的 `mimetype` 以 `image/` 开头的文档当图片、其它当文件（`:123-130`、`:251-256`、`:271-273`）[S63]——本设计沿用（设计 §14.3）。

### 9.5 出站：`sendMessage` 的媒体内容形状

`AnyMediaMessageContent`（`Types/Message.ts:218-262`）[S57]：

```ts
| { image: WAMediaUpload; caption?: string; jpegThumbnail?: string } & Mentionable & Contextable & WithDimensions
| { video: WAMediaUpload; caption?: string; gifPlayback?: boolean; jpegThumbnail?: string; seconds?: number; ptv?: boolean } & …
| { audio: WAMediaUpload; ptt?: boolean; seconds?: number }
| { sticker: WAMediaUpload; isAnimated?: boolean; sound?: WAMediaUpload } & WithDimensions
| { document: WAMediaUpload; mimetype: string; fileName?: string; caption?: string } & Contextable
) & { mimetype?: string } & Editable & AssociableMessage
```

- **`WAMediaUpload = Buffer | { stream: Readable } | { url: URL | string }`**（`Types/Message.ts:72-74`）[S57]；文档站同样写明三种形态对 image / video / audio / document / sticker 一视同仁，
  并建议优先 `{ url }` / `{ stream }` 以降低内存（[S64]）。**结论：7.2.3 接受 `{ stream: Readable }`。**
- `getStream`（`messages-media.ts:391-411`）[S58]：`Buffer` → 包成 Readable；`{ stream }` → 原样用；`{ url }` 以 `http(s)://` 开头 → HTTP 流；`data:` → 整块；**其它（本地路径）→ `createReadStream(url)`**。
- `mimetype` 缺省：image → `image/jpeg`、document → `application/pdf`（`MIMETYPE_MAP`，`messages.ts:84-90`、`:176-177`）[S59]——**所以文件必须显式传 `mimetype`**，否则所有文档都被标成 PDF。
- `fileName` 缺省：document 为 `'file'`（`messages.ts:172-173`）[S59]。
- `caption`：image / video / document 都有（类型层面），但 **`documentWithCaptionMessage` 包装只在 WhatsApp Web 客户端实际发出时才出现**；本设计**不用 caption**（lead 第 3 条：文字单独发）。
- `messageId` 选项（`MiscMessageGenerationOptions.messageId`，`Types/Message.ts:414`）：`generateWAMessageFromContent` 用它作 `key.id`（`messages.ts:939`）[S57][S59]；
  `sendMessage` 默认 `generateMessageIDV2(sock.user?.id)`（`messages-send.ts:2688`）并把它传给 `relayMessage`（`:2772`）[S60]。本 backend 的回声抑制依赖它（设计 §3.6）。
- **缩略图**：`image` 且未给 `jpegThumbnail` 时 Baileys 自动生成，需要可选的 `jimp` 或 `sharp`；**都没装时抛 `No image processing library available`，但被 `addMediaMetadata` 的 try/catch 吞掉只记 warn，消息照常发出**
  （`messages.ts:195-196`、`:222-235`；`messages-media.ts` `extractImageThumb`）[S59][S58][S64]。本 backend 不装 `sharp` / `jimp`（设计 §2.2），接受无缩略图。

### 9.6 上传在 Baileys 内部怎样发生（是否真的流式）

`prepareWAMessageMedia`（`messages.ts:140-`）[S59] 对非频道消息的流程：

1. `encryptedStream(media, mediaType, { saveOriginalFileIfRequired })`（`messages-media.ts:697-`）[S58]：`getStream` 取到源流 → 逐 chunk 做 AES-256-CBC 加密 + HMAC + SHA-256，
   **密文写到 `join(tmpdir(), '<type><id>-enc')`**（`:709-710`）；若需要缩略图 / 时长等元数据，**原文另写一份到 `<type><id>-original`**（`:716`）。背压用 `once(stream, 'drain')`。
2. `addMediaMetadata(originalFilePath)`：从原文文件读缩略图 / 尺寸（image 两者都要）。
3. `options.upload(encFilePath, …)` = `waUploadToServer`（`messages-send.ts` `getWAUploadToServer`，`messages-media.ts:1281-`）[S58]：先 `refreshMediaConn` 拿上传主机列表，**逐主机尝试**（上传路径按类型固定：image → `/mms/image`、document → `/mms/document`，`Defaults/index.ts:100-103`）[S61]；
   Node 上用 `https.request` + `createReadStream(encFilePath).pipe(req)`、显式 `Content-Length`、`timeout: 60 s`（**空闲超时**：60 秒无网络活动才切下一个主机，仍在传输的大文件不被切断）
   （`uploadWithNodeHttp`，`:1125-1202`）[S58][S64]。全部主机失败抛 `Media upload failed on all hosts`（statusCode 500，`:1358`）。
4. 上传完成后 `unlink` 密文与原文临时文件（`messages.ts:362-370`）[S59]。

**对「backend 不写磁盘」的含义**（`backends/README.md` §8）：本 backend 自己不写任何文件，但 **Baileys 内部会把每个出站媒体（原文 + 密文，各一份）落到 `os.tmpdir()`，上传后删除**；
这属于 README §8 的「第三方库内部的行为不在此列」，但要在设计文档与 README 里注明（设计 §14.6、§14.9）。无法通过配置关闭（没有「纯内存」开关；`Buffer` 形态同样经 `encryptedStream` 落盘）。

**内存**：`{ stream }` 形态下源文件逐 chunk 读取、逐 chunk 写临时文件，Node 堆内存有界；`{ url: <本地路径> }` 等价（`getStream` 内部 `createReadStream`）；
`Buffer` 形态要求调用方先整读。**结论：出站用 `{ stream: createReadStream(path) }`，不触发合同 §1 的整读例外**（设计 §14.6）。

### 9.7 大小上限

- **Cloud API（官方唯一数字）**[S65]：图片（JPEG / PNG / 静态 WebP）**5 MB**，且边长 ≤ 4096 px；文档 **100 MB**；视频 **16 MB**；音频 **16 MB**；贴纸 100 KB / 500 KB。
  客户发来超过 100 MB 的文件时 webhook 报错 131052（「Media message download constraints」）。
- **WhatsApp 客户端 / 关联设备路线（Baileys）的上限：未查到**。Baileys 文档站与 FAQ 没有给数字 [S64]；dsh-im 只对**入站图片**自设 5 MB（`DEFAULT_MAX_IMAGE_BYTES`，`whatsapp-runtime.mjs:30`）[S63]，
  对出站没有本地限制。社区常见的说法（文档 100 MB、图片 16 MB 等）没有本次可核实的来源，**不作为事实**。
- **本设计的取舍**（设计 §14.2、§14.10 拍板点 2）：入站不设本地上限（图片受 DSH 单图 50 MiB 兜底，文件流式 + 60 s 超时）；出站按 `stat.size` 预检，
  图片 > 16 MiB、文件 > 100 MiB 直接占位不发（拍板取社区常见值，见设计 §14.10；超限的平台拒绝形态是真机验证项）。

### 9.8 dsh-im 的 whatsapp 媒体与引用做法要点

- **入站来源判定**（`normalizeWhatsappMessage`，`whatsapp-runtime.mjs:339-377`）[S63]：
  - 图片：`imageMessage`（`viewOnce !== true`；一次查看的消息单独处理）或 **`documentMessage` 且 `mimetype ∈ {jpeg, png, webp, gif}`**（`:251-266`）；
    **大小 ≤ 5 MB、15 s 超时**（`:29-31`、`:174-248`）；
  - 文件：`documentMessage` 且 mimetype 不在图片集合（`:269-283`），`'stream'` 下载后把流交给上层（不整读）；
  - 引用：`whatsappReplyReference`（`:148-161`）取 `quotedMessage` 的文字与附件**描述**（图片 / 文件 / 音频 / 视频 / 贴纸的 `kind`），`stanzaId` → `messageId`、`participant` → `authorId`。
  - 跳过「HD 双上传」的预览子消息（`contextInfo.pairedMediaType === SD_IMAGE_PARENT`，`:341-343`）——本设计不做（§14.9）。
- **下载器**（`createWhatsappMediaDownloader`，`:285-299`）[S63]：包一层 `downloadMediaMessage`，注入 `reuploadRequest: socket.updateMediaMessage`；下载用 `AbortSignal.any([signal, AbortSignal.timeout(15 s)])`。
- **出站**（`sendFile` / `sendImage` → `#sendArtifact`，`:602-691`）[S63]：内容形态 `{ document: file.bytes, mimetype, fileName }` / `{ image: file.bytes, mimetype }`——**整块 `Buffer`**（dsh-im 的 `file.bytes` 已在内存里）；
  `mediaUploadTimeoutMs: 120_000`；`messageId` 由 `deliveryKey` 派生（sha256 前 20 位）并**在 `sendMessage` 之前登记**，用于自聊回声抑制；`AbortSignal.timeout(120 s)` 包住等待（只是提前返回，SDK 调用继续）。
- **文字**：`sendText` 按每段 4000 UTF-16 单元分段，只有第一段带 `quoted`（`:508-516`）——本 backend 的出站引用不支持（设计 §1.3），不分首段。

### 9.9 上传形态结论

| 方向 | 形态 | 结论 |
| --- | --- | --- |
| 入站图片 | `sock.downloadMediaMessage(msg, 'stream', { options: { signal } }, ctx)` → 整读到 `Uint8Array` | 图片整读可接受（media.md §4.1；合同 §16 入站 image 只有 `data` 形态） |
| 入站文件 | 同上 `'stream'` → `Readable` 原样交 `context.stage(name, stream)` | **流式**，不整读；`stage` reject / 流错误 → 占位 |
| 入站引用带图 | `{ key: { remoteJid, id: stanzaId, participant }, message: quotedMessage }` 走同一个 `downloadMediaMessage` | 可重传（404 / 410 时）；`stanzaId` 缺失 → 该媒体占位 |
| 出站 image / file | `sock.sendMessage(jid, { image: { stream: createReadStream(path) }, mimetype }, { messageId, mediaUploadTimeoutMs })` / `{ document: { stream }, mimetype, fileName }` | **流式**（`WAMediaUpload` 接受 `{ stream }`），不触发整读例外；Baileys 内部落盘到 `tmpdir()` 后上传（§9.6） |

### 9.10 未查到 / 未确认

- WhatsApp 客户端路线（关联设备）的**官方媒体大小上限**：未查到（只有 Cloud API 的数字 [S65]）。
- Baileys 对单次上传是否有**自己的**大小上限（除主机的 `maxContentLengthBytes` 外）：未查到；`MediaConnInfo.hosts[].maxContentLengthBytes` 存在（`Types/Message.ts` `MediaConnInfo`）[S57]，但只在 `encryptedStream` 的 `remote` 源上检查（`type === 'remote'`，`messages-media.ts` `encryptedStream`）[S58]，本地流 / Buffer 不检查。
- 重传（`reuploadRequest`）在发送方手机离线时的行为与耗时上限：未查到（Baileys 用 `defaultQueryTimeoutMs` 等待 `messages.media-update`）。
- 超限 / 坏文件时 WhatsApp 服务器的拒绝形态（HTTP 状态码或 Boom 消息）：未查到——真机验证项。
