# WhatsApp backend

> `whatsapp` 是 dsh-imi 的 WhatsApp Web（Baileys 关联设备）backend：只负责 QR 登录、
> 长连接、入站过滤、引用拼装、窗口固定、4000 字符分段和串行发送（core 保证串行调用）。
> 会话、命令、审批/问卷、preset 由 dsh-imi core 负责；唯一例外是 `/set-window-here`
> 由 backend 截获并回执，不进入 core。
>
> 协议与字段见 [protocol.md](protocol.md)；通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`whatsapp`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
cd <dsh-imi源码目录>
dsh plugin --profile dsh-imi-whatsapp add <dsh-imi源码目录>
dsh --profile dsh-imi-whatsapp
```

在 profile 的 `cordis.patch.yml` 里写 `backend: whatsapp` 和下面的配置。
一个进程只登录一个 WhatsApp 账号；多账号用多个 profile/进程。

## 安装 Baileys（必须手动，方案 C）

Baileys **不是** dsh-imi 的默认依赖，`package.json` 不包含它。使用 WhatsApp backend
前，在 dsh-imi 源码目录（或已安装包的根目录，动态 import 从这里解析）执行：

```sh
cd <dsh-imi源码目录或已安装包的根目录>
npm install --no-save @whiskeysockets/baileys@7.0.0-rc14
```

- `--no-save` 不会把 Baileys 写进 `package.json`；如果当前目录有 lockfile，可再加
  `--no-package-lock`，避免改动 lockfile。
- 精确版本 `7.0.0-rc14`；升级需要重新真机验收。
- 未安装时 `imi_backend_start` 会失败并提示：
  `missing @whiskeysockets/baileys; run npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`。

**风险（安装前必读）**：

- Baileys 是非官方 WhatsApp Web 客户端，违反 WhatsApp 使用条款；账号可能被限制或
  封禁。请使用**备用账号**验收，风险自担。
- 传递依赖 `libsignal@6.0.0` 是 **GPL-3.0**；dsh-imi 仓库是 MIT。安装/使用本 backend
  意味着接受该 GPL 传递依赖；发布/分发方需自行记录许可结论。
- 依赖包含 native/install script（required peer `sharp`、`whatsapp-rust-bridge` 等），
  在受限网络/无构建环境可能安装失败。安装失败只影响 WhatsApp backend，不影响其他
  backend。

## 登录（QR）

前置：

- 已按上面的命令安装 Baileys。
- **先停止正在运行的 dsh**；同一 auth 目录同时只能被一个进程/登录脚本使用。

```sh
node backends/whatsapp/login/login.mjs \
  --auth-dir ~/.dsh-imi/whatsapp-auth \
  --timeout 120
```

- 用手机 WhatsApp → 设置 → 已关联的设备（Linked devices）→ 关联设备，扫描终端二维码。
- 登录成功会写入 auth 目录并退出 0；脚本只打印脱敏账号，不打印 QR 原文或凭据。
- QR 会过期/刷新，脚本会重新渲染；`--timeout 0` 表示不限制（默认 120 秒）。
- 登录脚本用 `socket.end()` 关闭，**不会**调用 `logout`（logout 会把关联设备从手机端移除）。
- 本脚本没有 `--reset`。重新配对时先停 dsh，显式删除 auth 目录后再运行：
  ```sh
  rm -rf ~/.dsh-imi/whatsapp-auth
  node backends/whatsapp/login/login.mjs
  ```
- 手机端移除关联设备后，本地 `creds.json` 可能仍在；下次连接会收到 `401` 并提示重新
  登录，需要删除 auth 目录后重新扫码。
- auth 目录是凭据材料：权限自动收紧为目录 `0700`、文件 `0600`；不要复制、提交、共享。
- 手机端长期不打开 WhatsApp 可能被登出（关联设备活跃限制，具体时长以真机为准）。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: whatsapp
    authDir: ~/.dsh-imi/whatsapp-auth
    accessMode: self-only          # self-only | allowlist | open
    allowedUsers: []               # 仅 allowlist 可用且必须非空；其他模式必须为空
    sendTimeoutMs: 30000
    # webVersion: [2, 3000, 1023223821]  # 仅在 405 时尝试
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    outputIntervalSec: 0
```

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `authDir` | string | `~/.dsh-imi/whatsapp-auth` | 登录态目录；支持 `~`/相对路径；启动时检查 `creds.json` |
| `accessMode` | enum | `self-only` | `self-only` / `allowlist` / `open` |
| `allowedUsers` | string[] | `[]` | 手机号或完整 JID；**仅 allowlist 可用且必须非空**；其他模式必须为空 |
| `sendTimeoutMs` | positive int | `30000` | 一条逻辑消息从调用到完成的总预算；在途超时会关闭连接并重连 |
| `webVersion` | `[int,int,int]` | 不设置 | 仅 405 时手动尝试；不自动查询/刷新 |

- `allowedUsers` 只有**缺省/undefined** 才默认 `[]`；显式 `null`、字符串、对象等
  非数组会配置错误，不会被静默当成空数组。
- `allowedUsers` 支持手机号（`+8613800138000` 或 `8613800138000`）、
  `<digits>@s.whatsapp.net`、`<digits>@lid`，以及 `@c.us` 别名；
  `@hosted`/`@hosted.lid` 首版不支持。
- 配置期互斥规则：
  - `accessMode: allowlist` → `allowedUsers` 必须非空；
  - `accessMode: self-only` 或 `open` → `allowedUsers` 必须为空（省略或 `[]`）。
  - 违反直接在 `start` 报配置错误，不会出现“配了白名单但被忽略”。
- `outboundQuote` 首版不支持；写 `none` 可容忍，其他值报错。
- 未知键（含 core 键）忽略。

## 启动

```sh
dsh --profile dsh-imi-whatsapp
```

- `start` 只做本地装配：校验 logger/配置/auth、懒加载 Baileys、建 socket、挂监听，
  **不等 open、不等网络**，立即返回。断网不会阻塞 dsh 窗口启动。
- `open` 前 `send` 返回 false；连接成功后后台日志显示脱敏账号。
- 401/405/440/QR 会在后台终止并记录错误，不无限重连；网络类断开按 1s→30s 退避重连。

## 访问模式

| 模式 | self-chat | 其他私聊 | 群聊（必须真正 @） |
|---|---|---|---|
| `self-only`（默认） | ✅ | ❌ | ❌ |
| `allowlist` | ✅ | 发送者在白名单 | 发送者在白名单 |
| `open` | ✅ | ✅ | ✅ |

- self-chat 始终放行，不受 `allowedUsers` 限制。
- 群聊始终要求 `contextInfo.mentionedJid` 包含本账号；只引用/回复 bot 不算。
- `allowlist` 同时覆盖私聊和群成员；群聊仍必须真正 `@`。
  - 启动会打 warn；群成员每次回复审批/问卷仍必须 `@bot`；
  - bot 的回复和审批提示对整个群可见，多个白名单成员都可能批准；不要把敏感审批发大群。
- `open` 必须显式配置、`allowedUsers` 为空；启动打 warn：
  **任何能给这个账号发私聊的人，或群里任何能 @ 的成员，都能驱动 agent，并可能自行
  回复审批提示**。只应在完全可信环境使用。
- 默认 `self-only` 是最小暴露面；能解锁手机/WhatsApp 的人仍可控制 agent。

## 行为

- **入站**：只处理 `messages.upsert` 的 `notify`；`append`/历史/离线同步不接收。
- **self-chat**：用户从手机发到“给自己的消息”的文本会进入 core；非 self-chat 的
  `fromMe` 消息全部忽略（包括群里的自己消息）。手机端在群里 @bot 不会触发。
- **过滤**：status@broadcast/@newsletter、系统 stub、protocol/reaction/poll、空正文、
  纯媒体消息忽略；`fromMe` 回声用出站 messageId 集合抑制。
- **正文**：`conversation`、`extendedTextMessage.text`、image/video/document caption；
  不下载媒体、不转写语音。
- **群聊**：`mentionedJid` 命中本账号才处理；正文中的所有 `@<本账号数字>` 会被剥除，
  其他用户的 `@` 保留；剥完为空不调用 core。
- **固定窗口**：输出点 = 固定窗口，身份是聊天 jid（self-chat 是自己、私聊是对端
  `remoteJid`、群是群 jid）。启动后首条有效输入自动固定（bootstrap，无回执）；之后
  普通输入**不再移动**窗口。已固定后其它聊天的普通消息**静默忽略**——不调 core、
  不回执、不提示。固定是聊天级，不持久化，重启回未固定态，原窗口首条消息自愈固定。
- **`/set-window-here`**：backend 自有命令（core 不感知，`/help` 不列）。剔除 `@bot`
  后的正文（引用拼装之前、trim 后）恰好等于命令才命中；平台引用块不阻碍识别，
  用户手打 `> ` 行/带参数/多行/大小写不同都算普通输入。任何聊天的有效命令都放行：
  把窗口固定/重固定到该聊天并回执，不调用 core；同窗口重复发送也回执。群聊里仍需
  真 `@`；命令在 accessMode/allowedUsers 过滤之后，非白名单用户不能抢窗口。
- **回执**：固定文本 `[窗口] 已固定在此处。`，发到命令所在聊天（= 新固定窗口）；
  与 `send` 共用同一个出站串行点，独立 deadline + stop signal race；失败/超时只记
  日志，不回滚固定，也不按连接损坏处理。重固定时旧窗口在途 `send` 先完成，因此回执
  恰为新窗口第一条物理消息。
- **引用**：`contextInfo.quotedMessage` 快照的文本拼成每行 `> ` 的引用块；纯媒体引用
  省略；最多 500 字符，CRLF 归一。首版没有出站视觉引用；未来实现时锚点只跟随进入
  core 的消息，`/set-window-here` 命令消息不得成为后续 core 输出的引用对象（仅可作
  回执自身的引用）。
- **输出点**：唯一写入点 = 窗口固定（bootstrap 或 `/set-window-here`）；发送本身
  **不移动**窗口。没有固定窗口时 `send` 返回 `false`（未固定瞬态兜底；core 在首条
  输入前不会有输出，实际不可达）。
- **发送**：core 串行调用 `send`（上次 settle 后才发起下次）；backend 为顺序 async
  实现：4000 UTF-16 字符无损分段（不拆代理对/CRLF，尽量按换行，footer 末尾行保护）；
  同一消息分段连续；调用顺序即物理气泡顺序。backend 不建跨调用发送队列，只有
  `send` 与固定回执共用的内部串行点。
- **self-chat 回声**：每段/每条回执先登记随机 messageId 再 `sendMessage`，服务器返回
  后再登记 result id；回显命中即丢弃。
- **超时/失败**：在途段到 deadline 视为连接损坏：整条 false、关闭 socket、退避重连。
  失败消息可能已部分/迟到送达（部分送达 UB）。固定回执有自己的 deadline：超时/失败
  只记日志，不关闭连接、不回滚固定。
- **停止**：`stop` 幂等；显式 cancel 在途 send、settle false、跳过排队 send（false）
  与排队回执，随后排空出站串行链、`end` socket；不 `logout`、不删除 auth；返回后
  不再调用 input。

## 限制

- 首版只支持纯文本 + 媒体 caption；图片/文件/语音下载、出站媒体、poll、编辑/撤回、
  已读、typing/presence、Markdown 转换、reaction、群历史、reply-to-bot 触发、
  outbound quote 都不支持。
- **窗口身份**：用入站 `remoteJid`；LID/PN 不同地址形态按不同窗口处理（与发送目标
  一致，不做别名归并）。固定不持久化，重启后原窗口首条消息自愈固定。
- **安全**：`open` 模式下任何能私聊或群 `@` 这个账号的人都能用 `/set-window-here`
  抢走窗口；`allowlist` 下仅白名单成员可以。**不要在不信任的群里用 `open`。**
- 只处理 `notify`：断线期间收到的消息不会补投/重放。
- 一个进程一个 auth 目录/账号；同一 auth 目录不能同时被 dsh 和登录脚本使用。
- `allowedUsers`/群 @ 依赖 JID（PN/LID）匹配；LID/PN 别名可能缺失，属尽力匹配。
- 群里的自己消息（手机端 fromMe）不处理；需要时用 self-chat 或让别人 `@`。
- 发送超时会关闭连接；失败消息可能已到达用户端。
- `@hosted`/`@hosted.lid` 不支持；mention 剥离只处理 `@<数字>` 文本形态。
- 不做限流；dsh 一轮多气泡可能触发 WhatsApp 风控，建议聚合输出。

## 测试

```sh
node --test backends/whatsapp/tests/*.test.mjs
```

测试全部注入 fake session/socket/authState/scheduler，不访问网络、不安装/import
Baileys、不读取真实 auth、不绑定全局 core port。覆盖 config（含 allowedUsers null/
模式互斥）、inbound（self-chat/群 @/过滤/引用/白名单/回声）、segment、session
（懒加载/auth/QR/401/405/440）、runtime（start 立即返回、串行顺序、在途超时、
stop、重连、generation）、窗口固定（bootstrap、命令固定/重固定/no-op 回执、他窗
静默忽略、引用正文识别、手打 `> ` 行/带参数/多行/大小写非命令、群 jid 身份、
allowedUsers 拒命令、回执排在在途 send 之后、回执超时放弃、失败只记日志、多窗口
命令链序、D8 排队期 deadline、stop 跳过排队 send/回执、回执回声双 id 抑制）和 index。

## 相关文档

- [协议与字段](protocol.md)
- [backend 合同](../../../docs/design/backend-contract.md)
- [实现方案](design.md)
- [调研分析](analysis.md)
