# WhatsApp backend 调研分析（第 1 阶段）

> 状态：调研/分析，供第 2 阶段写 `design.md` 使用；本文不定义最终实现。
>
> 范围：为 dsh-imi 新增 `whatsapp`（WhatsApp Web / Baileys）backend，首版只做**纯文本 IM 网关**。
> 参考实现：`xmanrui/dsh-im` 的 `src/channels/whatsapp/`（下称 dsh-im，只读）。
> 合同：`docs/design/backend-contract.md`；边界：`docs/design/architecture.md`。
>
> **protocolMode：`whatsapp-web-baileys`** —— Baileys 7.0.0-rc14 的 WhatsApp Web 多设备关联
> （QR 扫码登录，长连接收发），不是 Meta Cloud API webhook。

## 0. 结论摘要

| 决策 | 结论 | 依据/原因 |
|---|---|---|
| 接入模式 | Baileys + WhatsApp Web 多设备关联（QR） | 自己账号、无需公网入口、天然支持 self-chat；与 dsh-im 参考实现一致 |
| 凭据 | 无 token；auth state 目录 + 扫码 | 协议如此；dsh-im 用 `useMultiFileAuthState`，登录态即凭据 |
| 登录入口 | **独立 login 脚本打印终端二维码**（推荐），不在 `start` 里扫码 | dsh 是终端 TUI，插件向 stdout 打 QR 会破坏界面；脚本模式与 wechat 登录先例一致 |
| 默认访问策略 | `self-only`：只响应“自己给自己”（Message yourself） | 关联设备就是用户本人的 WhatsApp 账号，没有独立 bot 账号；默认最小暴露面 |
| 可选策略 | `allowlist`（私聊白名单）、`open`（全部私聊 + 群聊真正 @） | 与 dsh-im access mode 对齐，但简化 |
| 群聊触发 | 首版只看 `contextInfo.mentionedJid` 是否包含本账号 | 合同要求“平台 mention 元数据”；reply-to-bot 需要额外持久化 bot 消息 id，首版不做 |
| 引用 | `contextInfo.quotedMessage` 快照文本 → 每行 `> ` 引用块 | 合同 §4；快照自带正文，不必回查历史 |
| 出站 | `sock.sendMessage(jid, { text })`，4000 UTF-16 字符无损分段 | 参考实现 `WHATSAPP_TEXT_LIMIT = 4000`；与 telegram/wechat 分段策略一致 |
| 首版不做 | 媒体、poll、编辑/撤回、已读、typing、Markdown、reaction、离线补投 | 见 §10 |
| 依赖 | `@whiskeysockets/baileys@7.0.0-rc14`，**懒加载 + 可注入** | 当前环境无 `node_modules`；测试不得 import 平台 SDK |
| 状态落盘 | **不需要** state 文件（无游标/去重/输出点持久化） | 事件推送模型；auth 目录由 Baileys 自维护 |

一句话：这是一个“把自己的 WhatsApp 当作 IM 窗口”的 backend，默认只在自己给自己的聊天里工作，
用 Baileys 长连接替代 webhook，首版只搬文本。

## 1. 接入模式：Baileys WhatsApp Web vs Meta Cloud API

### 1.1 两种模式对照

| 维度 | Baileys（WhatsApp Web 多设备） | Meta WhatsApp Cloud API |
|---|---|---|
| 账号形态 | 用户**本人**的 WhatsApp 账号被关联成一台“设备” | 独立商业号码 + Meta Business 账号 |
| 登录 | 手机扫码（设置 → 已关联的设备），产出多设备凭据 | App/系统用户 access token；号码注册 |
| 入站 | `sock.ev` 的 `messages.upsert` 事件（长连接） | HTTPS webhook 回调（需公网可达、verify token、签名校验） |
| 出站 | `sock.sendMessage(jid, { text })` | Graph API `POST /{phone-number-id}/messages` |
| 部署前提 | 只需**出网**；本机运行，无公网入口 | 需要公网 HTTPS 回调（本机需隧道/反代），Meta 应用审核 |
| 主动会话 | 可随时给任意聊天发消息（仍受平台反滥用限制） | 24 小时客服窗口；窗口外必须模板消息、模板需审核，按会话/消息计费 |
| 语义 | 可以“自己给自己”，也可以群聊 @ | bot 是独立号码；用户私聊该号码；“自己给自己”不存在 |
| 合规/稳定 | 非官方客户端，违反 WhatsApp 使用条款，有封号风险；协议逆向，Web 版本漂移会 405 | 官方 API，版本化、稳定；有商业/审核/费用门槛 |
| 媒体/富交互 | Baileys 能做的很多（图片、文件、reaction、poll…） | 官方模板、按钮、媒体、状态回调齐全 |

### 1.2 为什么选 Baileys

1. **产品定位匹配**：dsh-imi 是“个人 IM 窗口”，不是企业客服系统；用户想在自己的
   WhatsApp 里和 agent 对话，而不是再申请一个商业号码。
2. **部署最简**：本机只出网，不需要公网 HTTPS 回调、Meta 审核、模板审核、计费。
3. **self-chat 可用**：WhatsApp 的“Message yourself”是天然的单人会话，正好等价于
   “私聊 bot”；Cloud API 没有这个语义（bot 是另一个号码）。
4. **参考实现成熟**：dsh-im 已有 production 级实现（QR 登录、access mode、引用、发送、
   真机记录），字段和坑都有现成证据，降低首版风险。
5. **首版只做文本**：Baileys 的媒体/富交互能力可以完全不碰，依赖它的收益仍然成立。

### 1.3 首版取舍

- **不实现 Cloud API**。它是另一套账号/凭据/回调/计费模型，和本地单进程窗口不匹配；
  如果未来要做，应作为独立 backend（如 `whatsapp-cloud`），不与本 backend 混用。
- 接受“非官方 + 协议可能变”的代价：用**固定版本**（锁死 rc14）、懒加载、失败时给出
  明确日志（升级/换版本/重新扫码），不做自动协议兼容。
- 接受“关联设备需要手机端配合”：长期不打开手机端可能被 WhatsApp 登出（官方对关联设备
  有约 14 天不活跃限制的说法，需真机确认），这属于平台限制，写进 README。

### 1.4 与参考实现的模式差异

dsh-im 是 GUI 客户端：QR 在设置页展示、多 bot、会话/工作区/权限都在 UI 上管理，连接断开
后由用户点“重连”。dsh-imi 是单窗口、单账号、无 UI 的终端进程，因此本 backend 必须自己
决定“登录脚本 + 懒加载 + 最小重连”，不能照搬 controller/RPC/多账号结构。

## 2. 依赖、体积与安装风险

### 2.1 版本与依赖事实

- 参考仓库把 Baileys 固定在 **`7.0.0-rc14`**，放在 `package.json` 的 `devDependencies`
  （dsh-im `package.json:130`；该仓库用 esbuild 构建，运行时分发方式不在本文范围）。
  **dsh-imi 没有打包步骤，必须作为运行时依赖**（`dependencies` 或 `optionalDependencies`），
  由 lead 在根 `package.json` 添加。
- 参考 lockfile 中该版本：
  - 直接依赖含 `libsignal@6.0.0`（**GPL-3.0**）、`whatsapp-rust-bridge@0.5.4`、
    `protobufjs`、`pino`、`ws`、`music-metadata`、`p-queue`、`lru-cache` 等
    （dsh-im `package-lock.json:1477-1515`）。
  - lockfile 标记 Baileys `hasInstallScript: true`（同文件 `:1482`），安装期会执行脚本/
    处理原生产物，因此**需要网络且允许 install scripts**。
  - required peer `sharp`（native libvips，未标 optional，lockfile `:1500-1515`、`:3122-3130`）。
    在参考仓库它因 Baileys 是 devDependency 而显示 `devOptional`；dsh-imi 作为常规依赖安装时，
    npm 7+ 会尝试自动安装该 peer，**安装体积和原生二进制风险要实测**。
  - 从 Baileys 递归数传递包约 **62 个**（按 dsh-im lockfile 静态遍历；实际安装以 npm 解析为准）。
- `libsignal` 是 GPL-3.0，dsh-imi 是 MIT：这是**许可合规风险**，不是代码问题。参考项目已经
  接受该依赖；lead 需要确认发布/分发是否接受，或改用其他方案（不在本 backend 首版处理）。

### 2.2 对本仓库的硬约束

当前环境**没有 `node_modules`**，且任务禁止安装依赖。因此：

1. `src/index.mjs`、`src/runtime.mjs`、`src/inbound.mjs` 等**不得顶层静态 import Baileys**。
2. `src/session.mjs` 顶层只 import Node 内置模块；Baileys 在默认工厂里
   `await import('@whiskeysockets/baileys')`，并接受注入的 `makeSocket`/`loadAuthState`/
   `Browsers` 等，测试用 fake。
3. `login/login.mjs` 同理：**不要在模块顶层 import `qrcode-terminal` 或 Baileys**。
   现有 wechat 登录脚本是反例：`backends/wechat/login/login.mjs:10` 顶层
   `import qrcodeTerminal from 'qrcode-terminal'`，本机跑
   `node --test backends/wechat/tests/*.test.mjs` 会直接 `ERR_MODULE_NOT_FOUND`
   （实测失败项：`backends/wechat/tests/login.test.mjs`）。WhatsApp 登录脚本要避免重蹈覆辙：
   默认渲染器内部 `await import('qrcode-terminal')`，测试注入 `renderQr`。
4. 依赖缺失时错误信息要可行动：`missing @whiskeysockets/baileys; run npm install`，
   不打印任何凭据/QR。

### 2.3 建议的 lead 集成项

| 文件 | 改动 |
|---|---|
| `package.json` | 增加 `"@whiskeysockets/baileys": "7.0.0-rc14"`（精确版本；`dependencies` 或 `optionalDependencies` 由 lead 定） |
| `src/backends.mjs` | `BACKENDS` 表加 `whatsapp: new URL('../backends/whatsapp/src/index.mjs', import.meta.url)`（`src/backends.mjs:7-12` 是当前表） |
| 根 `README.md` / `docs/README.md` / `docs/requirements/commands-and-config.md` | 内置 backend 列表补 `whatsapp`（lead 集成，不由实现子 agent 改） |
| 安装验证 | 在允许安装的环境执行 `npm install`，确认 Baileys/peer/native 能装上；本机无 node_modules，无法替 lead 验证 |

## 3. 登录与凭据

### 3.1 QR 登录流程（推荐的独立脚本模式）

新增 `backends/whatsapp/login/login.mjs`（与 `backends/wechat/login/login.mjs` 同定位）：

1. 解析参数：`--auth-dir`（默认 `~/.dsh-imi/whatsapp-auth`）、`--timeout`（默认 120s/300s）、
   `--help`；可选的 `--reset` 在重新配对时显式清空 auth 目录。
2. 确保 auth 目录存在且 `0700`；动态 import Baileys。
3. `useMultiFileAuthState(authDir)` → `makeWASocket({ auth, logger: silent, ... })`。
4. 监听 `connection.update`：`qr` → `qrcode-terminal` 打印到 stdout（`small: true`），并提示
   “手机 WhatsApp → 设置 → 已关联的设备（Linked devices）→ 关联设备”；`open` → 打印脱敏账号并退出 0。
5. 监听 `creds.update` → `saveCreds()`，保存后把目录/文件权限收紧。
6. `close`：`loggedOut` → 提示“关联设备已被移除，删除 auth 目录后重试”；`restartRequired(515)`
   → 用同一 auth state 重建 socket（参考实现 `whatsapp-web-session.mjs:184-200` 就是这么做的）；
   `405` → 提示 Web 版本被拒、升级 Baileys；其它 → 打印错误退出 1。
7. 成功后 `sock.end(undefined)`（**不要 `logout`**，logout 会把关联设备从手机端移除），
   保证 `creds.json` 已落盘再退出。
8. 全程不打印 QR 原始字符串、不打印 `creds.json` 内容；账号只打印脱敏 JID。

**为什么用独立脚本**：

- dsh 是终端窗口应用，插件在 `start` 里向 stdout 打 QR 会和 TUI 抢终端，输出错乱；
  `context.logger` 也不适合承载二维码（可能进日志文件、被采集）。
- `start` 语义更简单：不需要等待扫码；没有 auth 目录就直接失败并提示先登录，
  与 wechat 的 `TOKEN_MISSING` 先例一致（`wechat/src/state.mjs:55-64`、README:55-74）。
- 登录脚本是唯一需要“人机交互 + 长等待”的地方，和 dsh 进程解耦，失败/重试都更干净。

如果 lead 坚持在进程内扫码（不推荐）：`start` 也不能等待扫码完成，且 QR 只能写到
`process.stdout`（不能进 logger），还要处理 TUI 覆盖；这会把复杂度塞回 runtime，不划算。

### 3.2 auth 目录默认路径与权限

- 默认路径：`~/.dsh-imi/whatsapp-auth`；配置键 `authDir`，支持 `~` 展开、相对路径按
  `process.cwd()` 解析（复用 wechat `src/config.mjs:22-33` 的 `expandPath` 约定）。
- 目录权限 `0700`，目录内文件（尤其 `creds.json`、`session-*.json`、`pre-key-*.json`）
  权限 `0600`。Baileys 自己写文件，umask 不可控，所以在以下时机主动 `chmod`：
  - 会话启动、`saveCreds()` 之后、`state.keys.set()` 之后（参考实现
    `whatsapp-web-session.mjs:46-52` 的 `hardenAuthDirectory`，`:84-88` 包装 `keys.set`，
    `:162-169` 保存后再收紧）。
  - 测试断言目录 `0700`：参考实现 `whatsapp.test.mjs:251` 的
    `assertRestrictiveMode(root, 0o700)`。
- 该目录是**凭据材料**，不是普通状态：不复制、不打包、不打印、不提交；一份 auth 目录
  同时只允许一个进程使用（见 §3.4）。
- 这是对共同说明“凭据不写磁盘”的**已知例外**：WhatsApp 多设备协议要求客户端持久化
  噪声密钥/会话密钥（Baileys 在 `creds.update`/`keys.set` 时写），backend 无法只读不写。
  边界是：只允许 Baileys 在 `authDir` 内写；backend 自己不导出、不复制、不打印凭据；
  目录/文件权限按 §3.2 收紧。设计/评审文档要明确记录这个例外。
- README 要写清楚：换账号/被登出时删除或清空该目录再重新扫码。

### 3.3 二维码输出方式

- 用仓库已有依赖 `qrcode-terminal`（`package.json:59`，wechat 登录已在用），
  `generate(content, { small: true }, cb)` 写 stdout（参考 wechat `login.mjs:90-101`）。
- QR 字符串本身视为敏感信息：参考实现明确不打印、只交给宿主 UI
  （`whatsapp.test.mjs:220-254` 标题 “reports QR and linked identity without printing either”；
  host RPC 的 `FORBIDDEN_PUBLIC_KEYS` 也包含 `qrValue`，`plugin-src/host/channels/whatsapp/rpc.mjs:36`）。
  我们只在登录终端里用 ASCII QR 展示，不落日志。
- QR 会过期并由 Baileys 重新发出新的 `qr` 事件；脚本应重新渲染并提示“二维码已更新”，
  设置总超时，避免无限等待。

### 3.4 并发与重新配对

- **同一 auth 目录不能同时被 dsh 进程和 login 脚本使用**：两个 socket 会互相顶掉、
  互相写 key，最终关联失效。README 要写“先停 dsh 再登录；登录完再启动 dsh”。
- 手机端移除关联设备后，本地 `creds.json` 仍可能存在；下次连接会收到 `loggedOut(401)`
  或 `qr`。此时不要自动删目录（可能是误判/临时故障），记录明确日志让用户重新登录。
- 重新配对需要清空旧 auth 目录（Baileys 已注册状态下不会再出 QR）。`--reset` 要显式，
  删除前确认路径就是 `authDir`，不要做“猜测路径删除”。

### 3.5 `start` 时的凭据校验

`imi_backend_start` 的建议顺序（合同 §1、§10）：

1. 校验 `context?.logger`，缺失抛 `Error('imi_backend_start: missing context.logger')`。
2. 解析/校验配置（纯函数，无 IO）。
3. 检查 `authDir` 存在且含 `creds.json`；缺失/不可读 → 抛
   `whatsapp: not linked: run node backends/whatsapp/login/login.mjs --auth-dir <path>`。
   这样与 wechat “缺 token 文件直接失败并提示登录”一致，且**失败发生在 import Baileys 之前**，
   index 测试不需要 SDK 即可覆盖。
4. 动态 import Baileys、创建 session、挂监听、返回；**不等待 `open`**。
5. 连接结果通过事件回调更新状态；QR 事件在该模式下意味着“未登录/失效”，记录一次 error
   并关闭 session（不要打印 QR），让用户去跑登录脚本。

## 4. 入站消息结构

### 4.1 事件源

```js
sock.ev.on('messages.upsert', ({ messages, type }) => { /* type: 'notify' | 'append' */ })
```

- `notify`：新消息；首版只处理这个。
- `append`：历史/离线同步（参考实现接受“最近 60s 的 append”，过滤更早历史：
  `whatsapp-web-session.mjs:23` 的 `APPEND_RECENT_GRACE_MS` 与 `:217-228`）。
  dsh-imi 首版建议**只收 notify**：避免把历史消息当新输入，尤其是 self-chat 里重启后
  重放旧消息；代价是弱网/离线期间收到的消息会丢，写进限制。
- `messages.update`：编辑、回执等；参考实现**没有订阅**（`whatsapp-web-session.mjs` 只有
  `creds.update`/`connection.update`/`messages.upsert` 三类监听）。首版不订阅。
- 不处理 `messages.upsert` 之外的 `call`、`presence.update`、`message-receipt.update` 等。

### 4.2 关键字段

| 概念 | 字段 | 说明 |
|---|---|---|
| 会话 JID | `key.remoteJid` | 私聊 `...@s.whatsapp.net` / `...@lid`；群 `...@g.us` |
| 备用会话 JID | `key.remoteJidAlt` | LID 寻址时的 PN 备用地址（参考实现用于白名单匹配） |
| 消息 id | `key.id` | 字符串；回声抑制/去重用 |
| 自己发的 | `key.fromMe` | true 表示关联账号发出（含手机端、bot 自己） |
| 群发送者 | `key.participant` | 群聊时是成员 JID；私聊无 |
| 群发送者备用 | `key.participantAlt` | LID/PN 备用地址 |
| 推送名 | `message.pushName` | 仅展示/日志辅助，不能当身份 |
| 文本 | `message.message.conversation` | 纯文本 |
| 富文本 | `message.message.extendedTextMessage.text` | 带 mention/引用的文本走这里 |
| mention 列表 | `extendedTextMessage.contextInfo.mentionedJid[]` | “真正 @”的唯一依据 |
| 引用快照 | `contextInfo.quotedMessage` / `contextInfo.stanzaId` / `contextInfo.participant` | 见 §5 |
| 事件时间 | `message.messageTimestamp` | 秒；首版只用于日志/append 过滤（如需要） |

> 参考实现读取同一组字段：`normalizeWhatsappMessage`（`whatsapp-runtime.mjs:313-369`）；
> 群 @ 判定 `:339-345`；self-chat 判定 `:327-335`；引用映射 `:147-160`；文本提取 `:99-106`。

### 4.3 过滤顺序（建议）

```text
messages.upsert(type=notify)
  → 顶层必须是对象、key/message 存在
  → 过滤 remoteJid：status@broadcast / @newsletter / @broadcast / 非法 JID
  → 过滤系统事件：messageStubType、protocolMessage、reactionMessage、pollUpdateMessage、
    senderKeyDistributionMessage、空 message、只有 messageContextInfo
  → unwrap 包装：ephemeralMessage / viewOnce* / documentWithCaptionMessage（只取文本）
  → 过滤 fromMe：非 self-chat 一律忽略（群/他人私聊里的自己消息）
  → self-chat 判定：fromMe && 私聊 && remoteJid/remoteJidAlt ∈ 本账号 JID 集合
      → 是：若 key.id ∈ 最近出站 id 集合（回声）→ 忽略；否则是用户输入
  → 群聊：要求 mentionedJid 命中本账号（PN/LID/别名）；否则忽略
  → 提文本（conversation / extendedTextMessage.text；可选 caption）
  → 剔除正文里的本账号 mention（群聊），trim 后为空 → 忽略
  → allowedUsers / accessMode 过滤（按 group 成员 JID）
  → 拼引用块 → 更新输出点 → 调用 imi_core_input（每条气泡一次）
```

要点：**先过滤、后更新输出点、最后进 core**；输出点必须在调用 core 之前可见
（合同 §5；wechat 先例 `runtime.mjs:217-221`）。

### 4.4 self-chat 判定（本 backend 的核心）

WhatsApp 关联设备没有独立 bot 身份，所以“私聊 bot”= 用户自己给自己发消息：

- 条件：`key.fromMe === true` 且 `remoteJid`（或 `remoteJidAlt`）等于本账号 JID/LID，
  且不是群。参考实现 `whatsapp-runtime.mjs:327-335`。
- 本账号 JID 来源：`sock.user.id`（可能带 `:device` 后缀）、`sock.user.lid`、
  以及 `sock.user.phoneNumber`（参考实现作为别名传入 `:817-825`）；
  用纯函数归一成 `user@s.whatsapp.net` / `user@lid` 集合。
- 必须区分“用户从手机端发到 self-chat 的输入”和“bot 自己发出去的回声”：
  两者都是 `fromMe=true`、同一个 JID。用**最近出站消息 id 集合**抑制回声（见 §7.4）。
- 不能简单“忽略所有 fromMe”：否则 self-chat 模式下永远收不到用户输入。
- 参考实现支持 LID self-chat（测试 `whatsapp.test.mjs:493-504`），并明确“普通出站私聊
  不计入输入”（`:434-437`）。

### 4.5 群聊 `@` 判定

- 合同 §3 要求“平台 mention 元数据里确实包含 bot”。WhatsApp 的等价物是
  `contextInfo.mentionedJid`；大小写/设备后缀/LID 都要归一后比较。
- 参考实现：`mentioned = mentionedJid.some(matchesAccount)`（`whatsapp-runtime.mjs:339-341`），
  群地址判定 `addressed = !group || mentioned || replyToBot`（`:364`）。
- **首版建议只做 mentionedJid**，不做 `replyToBot`：
  - reply-to-bot 需要持久化“bot 在哪个群发过哪些 message id”（参考实现
    `state-store.mjs:13-55` 维护 2000 条），dsh-imi 合同只要求真正 @，首版不做更简单；
  - 引用消息仍会按 §5 拼进正文，模型能看到“在回复哪条”，只是不因此触发。
- 群聊发送者取 `key.participant`；`allowedUsers` 按成员 JID 过滤（不是群 JID）。
- 群里的自己消息（`fromMe`）首版直接忽略（简化回声/权限），如果将来要支持
  “owner-only 群当 bot 会话”，再作为独立能力设计。

### 4.6 自己消息/回声/系统/状态/广播

- **自己消息**：非 self-chat 的 `fromMe=true` 一律丢弃（含 bot 出站回显、手机端在别处的
  发言）。self-chat 内靠出站 id 集合区分回声与用户输入。
- **系统/控制事件**：`messageStubType`（入群、改群名等）、`protocolMessage`（撤回/编辑/
  历史同步/密钥分发）、`reactionMessage`、`pollUpdateMessage`、空 `message`、
  只有 `messageContextInfo` 的包，全部忽略。参考实现测试
  `whatsapp.test.mjs:1598-1627` 覆盖了这一组。
- **状态/广播**：`remoteJid === 'status@broadcast'`、`@newsletter`、`@broadcast` 忽略
  （参考实现 `whatsapp-runtime.mjs:322-323`）。
- **群同步风暴**：Baileys 首次连接可能推送大量历史/控制事件；参考实现用
  `isRealMessage` + 过滤（`whatsapp-runtime.mjs:326`）和 append 时间窗
  （`whatsapp-web-session.mjs:217-228`）避免误触发；测试见 `whatsapp.test.mjs:1629-1682`
  （控制事件不得触发回复）。dsh-imi 用本地纯函数实现同样的“非真实用户消息”过滤，
  不引入 Baileys helper，保证无 SDK 可测。

### 4.7 正文提取范围

- 必收：`conversation`、`extendedTextMessage.text`。
- 建议收：媒体 caption（`imageMessage.caption` / `videoMessage.caption` /
  `documentMessage.caption`），因为合同要求“文字 + 附件只送文字”；只取 caption，不下载媒体，
  纯附件（无 caption）仍忽略。
- 语音：Baileys 不提供转写，首版忽略 `audioMessage`。
- `conversation` 消息通常没有 `contextInfo`；mention/引用主要出现在 `extendedTextMessage`。
- `documentWithCaptionMessage`、`ephemeralMessage`、`viewOnceMessage*` 需要先 unwrap
  （参考实现 `MESSAGE_WRAPPER_KEYS`，`whatsapp-runtime.mjs:33-43`；dsh-imi 自己实现
  一份 5 行左右的白名单，避免依赖 Baileys）。

### 4.8 剔除 `@bot`

- WhatsApp 的 mention 在正文里表现为 `@<数字>`（PN 或 LID 的 user part）。合同要求
  “在群里剔除 bot 的 mention（所有出现）”。
- 做法：从本账号 JID 集合取 user part（数字），对正文中 `@<数字>` 做全词边界替换
  （前后不能紧邻数字），再 `trim()`；只处理群聊，DM 不按 mention 处理。
- 限制：如果 WhatsApp 客户端把 mention 渲染成显示名或 `@<lid>` 而文本里不是数字形式，
  可能漏剥；需要真机确认 PN/LID 两种寻址下的实际文本。参考实现根本没有剥 mention
  （`normalizeWhatsappMessage` 只标记 `addressed`，`whatsapp-runtime.mjs:313-369`），
  所以这部分是 dsh-imi 相对参考实现的**新增行为**，必须写测试并在真机验证。
- 正文剥完为空（只 @bot / 只有空白）→ 不调用 core（合同 §3）。
- 引用内容里的 `@bot` 不剥（合同 §4）。

## 5. 引用

### 5.1 可用字段

`contextInfo` 的位置随消息类型不同：`extendedTextMessage.contextInfo`、
`imageMessage.contextInfo`、`videoMessage.contextInfo`、`documentMessage.contextInfo`
（参考实现 `whatsapp-runtime.mjs:91-97`）。字段：

| 字段 | 含义 | 可用性 |
|---|---|---|
| `quotedMessage` | 被引用消息的**内容快照**（不是完整 envelope） | 通常有；可能被 `ephemeral/viewOnce` 包装 |
| `stanzaId` | 被引用消息 id | 可能缺失 |
| `participant` | 被引用消息作者 JID | 可能缺失；群聊里是成员 |

参考实现的映射：`whatsappReplyReference`（`whatsapp-runtime.mjs:147-160`）把快照归一成
`{ messageId, authorId, content, attachments }`，其中 `content` 来自
`messageText(normalizeMessageContent(quotedMessage))`；**不会递归进入 quoted 的 quoted**，
也不会下载引用里的媒体（测试 `whatsapp.test.mjs:506-563`）。

### 5.2 最小拼装（dsh-imi）

```text
> 引用行 1
> 引用行 2
正文
```

规则（合同 §4，wechat `src/quote.mjs:58-70` 是现成模板）：

- 取 `quotedMessage`，先 unwrap `ephemeralMessage` / `viewOnce*` / `documentWithCaptionMessage`；
- 文本依次取 `conversation`、`extendedTextMessage.text`、媒体 `caption`；
- 没有可用文本（纯图片/文件/语音引用）→ **省略引用块**，只送正文；
- 按 `\r\n?` → `\n` 归一，去掉尾部空行，每行前缀 `> `，块内空行也输出 `> `；
- 引用块结束后直接接正文（中间不额外空行）；
- 建议截断（如 500 字符，参考 wechat `DEFAULT_MAX_QUOTE_CHARS = 500`），避免引用长文
  把正文顶没；截断时不切断代理对；
- `stanzaId`/`participant` 首版只用于日志或将来出站引用，不必进入文本；
- 先剥正文 `@bot`，再拼引用；引用内容不剥 mention（合同 §4）。

### 5.3 与参考实现的差异

参考实现把 `replyTo` 作为结构化上下文交给桥接层（`whatsapp-runtime.mjs:349-368`），
由共享 bridge 决定如何进入 prompt；dsh-imi 合同只接受**纯文本**，所以必须自己拼成
`> ` 引用块。这不是“参考实现行为”的直接移植，而是 dsh-imi 合同的明确要求。

## 6. 出站

### 6.1 API

```js
const result = await sock.sendMessage(jid, { text: chunk })
// result.key.id 可用于记录/回声抑制
```

- `jid` 用入站时的 `remoteJid`（群 JID / 对方 JID / self-chat 的自己的 JID），
  不要自己拼 PN；LID 会话就发 LID。
- 不需要 `quoted`（首版 `outboundQuote: none`）；将来做 `last-input` 时，
  需要保留最后一条入站原始 message，并在**第一段**传 `{ quoted: rawMessage }`
  （参考实现 `whatsapp-runtime.mjs:498-506`、`:527-550`，第一段 quote，其余不 quote）。
- 不要用 `sendPresenceUpdate`/`readMessages`（见 §6.3）。
- 返回值按“promise resolve = 已提交给服务器”处理；不额外查询送达回执。

### 6.2 文本上限与分段

- 参考实现 `WHATSAPP_TEXT_LIMIT = 4_000`（`whatsapp-runtime.mjs:32`），按 UTF-16 切；
  dsh-imi 沿用 4000，复用 telegram/wechat 的 `segmentText`（`telegram/src/segment.mjs:9-53`）：
  - `join('') === 原文`，不丢字符、不 trim；
  - 尽量按换行切，单行超长硬切；
  - 不拆代理对、不拆 CRLF；
  - 最后一行（footer 所在）放得下时整体保留。
- 4000 是产品保守值（参考实现的选择），不是协议硬上限；不要为了“更大”引入字节计数，
  保持三段式实现一致。
- 一条逻辑消息的多个分段必须在同一个队列项里连续发送，不能被其它 `send` 插队。

### 6.3 已读 / typing 首版不做

参考实现会：

- DM 有引用时 `readMessages([quoted.key])`（`whatsapp-runtime.mjs:683-685`）；
- 发送前 `sendPresenceUpdate('composing', jid)`，每 20s 续一次，发送前 `paused`
  （`:683-696`、`:705-710`）；self-chat 明确不发已读（测试 `:1684-1748` 中
  `readMessages` 直接抛错，证明 self-chat 不调用）。

首版不做的理由：typing 需要定时器 + 停止时清理，已读会改变对方 UI 且对 self-chat 无意义；
dsh-imi 的输出是“结果气泡”，不需要“正在输入”提示。少这两个 API 也少一类断线竞态。

### 6.4 失败与断线

- `sendMessage` reject（连接关闭/超时/服务端拒绝）→ 记录日志（只记 code/status，
  不记正文/凭据），`send` 返回 `false`；**不自动重试**，避免重复消息。
- 连接未 open / 已 close / 已 stop / 无输出点 → `send` 立即 `false`。
- 每条逻辑消息带 `sendTimeoutMs`（建议默认 30000）deadline；到点 abort 等待、返回 false。
- 断线时未完成的发送：随 session close 或 deadline 以 false 结束；无需跨重连补发
  （合同明确核心不重放，backend 也不补发）。
- 失败可能是“不确定送达”（服务器已收但 ack 丢失）：合同允许 false 但部分已发出，
  README 要说明可能出现“用户已收到但 core 认为失败”的边界。

### 6.5 发送队列

与 telegram/wechat 同构：

- `send(text)`：未启动/停止/无输出点/空文本 → false；否则入队并返回 Promise。
- 单消费者 pump：取队首 → 分段 → 逐段 `await sendMessage` → 全部成功 resolve(true)，
  任一段失败/超时/stop resolve(false)。
- 并发 `send` 的调用顺序就是入队顺序；同一逻辑消息的分段在同一个循环里，天然连续。
- `stop` 时队列中未开始/进行中的项全部 settle(false)，不再发送。
- 不需要限流器（首版），但要认识到 WhatsApp 对高频群发敏感，dsh 一轮多气泡可能触发风控；
  真机观察后再决定是否加间隔。

## 7. 生命周期

### 7.1 `connection.update`

参考实现（`whatsapp-web-session.mjs:171-216`）处理的事件：

| 事件 | 含义 | 建议动作 |
|---|---|---|
| `qr` | 尚未关联/需要重新扫码 | 登录脚本：渲染 QR；运行时：说明未登录，关闭 session，提示跑登录脚本 |
| `connection: 'connecting'` | 连接中 | 记录日志；send 仍 false |
| `connection: 'open'` | 已连接 | 标记 ready，重置重连退避；记录脱敏账号 |
| `connection: 'close'` + `lastDisconnect.error` | 断开 | 标记 unready，失败队列；按状态码决定是否重建 socket |
| `creds.update` | 凭据/密钥更新 | `saveCreds()` + 收紧权限（session 内） |

常见断开状态码（以 Baileys `DisconnectReason` 枚举为准）：`401 loggedOut`（手机移除设备，
必须重新扫码）、`405`（Web 版本被拒，参考实现单独处理并刷新一次版本）、
`515 restartRequired`（配对后常见，重建 socket 即可）、`440 connectionReplaced`
（被另一个会话顶掉）、`408/428`（网络断开/关闭，可重连）、`500/503`（会话/服务异常，重连）。

### 7.2 重连由谁负责

- **Baileys 不自动重连**：`makeWASocket` 断开后需要调用方自己重建；参考实现在
  “ready 之后”只回报错误、不自动重建（`whatsapp-web-session.mjs:180-215`），由 GUI 的
  `reconnectBot` 触发（`whatsapp-controller.mjs:196-210`）。这在 dsh-imi 不可用（无 UI）。
- **首版由 runtime 做最小重连**：`onClose` → 标记 unready、失败队列 → 若未 stop 且
  不是 `loggedOut`/`405`/`440`，延迟 `min(30s, 1s * 2^n)` 后重建 session；
  `open` 时 `n=0`。不重放、不补发、不重建队列。
- 终止类错误不重连：
  - `401 loggedOut`：关联设备被移除，必须重新扫码；
  - `405`：Web 版本被拒，重试无意义，提示升级/换版本；
  - `440`：另一个会话顶掉，继续重连只会互相踢；
  - `qr`：未登录/需重新配对，提示跑登录脚本。
- 重建前必须确保旧 socket 已 `end`，且同一时刻只有一个 session 使用 auth 目录。
- 这是“最小可运行”的重连（合同 §2 要求 backend 负责断线重连），不是可靠性子系统：
  没有消息重放、没有发送重试、没有多连接池。

### 7.3 `stop`

- 幂等：重复调用直接返回。
- 置 stopped → 清重连 timer → 失败队列/当前项（false）→ 关闭 session
  （移除监听、`sock.end(undefined)`，带 1-2s 超时；**不 logout**）→ 不再调用 core。
- 返回后迟到的事件一律由 `stopped` guard 丢弃；未完成 send 已 settle false。
- stop 不删除 auth 目录、不碰 DSH 会话/窗口。

### 7.4 回声抑制（self-chat 必需）

- 每次出站前生成 `messageId`（参考实现用 10 字节随机 hex 大写，
  `whatsapp-runtime.mjs:529`），先放入“最近出站 id”集合，再 `sendMessage(..., { messageId })`。
- 入站 self-chat 消息若 `key.id` 命中集合 → 视为 bot 回声，丢弃；否则视为用户输入。
- 集合要有上限/TTL（参考实现 5 分钟、256 条，`whatsapp-runtime.mjs:387-417`），
  避免无限增长。
- 参考实现强调“回声可能早于 sendMessage 的 ACK 到达”（`:527-536`），所以必须**先登记再发送**；
  只有发送成功后才登记会漏掉最早的回声，导致自问自答循环。
- 真机必须验证：服务器是否原样回显我们设置的 `messageId`。若回显 id 不同，需要重新设计
  （例如记录“发送中的文本+时间窗”），这是首版最大的行为风险之一。

### 7.5 `start` 语义

- 校验 logger → 配置 → auth 目录/凭据 → 懒加载 → 建 session → 挂监听 → 返回。
- **不等待 `open`、不等待扫码、不 fetch Web 版本**；连接过程放后台。
- 返回时只保证“已开始连接”；`send` 在 ready 前返回 false，入站在 ready 前不会发生。
- 参考实现 `WhatsappRuntime.start` 会 `await session.ready` 并带 30s 超时
  （`whatsapp-runtime.mjs:861-870`，`connectTimeoutMs = 30_000`），这是 GUI 场景；dsh-imi 不能照搬。
- 配置错误（非法 authDir/accessMode/allowedUsers）直接抛，让插件加载失败；网络错误不抛。

## 8. 访问策略

### 8.1 三种模式

| `accessMode` | self-chat | 他人私聊 | 群聊 | 说明 |
|---|---|---|---|---|
| `self-only`（默认） | ✅ | ❌ | ❌ | 只接受“自己给自己”；最小暴露面 |
| `allowlist` | ✅ | 仅 `allowedUsers` | ❌ | 白名单私聊；群聊不响应 |
| `open` | ✅ | ✅ | 仅 `mentionedJid` 命中 | 风险最高；群聊只响应真正 @ |

- 参考实现的模式名是 `self-only` / `private-allowlist` / `open`
  （`config-store.mjs:12-16`），语义基本一致；dsh-imi 用 `allowlist` 更短。
- “空 `allowedUsers`”在 `allowlist` 模式应表示**拒绝所有非 self-chat**，而不是“不限制”
  ——这点与通用合同“空 = 不限制”不同，必须在 README 写明（参考实现也是空白名单=只允许自聊，
  `whatsapp.test.mjs:597-615`）。
- self-chat 始终放行，不受 `allowedUsers` 限制（owner 自己）；参考实现测试
  `whatsapp.test.mjs:781-846` 明确 owner bypass。
- 这样 `allowlist` **不覆盖群聊**，合同 §3 的“群真正 @”只在 `open` 下生效；这是合同允许的
  backend 自定义 @ 判定。如果第 2 阶段希望“白名单群成员也可用”，会扩大 `allowedUsers`
  语义（同时按成员过滤群），需要单独决策。

### 8.2 `allowedUsers` 格式

- 接受两种写法：
  - 手机号：`8613800138000` / `+8613800138000`（归一成 `<digits>@s.whatsapp.net`）；
  - 完整 JID：`<digits>@s.whatsapp.net` 或 `<digits>@lid`。
- 比较时同时看 `senderId` 与 `senderAlternateId`（参考实现
  `whatsapp-runtime.mjs:380-384`），因为 LID 会话里 `remoteJid` 可能是 `@lid`，
  手机号在 `remoteJidAlt`/`participantAlt`。
- 手机号会回收、LID 与 PN 可能不一致；白名单是“尽力匹配”，不是强身份认证。
  群聊白名单按 `key.participant` 过滤，不按群 JID。

### 8.3 安全风险

- `open` 模式下，**任何能给这个 WhatsApp 账号发消息的人**都能驱动 agent；审批提示也发到
  同一个聊天，对方可以自己回复“批准”，等于把 agent 的执行能力开放给陌生人。
  只能在完全可信的环境使用；README 必须醒目警告，建议默认 `self-only`。
- `allowlist` 模式下，白名单联系人同样能驱动 agent 并自行批准审批；只是范围小。
- `self-only` 也不是绝对安全：能解锁手机/WhatsApp 的人就能控制 agent。
- 结论：不做“静默开放”；`open` 必须显式配置，日志启动时打印当前 accessMode。

## 9. 与 dsh-imi backend 合同逐项映射

| 合同要求 | 本 backend 方案 | 证据/先例 |
|---|---|---|
| 只导出三个函数 | `index.mjs` 只导出 `imi_backend_start/stop/send` | `telegram/src/index.mjs:1-52`、`wechat/src/index.mjs:1-48` |
| `start` 先校验 `context.logger` | 第一行检查，缺失抛固定错误 | 合同 §1；`wechat/src/index.mjs:15-16` |
| 配置错误直接抛、不阻塞 | 纯函数校验 + auth 目录检查；不等待网络/扫码 | 合同 §1；wechat README:43-53 |
| 凭据只读、不写日志 | 无 token；auth 目录由登录脚本/Baileys 维护，路径可配，内容不打印 | 合同 §10；wechat `state.mjs:82-102` |
| `stop` 幂等、停连接/队列 | stopped guard + 清 timer + 队列 false + `sock.end` | 合同 §1；wechat `runtime.mjs:397-436` |
| `send` 返回 boolean、并发安全、FIFO、有限时间 | 单消费者队列 + 每逻辑消息 deadline | 合同 §6；wechat `runtime.mjs:438-461`、`:316-362` |
| 物理气泡顺序 = 调用顺序、分段连续 | 入队顺序 + 同项内连续发 | 合同 §6；telegram/wechat 同构 |
| 平台限长分段 | 4000 UTF-16，无损 | `whatsapp-runtime.mjs:32`；`telegram/src/segment.mjs:9-53` |
| 无输出点/未启动/已 stop → false | runtime 状态位 + output JID | 合同 §1/§5；wechat `runtime.mjs:438-440` |
| 一次用户气泡 = 一次 `imi_core_input` | `normalizeInbound` 返回单条文本 | 合同 §3；`telegram/src/inbound.mjs:175-214` |
| 私聊 / 群真正 @ | self-chat、DM、群 `mentionedJid` | 合同 §3；dsh-im `whatsapp-runtime.mjs:339-345` |
| `allowedUsers` 过滤 | JID/手机号白名单，群按成员 | 合同 §3；dsh-im `:371-385` |
| 剔除 `@bot` | 群聊按本账号 user part 剥 `@数字` | 合同 §3；参考实现未做，需新增测试 |
| 引用拼成 `> ` 块 | quotedMessage 快照 → 每行 `> ` | 合同 §4；`wechat/src/quote.mjs:58-70` |
| 自己/系统/空正文过滤 | fromMe/回声/stub/protocol/reaction/poll/status/newsletter | 合同 §3；dsh-im 测试 `whatsapp.test.mjs:1598-1627` |
| 先更新输出点再调 core | `accept()` 内先设 output，再 `callCore` | 合同 §5；wechat `runtime.mjs:217-221` |
| 失败不抛、记日志、false | catch → log code → settle false | 合同 §1；wechat `runtime.mjs:350-356` |
| 使用 `context.logger`、带前缀 | `[dsh-imi:backend:whatsapp]` | 合同 §10；telegram/wechat 先例 |
| 零 DSH import | 只 import `../../../src/port.mjs` | 合同硬约束；`wechat/src/index.mjs:6` |
| SDK 懒加载 + 可注入 | `session.mjs` 动态 import；runtime 注入 session 工厂 | 本环境无 node_modules |
| 不持久化输出点 | 只存内存；重启等第一条输入 | 合同 §5/§8 |
| 出站引用 `outboundQuote` | 首版只支持 `none` | 合同 §6；wechat `config.mjs:74-77` |

## 10. 首版明确不做

| 不做 | 原因 |
|---|---|
| 图片/文件/语音/视频/贴纸入站与下载 | 只做文本网关；纯附件无正文忽略，caption 只取文字 |
| 媒体出站、按钮、列表、模板、poll | 富交互不属于 IM 网关首版 |
| 编辑消息、撤回、reaction、已读回执、typing | 需要额外事件/定时器，收益低，见 §6.3 |
| Markdown → WhatsApp 方言转换 | 首版纯文本；参考实现的 `whatsapp-markdown.mjs` 不移植 |
| 引用回复 bot 触发（reply-to-bot） | 需要持久化 bot 消息 id；首版只认 `mentionedJid` |
| 群历史/群记录/上下文增强 | dsh-im 的 group-history 是独立能力，dsh-imi 无此需求 |
| 离线消息补投/历史回填 | 只处理 `notify`；`append` 不接收（见 §4.1） |
| 多账号/多实例 | 合同：一个进程一个 backend 一个账号 |
| 自动删除 auth 目录/自动重新配对 | 破坏性操作必须显式；只提示用户跑登录脚本 |
| Web 版本自动刷新 | 首版用 Baileys 内置版本；405 时提示升级（可选增强见 §12） |

## 11. 风险

1. **非官方协议风险（高）**：Baileys 违反 WhatsApp 使用条款，账号可能被限制/封禁；
   Web 版本变化可能导致 405、连接失败。必须用备用账号验收，README 醒目标注。
2. **rc 版本（中）**：`7.0.0-rc14` 是 release candidate，行为/API 可能变；精确锁版本，
   升级需要重新验收。
3. **依赖安装风险（中高）**：约 62 个传递包、install script、native `sharp` peer、
   `whatsapp-rust-bridge`；离线/受限网络可能装不上。当前环境没有 node_modules，无法在本机
   做真实连接冒烟，必须由 lead 在可安装环境验证。
4. **许可风险（中）**：`libsignal@6` 是 GPL-3.0，dsh-imi 是 MIT；需要 lead/发布方确认。
5. **self-chat 回声循环（高）**：如果服务器不原样回显我们设置的 `messageId`，或回声早于
   登记，bot 会把自己的回复当用户输入，形成自问自答。必须真机验证，并保留“先登记后发送”。
6. **群 @ 判定（中）**：依赖 `mentionedJid` 的 PN/LID 形式；参考项目的真机记录明确
   “本次没有把原生客户端的 @ 操作列为实测通过项”
   （dsh-im `docs/方案/Issue-295-群记录实施与WhatsApp实测记录.md:28`）。必须真机测
   “手机客户端 @ 关联账号”，并核对引用消息的 `> ` 块是否正确拼进 Prompt。
7. **mention 剔除格式（中）**：`@<数字>` 之外的展示形式可能漏剥；剥离后为空/非空的判定
   要按实际文本验证。
8. **open 模式安全（高）**：任何能私聊该账号的人都能驱动 agent 并自行批准审批；
   默认必须 `self-only`，`open` 要显式 + 文档警告。
9. **登录二维码与终端（中）**：如果最终选择进程内 QR，会与 dsh TUI 抢 stdout 且 QR 可能
   进日志；独立登录脚本是规避方案，但多一步操作。
10. **关联设备活跃限制（中）**：手机端长期不打开 WhatsApp 可能被登出（约 14 天，待真机确认），
    进程内无法阻止，只能提示重新扫码。
11. **离线消息丢失（低）**：只处理 notify，断线期间用户发的消息不会补投；对“结果型窗口”
    可接受，写进限制。
12. **发送风控（低-中）**：dsh 一轮多气泡可能触发 WhatsApp 反滥用；首版不限流，观察后再加。
13. **`append` 历史风暴（低）**：即使只收 notify，也要防 `messages.upsert` 里混入非用户消息；
     §4.3 的过滤必须齐全，否则重启后可能重放历史。

## 12. 未决问题（交给 design / lead）

1. **登录形态**：独立 `login/login.mjs`（推荐）还是进程内 QR？需要 lead 拍板；
   两者对 `start` 语义/文档/测试的影响不同。
2. **重连策略**：固定退避无限重连 vs 有上限；`405` 是否尝试刷新 Web 版本（参考实现
   在配对阶段刷新一次，`whatsapp-web-session.mjs:183-200`、`whatsapp-web-version.mjs:11-47`）；
   `440` 是否停止。建议首版：401/405/440 终止并提示，其余退避重连。
3. **群触发**：只 `mentionedJid`（推荐）还是也支持 reply-to-bot（需要持久化 bot 消息 id）。
4. **`append`**：只 notify（推荐）还是接受最近 N 秒 append（参考实现 60s）？
5. **caption**：媒体 caption 当正文（推荐，符合合同“文字+附件只送文字”）还是完全忽略媒体？
6. **`outboundQuote`**：首版 `none`（推荐）还是直接支持 `last-input`？后者需要在内存里保留
   最后一条入站原始 message，并在第一段加 `quoted`。
7. **配置键名/默认值**：`authDir`、`accessMode`、`allowedUsers`、`sendTimeoutMs`；
   是否加 `webVersion`（三整数）配置。
8. **auth 缺失/失效时 `start` 行为**：直接失败（推荐，与 wechat 一致）还是启动后等待扫码？
9. **登录脚本 `--reset`**：是否提供；删除 auth 目录的确认/日志怎么做。
10. **依赖位置**：`dependencies`（简单、所有人安装）还是 `optionalDependencies`
    （WhatsApp 用户自行安装、失败不影响其他 backend）？需要 lead 决定并验证安装。
11. **是否在 README 中提供封号风险/备份 auth 目录的建议**（备份等于复制凭据，不建议）。

## 13. 真机联调前置条件与验收清单

### 前置

- 一个**备用** WhatsApp 账号 + 手机（不要用主账号验收，封号风险）。
- Node >= 22（dsh-imi `package.json:41-43`），可执行 `npm install` 的环境；
  当前沙箱没有 node_modules，**本调研未做真实连接**。
- 能访问 WhatsApp Web（出网即可，不需要公网入口）。
- 一个可私聊的测试联系人、一个可 @ 关联账号的测试群。
- 能在手机端“关联设备”里移除设备，用于验证 401/重新扫码。

### 验收清单

1. `npm install` 成功（记录 Baileys/peer/native 是否装上、安装体积）。
2. `node backends/whatsapp/login/login.mjs` 打印终端 QR；手机扫码后脚本退出 0；
   auth 目录 `0700`、`creds.json` `0600`；日志/终端不出现原始 QR/凭据。
3. `dsh --profile ...` 启动后连接 open；未登录时 `start` 失败并提示先登录。
4. 在“Message yourself”里发一条消息 → core 收到一次；bot 回复一次；**无自问自答循环**。
5. 发一条 >4000 字符的 agent 输出 → 分段顺序正确、无丢字、footer 只在最后一段。
6. 在 self-chat 引用一条消息再发问题 → core 看到的文本以 `> ` 引用块开头。
7. `allowlist`：白名单号码 DM 进入、非白名单 DM 忽略；self-chat 始终可用。
8. `open`：群聊真正 @ 进入、不 @ 忽略；正文 `@<数字>` 被剥掉；群成员按 `participant` 过滤。
9. 断网/手机关飞行 → `connection.update close` → 恢复后自动重连；断线期间 `send` 返回 false。
10. 手机端移除关联设备 → 后端记录 re-login 提示，不再无限重连。
11. `stop` 后不再进 core、未完成 send 为 false；进程退出后 auth 目录仍在，重启不需要重新扫码。
12. 检查日志：没有 QR、没有 `creds.json` 内容、没有消息正文（除必要错误码）。

## 14. 证据索引

### 14.1 参考实现（dsh-im，只读）

| 文件:行 | 内容 |
|---|---|
| `src/channels/whatsapp/whatsapp-runtime.mjs:32` | `WHATSAPP_TEXT_LIMIT = 4_000` |
| `:33-43` | 消息包装 key（ephemeral/viewOnce/documentWithCaption…） |
| `:91-97` | `messageContext`：不同消息类型的 `contextInfo` |
| `:99-106` | `messageText`：conversation / extendedText / caption |
| `:147-160` | `whatsappReplyReference`：quotedMessage → `{messageId, authorId, content, attachments}` |
| `:300-311` | 账号 JID 别名匹配（PN/LID） |
| `:313-369` | `normalizeWhatsappMessage`：self-chat、群 mention、replyToBot、kind/addressed |
| `:327-335` | self-chat 判定与普通出站私聊过滤 |
| `:339-345` | `mentionedJid` 命中本账号；`replyToBot` 依赖已记录 bot 消息 id |
| `:371-385` | `whatsappInboundAllowed`：self-only/private-allowlist/open |
| `:387-417` | 最近出站 id 集合（5 分钟/256 条） |
| `:498-506` | `sendText`：分段，第一段 `quote: true` |
| `:527-550` | `#sendTextMessage`：先登记 messageId 再 `sendMessage`，避免回声早到 |
| `:683-696` | typing/已读（self-chat 不发已读） |
| `:726-782` | `WhatsappRuntime` 结构；`connectTimeoutMs = 30_000` |
| `:788-921` | `start`/`#start`：等待 `session.ready`（GUI 语义，dsh-imi 不照搬） |
| `:976-994` | `stop`：abort、client.close、session.close，2s 等待 |
| `src/channels/whatsapp/whatsapp-web-session.mjs:46-52` | `hardenAuthDirectory`：目录 0700、文件 0600 |
| `:54-65` | 归一账号 JID（`s.whatsapp.net`/`lid`） |
| `:67-77` | 可注入 `makeSocket`/`loadAuthState`/`resolveVersion` |
| `:84-88` | 包装 `state.keys.set`，每次写 key 后收紧权限 |
| `:115-134` | `close` 用 `socket.end(undefined)`；`logout` 才调用 `socket.logout` |
| `:136-150` | socket 配置：silent logger、`markOnlineOnConnect:false`、不拉历史、`getMessage→undefined` |
| `:152-170` | `creds.update` → `saveCreds` → harden |
| `:171-216` | `connection.update`：qr/open/close；405/515/loggedOut 处理 |
| `:217-229` | `messages.upsert`：接受 notify/append，append 过滤 60s 前历史 |
| `src/channels/whatsapp/config-store.mjs:9` | auth 目录名格式（UUID） |
| `:12-16` | 三种 access mode |
| `:40-53` | `allowedNumbers` 归一（手机号） |
| `:55-67` | access policy 校验 |
| `:201-209` | 配置原子写、目录 0700、文件 0600 |
| `src/channels/whatsapp/whatsapp-web-version.mjs:11-47` | Web 版本查询/回退（405 时刷新一次） |
| `src/channels/whatsapp/whatsapp-markdown.mjs` | Markdown → WhatsApp 方言（首版不移植） |
| `src/channels/whatsapp/state-store.mjs:13-55` | 群 bot 消息 id 持久化（reply-to-bot 才需要，首版不做） |
| `plugin-src/host/channels/whatsapp/production.mjs:44-47` | 参考部署的 auth 根目录默认值（`~/.dsh/integrations/dsh-whatsapp/auth`） |
| `plugin-src/host/channels/whatsapp/rpc.mjs:36` | RPC 禁止外泄 `qrValue`/`accountJid`/`authDirectory` |
| `src/channels/whatsapp/whatsapp-controller.mjs:15` | QR TTL 60s |
| `:120-180` | QR 尝试记录（qrRevision/qrValue/过期） |
| `:196-210` | `reconnectBot`：参考实现由 UI 触发重连 |
| `test/channels/whatsapp/whatsapp.test.mjs:371-438` | 私聊/群 mention/self-chat/出站过滤 |
| `:440-491` | PN/LID 别名在 mention/reply 中的匹配 |
| `:493-504` | LID self-chat |
| `:506-563` | quotedMessage 快照映射，不递归、不下载 |
| `:565-615` | 三种 access mode 行为 |
| `:220-254` | QR 只回调不打印；auth 目录 0700 |
| `:302-347` | append 最近消息接受、stale 丢弃 |
| `:781-846` | 运行时 owner bypass、空白名单拒绝、LID alternate 匹配 |
| `:1598-1627` | 忽略 protocol/reaction/poll/空事件 |
| `:1629-1682` | 同步风暴/手 reaction 不触发回复、不回显 bot |
| `:1684-1748` | self-chat 回复且不处理自身回声 |
| `test/channels/whatsapp/web-session.test.mjs:66-102` | 405 刷新版本一次；重复 405 失败 |
| `:104-120` | 配对后 `restartRequired` 重建 socket 并保存凭据 |
| `:136-146` | ready 后 405 只回报 runtime，不偷偷换 socket |
| `:148-186` | 取消/关闭能中止版本查询 |
| `test/channels/whatsapp/state-store.test.mjs:13-55` | bot 回复 id 持久化/群范围 |
| `test/channels/whatsapp/markdown.test.mjs:5-19` | Markdown 方言转换（首版不移植） |
| `package.json:130` | Baileys `7.0.0-rc14`（参考仓库 devDependency） |
| `package-lock.json:1477-1515` | Baileys 依赖/install script/peer 元数据 |
| `package-lock.json:2426-2435` | `libsignal@6.0.0` GPL-3.0 |
| `package-lock.json:3122-3130` | `sharp` native peer |
| `package-lock.json:3413-3419` | `whatsapp-rust-bridge@0.5.4` |
| `docs/access-modes.md:5` | WhatsApp 三种访问模式的产品语义 |
| `docs/方案/渠道原生能力建设方案.md:792` | WhatsApp 当前基线：文字/图片/文件、群 @/回复、自聊、已读/typing |
| `docs/方案/Issue-295-群记录实施与WhatsApp实测记录.md:28` | 真机记录明确“未把原生客户端 @ 操作列为实测通过项” |

### 14.2 dsh-imi 现有先例（本仓库）

| 文件:行 | 内容 |
|---|---|
| `docs/design/backend-contract.md:19-29` | 三个导出 |
| `:31-44` | `start` 校验与返回语义 |
| `:46-51` | `stop` 幂等 |
| `:53-67` | `send` boolean/FIFO/有限时间 |
| `:118-135` | 入站过滤、@ 判定、allowedUsers、剔除 @bot |
| `:137-158` | 引用格式与核心消费 |
| `:160-168` | 输出点先更新 |
| `:170-200` | 分段/顺序/失败 |
| `:210-232` | 配置读取、凭据不落日志 |
| `:234-245` | 运行态只存内存 |
| `docs/design/architecture.md:32-38` | 一次气泡 = 一次 core 输入 |
| `backends/wechat/src/index.mjs:14-48` | start/stop/send 装配样例 |
| `backends/wechat/src/config.mjs:14-15` | 默认路径（`~/.dsh-imi/...`） |
| `:22-33` | `~` 展开/相对路径解析 |
| `:57-77` | 配置校验、`outboundQuote` 仅 `none` |
| `backends/wechat/src/runtime.mjs:192-222` | 入站过滤 + 先更新输出点 |
| `:316-362` | 单消费者发送队列/分段 |
| `:397-436` | stop：abort、清队列、flush |
| `:438-461` | send 入队/deadline |
| `backends/wechat/src/state.mjs:82-102` | 原子写、0600 |
| `backends/wechat/src/quote.mjs:58-70` | `> ` 引用块模板 |
| `backends/wechat/login/login.mjs:90-101` | `qrcode-terminal` 渲染 |
| `:214-439` | QR 登录状态机（PIN/刷新/重定向） |
| `backends/telegram/src/inbound.mjs:48-72` | 用平台元数据判 @，不认字面 `@bot` |
| `:88-111` | mention 剥离 |
| `:175-214` | 归一化/引用拼装/空正文过滤 |
| `backends/telegram/src/segment.mjs:9-53` | 4000 UTF-16 无损分段 |
| `backends/telegram/src/runtime.mjs:160-186` | 过滤/输出点先更新 |
| `backends/telegram/docs/README.md:58-90` | 配置文档格式 |
| `package.json:41-43` | Node >= 22 |
| `package.json:56-60` | 现有运行时依赖（含 `qrcode-terminal`） |
| `src/backends.mjs:7-12` | backend 短名注册表（lead 需要加 `whatsapp`） |
| `src/port.mjs:1-63` | `imi_core_input` 端口（backend 只 import 这个） |

### 14.3 参考实现 vs 本 backend 取舍

| 主题 | dsh-im 参考实现 | dsh-imi 首版 |
|---|---|---|
| 运行形态 | GUI + 多 bot + RPC/controller | 单进程单账号后端，无 UI |
| 登录 | controller 内 QR 尝试 + UI 展示 | 独立 login 脚本打印终端 QR |
| 连接 | runtime `await ready`（30s）后由 UI 重连 | `start` 不等待；runtime 最小退避重连 |
| 状态 | 配置 store + 会话状态 + bot 消息 id 持久化 | 无状态文件；auth 目录由 Baileys 维护 |
| 入站 | 文字/图片/文件/语音/群历史 | 纯文本 + caption；群只认 mention |
| 群触发 | mention + reply-to-bot | 仅 mention |
| 访问 | self-only / private-allowlist / open（含 owner bypass） | self-only / allowlist / open（保留 self-chat 始终可用） |
| 引用 | 结构化 `replyTo` 进 bridge | 直接拼 `> ` 文本块 |
| 出站 | 分段 + 编辑流 + typing/已读 + 媒体 + reaction | 纯文本 4000 分段，无 typing/已读 |
| Markdown | 转 WhatsApp 方言 | 纯文本 |
| 版本处理 | 启动查版本、405 刷新一次 | 用 Baileys 内置版本；405 终止并提示升级 |
| 依赖 | devDependency（打包） | 运行时依赖，懒加载 + 可注入 fake |

## 15. 建议的代码拆分（供 design 参考）

```text
backends/whatsapp/
  docs/analysis.md          # 本文
  docs/design.md            # 第 2 阶段
  docs/README.md            # 配置/登录/行为/限制/测试
  docs/protocol.md          # 字段、事件、错误码摘要
  login/login.mjs           # 终端 QR 登录；动态 import qrcode-terminal/Baileys
  src/index.mjs             # 三导出、装配、懒加载 session 工厂
  src/config.mjs            # 纯配置校验：authDir/accessMode/allowedUsers/sendTimeoutMs
  src/inbound.mjs           # 纯函数：JID 归一、self-chat、mention、过滤、正文、剥 @
  src/quote.mjs             # quotedMessage → `> ` 块
  src/segment.mjs           # 4000 UTF-16 无损分段
  src/session.mjs           # 薄封装：动态 import Baileys，QR/open/close/upsert 回调
  src/runtime.mjs           # 生命周期、重连、输出点、FIFO、回声抑制、失败
  tests/*.test.mjs          # 全部 fake，不 import SDK、不联网
```

- `inbound.mjs` 必须是纯函数（无 IO、无 Baileys），这样 `config/inbound/quote/segment`
  的测试完全不依赖安装。
- `session.mjs` 的默认参数负责真实 Baileys；runtime/index 通过注入工厂测试。
- 不需要 `state.mjs`（无持久化状态）；如果设计选择“记录最近出站 id”，用 runtime 内
  一个有界 `Map`/`Set` 即可，不落盘。

## 16. 给 design 的默认值建议

| 键 | 建议默认 | 说明 |
|---|---|---|
| `authDir` | `~/.dsh-imi/whatsapp-auth` | 支持 `~`/相对 cwd |
| `accessMode` | `self-only` | 安全默认 |
| `allowedUsers` | `[]` | `allowlist` 下空 = 只允许 self-chat |
| `sendTimeoutMs` | `30000` | 每逻辑消息 deadline |
| `outboundQuote` | `none` | 只支持 none；未知值报错（同 wechat） |
| `reconnect` | 内置固定退避 | 无配置项；终止类错误不重连 |
| `markdown` | 不转换 | 纯文本 |
| `webVersion` | 不配置 | 用 Baileys 内置；后续可加 |

以上默认值都是建议，最终以 `design.md` 为准。
