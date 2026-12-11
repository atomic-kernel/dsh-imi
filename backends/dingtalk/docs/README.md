# 钉钉（DingTalk）backend

> `dingtalk` 是 dsh-imi 的钉钉机器人 backend：只负责 Stream Mode 连接、入站过滤、
> 引用拼装、窗口固定、4000 字符分段和串行发送（core 保证串行调用）。会话、命令、
> 审批/问卷、preset 由 dsh-imi core 负责；唯一例外是 `/set-window-here` 由 backend
> 截获并回执，不进入 core。
>
> 协议与字段细节见 [protocol.md](protocol.md)；设计与取舍见 [design.md](design.md)、
> [analysis.md](analysis.md)。通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`dingtalk`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
cd <dsh-imi源码目录>
dsh plugin --profile dsh-imi-dingtalk add <dsh-imi源码目录>
dsh --profile dsh-imi-dingtalk
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: dingtalk`
和下面的配置。一个进程只登录一个钉钉机器人；不同机器人用不同 profile / 环境变量。

## 钉钉后台准备

1. 在 [钉钉开发者后台](https://open-dev.dingtalk.com/) 创建**企业内部应用**；
2. 添加「机器人」能力，消息接收方式选择 **Stream 模式**（不需要公网回调地址/证书）；
3. 在「凭证与基础信息」取得 **Client ID（AppKey）** 和 **Client Secret（AppSecret）**；
4. 发布应用/版本，确认机器人可见范围包含测试成员；
5. 把机器人拉进测试群，或直接在私聊里发消息。
6. 运行环境需要能出站访问：
   - `https://api.dingtalk.com`（Stream gateway、access token）；
   - 钉钉返回的 WSS endpoint（通常 `wss://`，443）；
   - `https://oapi.dingtalk.com`（sessionWebhook）。

## 凭据

backend 只从环境变量读取凭据，不写配置、偏好、日志或磁盘：

```sh
export DSH_IMI_DINGTALK_CLIENT_ID='dingxxxxxxxx'
export DSH_IMI_DINGTALK_CLIENT_SECRET='xxxxxxxxxxxxxxxx'
```

变量名可以用 `clientIdEnv` / `clientSecretEnv` 改成别的名字。缺少凭据时 `start`
直接失败（插件加载失败）；错误只包含变量名，不包含值。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: dingtalk
    # DingTalk backend 独有配置
    clientIdEnv: DSH_IMI_DINGTALK_CLIENT_ID
    clientSecretEnv: DSH_IMI_DINGTALK_CLIENT_SECRET
    allowedUsers: []          # sender id 列表；空 = 不限制（生产建议填写）
    sendTimeoutMs: 30000      # 一条逻辑消息的总预算
    connectTimeoutMs: 15000   # 单次连接尝试的预算
    apiBaseUrl: https://api.dingtalk.com   # 可选；只允许钉钉域 HTTPS
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    # 建议：减少一个回合的气泡数
    outputIntervalSec: 0
```

| 键 | 默认 | 说明 |
|---|---|---|
| `clientIdEnv` | `DSH_IMI_DINGTALK_CLIENT_ID` | 读取 Client ID 的环境变量名 |
| `clientSecretEnv` | `DSH_IMI_DINGTALK_CLIENT_SECRET` | 读取 Client Secret 的环境变量名 |
| `allowedUsers` | `[]` | 按 `senderStaffId`（缺失时 `senderId`）过滤；空 = 不限制；数字会转字符串 |
| `sendTimeoutMs` | `30000` | 一条逻辑消息从调用到结束的总预算（毫秒） |
| `connectTimeoutMs` | `15000` | 单次连接尝试（`connect()` + 等 socket open）的预算；失败后台重试 |
| `apiBaseUrl` | `https://api.dingtalk.com` | access token 根地址；只接受 HTTPS、`dingtalk.com`/子域、443、无凭据/query/hash |

说明：

- `outboundQuote` 首版不支持：`none` 或不写可以，写 `last-input` 等值会直接报配置错误。
- 不支持 `stateFile`；去重只在内存（LRU 1000），进程重启会清空。
- 未知键忽略。

## 启动

```sh
export DSH_IMI_DINGTALK_CLIENT_ID='...'
export DSH_IMI_DINGTALK_CLIENT_SECRET='...'
dsh --profile dsh-imi-dingtalk
```

`start` 只做本地校验、注册回调 listener、启动后台连接循环，然后**立即返回**；
首次连接/断线连接都在后台完成，网络失败不会让插件加载失败。日志里能看到
`stream connected` / `stream connect failed ... retrying in Nms`。

## 行为

- **私聊**：对端发给机器人的所有文本消息都进 core（机器人自己的消息除外）。
- **群聊**：只接受平台字段 `isInAtList === true` 的消息，不扫描正文里的 `@` 字样；
  @all 是否置 true 未真机确认，首版按平台字段处理。
- **allowedUsers**：非空时按 `senderStaffId` 优先、`senderId` 兜底匹配；过滤发生在
  窗口固定和命令截获之前，被拒绝的消息不 pin、不刷新发送目标、不进 core。
- **剔除 @bot**：群聊正文只删除**开头一个** `@非空白串`；正文中间/末尾的 mention
  会保留。平台不提供稳定的机器人显示名，这是已知偏差（真机采样后再评估增强）。
- **引用**：`text.repliedMsg.content` 可能是对象、JSON 字符串或普通字符串；backend
  先归一化再取文本（`text` → `richText` 文本条目 → `summary`/`title`），每行拼成
  `> ` 块。纯附件引用没有文本时省略引用块；引用内容里的 `@` 不剔除。
- **忽略**：机器人自己/系统事件、非 `text`、纯附件、空正文、只 @ 不说话的文本、
  群聊缺 `conversationId`、`allowedUsers` 外、无可信/已过期 `sessionWebhook`、重复
  `msgId`。窗口固定后，其它聊天的普通消息也**静默忽略**（不调 core、不回复、不提示）。
- **窗口固定**：输出点 = 固定窗口。群聊身份是 `conversationId`，私聊身份是对端
  `senderId`（`senderStaffId` 优先值）；固定是聊天级，不是用户级。启动后首条有效输入
  自动固定（bootstrap，无回执）；之后普通输入不再移动窗口，固定窗口的新消息只刷新
  该窗口的 `sessionWebhook` 发送目标。没有固定窗口时 `send` 返回 `false`；不持久化。
- **命令 `/set-window-here`**：正文（剔除 @bot、trim 后、引用拼装之前）恰为该字符串
  时由 backend 截获：把窗口固定/重固定到命令所在聊天并回执，不调用 core。任何聊天的
  有效命令都放行（命令先于窗口过滤），同窗口重复固定也回执；平台引用块不阻碍识别，
  用户手打 `> ` 行/带参数/多行/大小写不同都不算命令。命令受 `allowedUsers` 约束；
  `/help` 不列出；回执失败只记日志、不重试、不回滚固定。
- **回执**：固定文本 `[窗口] 已固定在此处。`，发到命令所在聊天；与 `send` 共用同一个
  出站串行点，自身 deadline 从开始执行时起算（排队等待不计入），并与 stop 信号 race。
- **sessionWebhook 时效**：回调带 `sessionWebhookExpiredTime`；入站已知过期直接丢弃
  （包括命令，丢弃发生在命令截获之前），发送前已知过期直接 `false`。长任务结束时
  webhook 可能已过期，此时最终回复或固定回执会失败（只记日志 / `send` 返回
  `false`）。首版**不做刷新、不降级到主动 API**。
- **发送**：只走被动 `sessionWebhook`。先用 `v1.0/oauth2/accessToken` 换取并缓存
  access token（按 `expireIn - 60s` 提前刷新），再 POST
  `{"msgtype":"text","text":{"content":"..."}}`。core 串行调用 `send`（上次 settle 后才
  发起下次）；backend 为顺序 async 实现，按 **4000 个
  UTF-16 单元**无损分段（不 trim、不丢字符、不拆代理对/CRLF、footer 尾行尽量整体
  保留）；调用顺序即物理气泡顺序；同一逻辑消息的分片连续发送。backend 不建跨调用
  发送队列，只有 send 与固定回执共用的内部串行点。
- **失败**：token/网络/HTTP/业务拒绝/超时都返回 `false`，不重试、不抛到 core；
  401/403 会清空 token 缓存，下一次 `send` 重新取。
- **连接/重连**：SDK 的 `autoReconnect` 关闭，backend 用一层后台循环负责初始连接和
  运行期恢复：
  - socket close、`SYSTEM disconnect`、keepAlive 半死连接都在约 5s 轮询内发现；
  - 连接失败按 `1s / 3s / 5s / 10s / 30s` 退避，成功后归零；
  - HTTP 401/403 认证错误记 error 日志后**停止重试**，修 env 后重启进程；
  - 同一 client 同时最多一个在途 `connect()`；SDK 的 `connect()` 不可取消，单次
    尝试超时后要等它真正 settle 才会发起下一次重试（网络黑洞时可能延迟恢复，
    但 `stop` 不会被它阻塞）；迟到 settle 会清理掉它创建的 socket；
  - `stop` 取消循环和退避、断开连接、把在途 send 置为 `false`、清 pin/target，并
    等待内部串行链排空；排队 send 以 `false` settle、排队回执跳过，返回后不再调用 core。
- **停止**：`stop` 幂等；未完成/排队的 `send` 以 `false` 结束；不碰 DSH 会话/窗口状态。
- **文本限制**：首版只支持纯文本；不渲染 Markdown，不加 @，不做出站引用。

## 限制与已知风险

- **webhook TTL**：被动 `sessionWebhook` 有时效，长 turn 的最终回复/排队后的固定回执
  可能失败；没有主动 robot API 兜底。
- **窗口身份**：群聊必须有 `conversationId`（缺失记 warn 丢弃，不 pin/不回执）；私聊
  用对端 `senderId`。固定不持久化，重启回未固定态，原窗口首条消息自愈固定。重固定
  瞬间在途 send 仍送达旧窗口，已入队未派发的气泡送达新窗口。
- **安全**：`/set-window-here` 受 `allowedUsers` 约束；**名单为空时任何能给 bot 发
  消息的成员（含群成员）都能把窗口抢走，强烈建议填写白名单。**
- **mention 启发式**：只删开头一个 `@bot` token；后置 mention 可能保留。
- **@all / `isInAtList` 缺失**：未真机确认；缺失按未 @ 处理；@all 若置 true 会响应。
- **文本上限**：4000 UTF-16 单元是保守值，官方字节上限未确认；超长会分成多条气泡。
- **富文本/媒体**：`richText` 入站消息整体忽略（即使带文字）；图片、文件、语音、
  视频、卡片不接收，引用附件不下载。
- **外部联系人**：可能没有 `senderStaffId`，白名单会退化为匹配 `senderId`。
- **半注册态**：`connected=true` 但 SDK `registered=false` 时不作为门禁（与参考实现
  一致）；若服务端迟迟不发 REGISTERED，可能收不到回调，需要看日志/真机确认。
- **单进程单 bot**：不支持多机器人；去重仅内存；无持久化。
- **时钟偏差**：本地时钟明显偏差可能误判 webhook 过期。
- **SDK 日志**：`dingtalk-stream` 自身会向 `console` 打少量连接日志；backend 已显式
  传 `debug:false`，不接管其输出。

## 测试

```sh
node --test backends/dingtalk/tests/*.test.mjs
```

测试全部离线：注入 fake Stream client / fake fetch / fake clock，不访问网络、
不 import `dingtalk-stream`、不绑定全局 core port。覆盖 config、inbound（含 JSON
引用/richText/去重/ACK 顺序）、segment、token/webhook API、stream 懒加载/URL 白名单、
连接循环（首次失败重试、SYSTEM disconnect、401 停止、connect 悬挂时 stop、迟到
settle 清理、无 unhandled rejection）、发送（串行保序、分段连续、过期、超时、
stop）、窗口固定（bootstrap 固定、命令固定/重固定/no-op 回执、其它窗口静默忽略且不
刷新目标、引用正文命令识别、手打 `> ` 行/带参数/多行/大小写非命令、群
`conversationId`/DM `senderId` 身份、群缺 `conversationId` 丢弃、webhook 失效先于
截获、白名单拒命令、回执排在在途 send 之后、回执超时放弃并 abort、失败只记日志、
多窗口命令链序、D8 排队期 deadline 跳过、stop 跳过排队 send/回执并排空串行链）、
index 三导出与失败路径。

## 真机联调矩阵

| 场景 | 期望 |
|---|---|
| 私聊发文本 | 收到回复 |
| 群里 @机器人 发文本 | 收到回复；不 @ 不回复 |
| 群聊只 @ 不说话 | 不调用 core |
| 引用一条文本再提问 | core 输入含 `> ` 引用块 |
| 引用内容为 JSON 字符串形态 | 不是 JSON 原文，而是被引用文本 |
| 发送 > 4000 字符 | 多条物理气泡，顺序正确，无丢字/乱码 |
| 群正文带/不带 `@机器人` | 记录真实形态，验证前导启发式 |
| allowedUsers 外的人发消息 | 无响应 |
| 私聊/群里发 `/set-window-here` | 回执 `[窗口] 已固定在此处。`；窗口切到该聊天 |
| 固定后再从别的私聊/群发普通消息 | 无响应、不串台 |
| 固定窗口发新消息后回复 | 回复发到该窗口最新的 sessionWebhook |
| 引用一条消息发 `/set-window-here` | 识别为命令（引用块不阻碍） |
| 手打 `> /set-window-here` | 按普通消息处理，不切窗口 |
| 群聊缺 `conversationId`（脱敏回调） | 日志 warn 丢弃，不 pin/不回执 |
| 断网/恢复 | 日志出现 connect 失败→退避→connected；恢复收发 |
| 修改/吊销凭据后启动 | 日志 authentication failed；修 env 重启 |
| 等待超过 webhook TTL 再长任务 | 发送失败气泡/日志（验证 TTL 限制） |
| `stop` / Ctrl-C | 不再处理回调；未完成 send 为 false |

联调时采集一份脱敏回调 JSON（尤其 `text.content`、`isInAtList`、`atUsers`、
`repliedMsg`）补测试夹具；不要提交真实 clientSecret 或 session ticket。

## 相关文档

- [协议与字段](protocol.md)
- [调研与取舍](analysis.md)
- [实现设计](design.md)
- [backend 合同](../../../docs/design/backend-contract.md)
