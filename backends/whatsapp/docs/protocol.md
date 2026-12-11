# WhatsApp protocol 摘要

> 本 backend 使用 `@whiskeysockets/baileys@7.0.0-rc14` 的 WhatsApp Web 多设备关联
> （非 Meta Cloud API）。Baileys 需手动安装，见 [README](README.md)；
> GPL-3.0 `libsignal`/native `sharp` 等风险也在 README。

## 1. 账号与 auth

- 关联设备：用户手机 WhatsApp → 已关联的设备 → 关联设备扫码。
- auth state：`useMultiFileAuthState(authDir)` 生成的多文件凭据，核心文件
  `creds.json`。目录 `0700`、文件 `0600`。
- 无 token/密码；auth 目录是唯一凭据。不复制/提交/打印。
- 同一 auth 目录同时只能有一个进程/登录脚本；多进程会互相顶掉（close 440）。

## 2. 连接事件

```js
sock.ev.on('connection.update', (update) => { ... })
```

| 字段/状态 | 含义 | backend 处理 |
|---|---|---|
| `qr` | 未登录/需扫码 | runtime fatal `NOT_LINKED`，不打印/不传递 QR；login 脚本渲染 |
| `connection: 'open'` | 已连接 | `ready=true`，建立账号上下文，重置退避 |
| `connection: 'close'`, status 401 | loggedOut，手机关联被移除 | fatal `LOGGED_OUT`，不重连 |
| status 405 | Web 版本被拒 | fatal `VERSION_REJECTED`，提示升级/`webVersion` |
| status 440 | connectionReplaced | fatal `CONNECTION_REPLACED`，同 auth 只能一个进程 |
| status 515 | restartRequired（配对后常见） | 非 fatal，退避重连；login 脚本重建一次 |
| status 408/428/500/503/其他 | 网络/服务异常 | 非 fatal，1s→30s 退避 |
| status 未知/缺失 | 网络/协议异常 | 非 fatal |

- 状态码提取：`lastDisconnect.error.output.statusCode` → `.data.statusCode` →
  `.statusCode`。
- session 对一次 close/qr 只通知 runtime 一次；旧 session 的迟到事件由 generation
  丢弃。
- 不监听 `messages.update`/`presence.update`/`message-receipt.update`/`call`。

## 3. 入站消息

```js
sock.ev.on('messages.upsert', ({ messages, type }) => { ... })
```

- 只处理 `type === 'notify'`；`append`（历史/离线/自己事件同步）直接丢弃。
- 每条原始消息的关键字段：

| 字段 | 说明 |
|---|---|
| `key.remoteJid` | 私聊 `<digits>@s.whatsapp.net` / `<digits>@lid`；群 `<id>@g.us` |
| `key.remoteJidAlt` | LID/PN 备用地址 |
| `key.fromMe` | 是否本账号关联设备发出 |
| `key.id` | 消息 id；去重/回声抑制 |
| `key.participant` | 群成员 JID；私聊无 |
| `key.participantAlt` | 群成员备用 JID |
| `message.message` | Baileys 消息内容 |
| `messageStubType` | 系统 stub；非 0 整数丢弃 |
| `pushName`/`messageTimestamp` | 不用于身份/路由 |

- 文件中的状态/广播 JID：`status@broadcast`、`...@broadcast`、`...@newsletter`
  全部忽略。
- 固定窗口过滤（合同 §5/§7）：未固定时首条有效消息把其 `remoteJid` 固定为输出点
  （bootstrap，无回执）；已固定后只有该 jid 的普通消息进 core，其它聊天静默忽略。
- 命令截获：在全部既有过滤之后、引用拼装之前，用剔除 `@bot` 并 trim 后的正文精确
  匹配 `/set-window-here`（详见 §8）；命中则固定/重固定 + 回执，不调用 core。

## 4. 消息包装与正文

支持的包装（最多 5 层）：

```text
ephemeralMessage
viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension
documentWithCaptionMessage
```

- 不 unwrap `editedMessage`（编辑不是新输入）。
- 正文按以下顺序取**第一个 trim 后非空**的候选：
  1. `conversation`
  2. `extendedTextMessage.text`
  3. `imageMessage.caption`
  4. `videoMessage.caption`
  5. `documentMessage.caption`
- 纯图片/文件/语音/贴纸没有这些文本 → 忽略；不下载媒体、不转写。
- `protocolMessage`/`reactionMessage`/`pollUpdateMessage`/`pollCreationMessage*`/
  空消息/仅 `messageContextInfo` 包 → 无正文，忽略。

## 5. JID 与 self-chat

- 账号 JID 来源：`socket.user`（或 auth creds 的 `me`）的 `id`、`lid`、
  `phoneNumber`；`id` 可能带 `:device` 后缀，归一为
  `<digits>@s.whatsapp.net` / `<digits>@lid`。
- self-chat：`key.fromMe === true`、非群，且 `remoteJid`/`remoteJidAlt` 属于本账号。
- 非 self-chat 的 `fromMe` 一律丢弃（含群里的自己消息）。
- self-chat 回声：出站每段使用随机 10 字节 hex 大写 `messageId`，先登记再
  `sendMessage`；入站 `key.id` 命中则丢弃。容量 256 + 5 分钟 TTL。
- 服务器未原样回显 `messageId` 时回声抑制可能失效，这是首版已知风险，需真机验证。

## 6. 群 mention 与剥离

- 群聊只响应 `contextInfo.mentionedJid` 中包含本账号的 PN/LID 的消息。
- `contextInfo` 可能在 `extendedTextMessage`/`imageMessage`/`videoMessage`/
  `documentMessage` 上。
- 不做 reply-to-bot；只引用/回复 bot 不触发。
- 正文中的 `@<本账号 user part>` 全部剥除（仅群聊）；边界要求前后不是字母/数字/
  下划线/@，避免误剥 `foo@123...com`。其他用户 `@` 保留；引用内容不剥。
- 剥完为空（只 @bot/空白）不调用 core。

## 7. 引用

- 字段：`contextInfo.quotedMessage`（内容快照）、`contextInfo.stanzaId`、
  `contextInfo.participant`。
- `quotedMessage` 可能是 `ephemeral/viewOnce/documentWithCaption` 包装。
- 取第一个非空 `conversation`/`extendedTextMessage.text`/媒体 caption；无文本
  （纯媒体）省略引用块。
- 格式：每行 `> `，CRLF 归一，去尾部空行，最多 500 字符，块末 `\n` 后直接正文。
- 先剥正文 mention，再拼引用；引用内容不剥。

## 8. 窗口固定与 `/set-window-here`

输出点 = 固定窗口（pin，合同 §7/§15），唯一写入点：

- 未固定时：首条有效输入（self-chat/私聊/群真 @，且过 accessMode + `allowedUsers`）
  把入站 `remoteJid` 固定为窗口；bootstrap 无回执。
- 已固定后：固定窗口的普通消息照常进 core；其它聊天的普通消息静默忽略——不调
  `input`、不回复、不提示、不刷新任何锚点。
- `/set-window-here`：任何聊天的有效消息都处理。识别用剔除 `@bot` 后、引用拼装
  **之前**的正文，trim 后恰好相等才命中；平台引用块不阻碍识别；用户手打 `> ` 行、
  带参数/多余文字/多行/大小写不同都不算命令。命中后把 pin 设为该消息 `remoteJid`，
  发送回执并 return，不调 core。命令在 accessMode/`allowedUsers` 之后，非白名单
  用户不能抢窗口。
- 固定粒度 = 聊天 jid：self-chat、每个私聊、每个群互不相同。不持久化，重启回未
  固定态；普通输入和 `send` 都不移动 pin。
- 回执 `[窗口] 已固定在此处。`：与 `send` 共用出站串行点，独立 deadline（默认等于
  `sendTimeoutMs`）+ stop signal race；投递前登记随机 messageId，返回后再登记服务器
  id（self-chat 回声抑制）。失败/超时只记日志，不回滚 pin、不触发重连。
- 顺序：重固定时旧 target 的在途 `send` 先完成，回执随后投递，恰为新窗口第一条
  物理消息；已入队未派发的 core 气泡落新窗口（target 在 `send` 同步段快照）。

## 9. 出站

```js
sock.sendMessage(jid, { text }, { messageId })
```

- `jid` = 固定窗口的入站 `remoteJid`（不自己拼 PN；LID 会话发 LID）。
- 文本上限 4000 UTF-16 code units；无损分段（不拆代理对/CRLF，尽量按换行，
  footer 尾行保护）。一条逻辑消息的分段连续发送。
- 不传 `quoted`/`edit`/媒体；不调用 `readMessages`/`sendPresenceUpdate`；
  socket 设 `markOnlineOnConnect:false`。
- 失败/超时不重试；`send` 返回 false。在途项超时视为连接损坏，关闭 socket 并
  退避重连。
- 固定回执也走 `sendText`：随机 messageId 先登记、服务器 id 后登记；它有自己的
  deadline（默认 `sendTimeoutMs`）并与 stop signal race，失败只记日志。
- 幂等/顺序：core 串行调用，generation 保护旧 dispatch；当前项在断线/stop 时
  cancel+false；`send` 与回执共用内部串行点（不建跨调用队列）。

## 10. 访问模式

- `self-only`：只 self-chat；`allowedUsers` 必须为空。
- `allowlist`：`allowedUsers` 必须非空；白名单私聊/群成员，群聊仍必须 @。
- `open`：`allowedUsers` 必须为空；全部私聊 + 群真正 @。
- `allowedUsers` 只接受字符串手机号/JID；`null`/非数组配置错误。
- `/set-window-here` 受同一访问策略约束：命令在 `allowedUsers` 之后才被截获。
- 群聊审批提示对全群可见；`open` 下任何能私聊/群 @ 的人都能驱动 agent
  （也都能用 `/set-window-here` 抢窗口）。

## 11. 已知限制

- 只收 `notify`；断线期间消息不补投。
- 无媒体/ poll/编辑/撤回/已读/typing/表情回应/Markdown/群历史/reply-to-bot/
  outbound quote。
- 群里的自己消息（fromMe）不处理。
- `@hosted`/`@hosted.lid` 不支持；LID/PN 别名缺失时匹配可能漏。
- 窗口身份用入站 `remoteJid`；LID/PN 不同地址形态按不同窗口处理（与发送目标
  一致，不做别名归并）。
- 固定回执可能因断线/重连/平台失败而丢失（只记日志，不回滚固定）；回执与 `send`
  串行，慢平台调用会让回执排队。
- 非官方客户端，账号有被限制/封禁风险；Web 版本漂移可能 405。
- 失败消息可能部分/迟到送达（UB）；重连后迟到到达不再有顺序保证。
