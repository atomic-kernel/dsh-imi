# 企业微信智能机器人 backend

> `wecom` 是 dsh-imi 的企业微信智能机器人 backend：通过官方 WebSocket 长连接收发
> **纯文本**，负责连接、入站过滤/引用/窗口固定、18000-byte 分段和串行发送（core 保证串行调用）。
> 会话、命令、审批/问卷、preset 由 dsh-imi core 负责；唯一例外是 `/set-window-here`
> 由 backend 截获并回执，不进入 core。
>
> 协议细节与取舍见 [protocol.md](protocol.md)；设计依据见 [design.md](design.md)、
> 调研见 [analysis.md](analysis.md)；通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`wecom`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
cd <dsh-imi源码目录>
npm install
dsh plugin --profile dsh-imi-wecom add <dsh-imi源码目录>
dsh --profile dsh-imi-wecom
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: wecom` 和下面的
配置。一个进程只登录一个企业微信机器人；同一 bot 不能同时跑两个进程。

## 企业微信后台准备

1. 登录企业微信管理后台，进入「智能机器人」配置页（入口以当前后台版本为准）。
2. 创建或选择机器人，记录 **机器人 ID**（`botId`）和 **Secret**。
3. 在机器人的可用范围/成员权限中允许测试成员使用；群聊场景把机器人拉进测试群。
4. 确认运行环境能访问 `openws.work.weixin.qq.com:443`（私有部署使用管理端给出的
   WebSocket 地址，并配置 `wsUrl`）。
5. 不要使用自建应用的 HTTP 回调模式：本 backend 只接智能机器人 WebSocket，不需要
   公网 IP、域名、证书或回调服务。

## 凭据

backend 只从环境变量读取凭据，不写配置、日志或磁盘：

```sh
export DSH_IMI_WECOM_BOT_ID='<机器人 ID>'
export DSH_IMI_WECOM_SECRET='<机器人 Secret>'
```

变量名可以用 `botIdEnv` / `secretEnv` 改成别的名字。缺少凭据时 `start` 直接失败，
错误只包含变量名，不回显值。

SDK 依赖 `@wecom/aibot-node-sdk@1.0.7` 由插件包安装；从源码运行时先执行 `npm install`。
SDK 是懒加载的：只加载 backend 不会 import SDK，缺少依赖时启动会给出明确错误。

## 配置

```yaml
config:
  backend: wecom
  # WeCom backend 独有配置
  botIdEnv: DSH_IMI_WECOM_BOT_ID
  secretEnv: DSH_IMI_WECOM_SECRET
  allowedUsers: []                 # 企业微信 userid 列表；空 = 不限制
  sendTimeoutMs: 30000
  maxReconnectAttempts: 10
  # wsUrl: wss://openws.work.weixin.qq.com
  # 通用配置
  provider: deepseek-official
  model: deepseek-flash
  permissionPreset: workspace-write
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `botIdEnv` | `DSH_IMI_WECOM_BOT_ID` | 读取机器人 ID 的环境变量名 |
| `secretEnv` | `DSH_IMI_WECOM_SECRET` | 读取 Secret 的环境变量名 |
| `allowedUsers` | `[]` | 发送者 `from.userid` 白名单；必须是数组；空数组不限制；`null` 报错 |
| `sendTimeoutMs` | `30000` | 一条逻辑消息从调用到完成的总 deadline；上限 600000 |
| `maxReconnectAttempts` | `10` | 透传 SDK；`-1` 表示无限 |
| `wsUrl` | 未设置 | 可选，必须是 `wss://`；私有部署覆盖 SDK 默认地址 |

- 未知键忽略；不提供 `outboundQuote`、`stateFile`、直接写 `botId`/`secret` 的键。
- `allowedUsers` 必须是数组。`null` 或 YAML 里 `allowedUsers:` 空值会报配置错误，
  **不**表示“不限制”；不限制请显式写 `[]`。
- 除 `wsUrl` 的 `null` 表示“未设置”外，其他键显式写 `null` 按非法值报错；
  省略键/`undefined` 才使用默认值。
- **不提供出站引用**：WeCom 主动发送没有引用参数，`outboundQuote` 配置不会生效。
- `wsUrl` 必须是可信地址：SDK 会把机器人 Secret 发往该地址，不要在 URL 中带
  userinfo 或填写不可信网关。

## 启动与停止

```sh
export DSH_IMI_WECOM_BOT_ID='...'
export DSH_IMI_WECOM_SECRET='...'
dsh --profile dsh-imi-wecom
```

- `start` 只做 logger/配置校验、创建 SDK client、注册监听并调用 `connect()`，**立即返回**；
  首次 `authenticated` 之前在后台完成，不阻塞插件加载。
- 网络/DNS/认证失败不会让插件加载失败：日志会记录错误 code/摘要，`ready=false`，
  SDK 在后台重试。认证/重连终态后需要检查网络/凭据并重启进程。
- `stop` 幂等；断开连接、settle 在途 `send` 为 false、排队 `send` 以 false settle、
  排队回执直接跳过；等待内部串行链排空后返回；返回后不再调用 input。
- 同一个 bot 只能部署一个进程。新连接会踢掉旧连接，SDK 不会自动重连旧连接；本 backend
  也不自愈，需要确认没有第二个进程后重启。

## 行为

### 入站

- **私聊**：所有 `text` / `mixed` 文字消息进入 core；图片、文件、视频、语音等没有文字
  的消息忽略；`mixed` 只取 text item，按顺序用换行拼接。
- **群聊**：企业微信平台通常只把 @bot 的群消息推给长连接（平台行为假设，不是协议保证）；
  backend 信任平台投递，不检查正文是否出现 `@bot`。
- **群聊前导 @**：只剔除正文开头一个 `@...`（启发式），不是所有出现；剔除后为空则忽略。
  机器人名含空格、mention 后没有空白、首个 `@` 是别人时可能残留或误删，详见“限制”。
- **白名单**：按发送者 `from.userid` 精确匹配；空数组不限制；过滤发生在窗口固定和 core
  之前。请填企业微信 userid，不要填显示名/昵称。
- **引用**：`body.quote` 的 text / mixed text 会变成每行以 `> ` 开头的引用块，放在正文前；
  图片/文件/语音引用省略；引用里的 `@` 不剔除。只 @bot、正文为空时整条忽略。
- **去重**：`msgid` 内存 LRU（1000 条），不落盘；平台重推同一 `msgid` 只处理一次。
  不同 `msgid` 的重推/重连补推可能重复，平台是否补推未验证。
- **窗口固定**：输出点 = 固定窗口（`{ chatId }`：私聊 `from.userid`、群聊 `chatid`）。
  启动后首条有效输入自动固定（bootstrap，无回执）；之后普通输入不再移动它，其它聊天
  的普通消息**静默忽略**（不调用 core、不回复、不提示）；固定不持久化，重启回未固定态。
- **命令 `/set-window-here`**：正文（剔除前导 @、trim 后、引用拼装之前）恰为该字符串时
  由 backend 截获：把窗口固定/重固定到命令所在聊天并回执，不调用 core。任何聊天的有效
  命令都放行（命令先于窗口过滤），同窗口重复固定也回执；平台引用块不阻碍识别，用户
  手打 `> ` 行/带参数/多行/大小写不同都不算命令。命令受 `allowedUsers` 约束；`/help`
  不列出；回执失败只记日志、不重试、不回滚固定。
- **忽略**：错误 `cmd`、非 `single/group`、缺 `chatid`/`userid`/`msgid`、媒体消息、
  空正文、被白名单拒绝、重复 `msgid`、未 ready/已 stop、机器人自己的消息（平台假设）。

### 出站

- 使用 `client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content } })`。
  SDK 1.0.7 的主动发送类型没有 `text` 分支，故首版用 markdown 承载原样文本。
- 正文不转义；客户端可能按 Markdown 渲染（`*`、`#`、反引号、链接等），字符不丢但显示
  可能与纯文本预期不同。
- 按 **UTF-8 字节**分段，每条物理气泡 ≤ 18000 bytes；分段无损、每段非空、不拆代理对/
  CRLF、优先按行、尽量保护最后一行（footer）。超长代码块可能跨气泡，内容不丢但渲染
  可能不完整。
- core 串行调用 `send`：调用顺序即物理气泡顺序；同一逻辑消息分片连续。固定回执与
  `send` 共享 backend 内部单 promise 串行链，互斥调用平台 API；core 仍严格串行调用。
- 每条逻辑消息有 `sendTimeoutMs` deadline（从调用点起算，排队等待计入）；等待 SDK ack，
  失败/超时返回 false。
- 固定回执：`[窗口] 已固定在此处。`，走同一串行链，自身另有 `sendTimeoutMs` 超时与
  stop 信号 race；超时/失败只记日志，不重试、不回滚固定；不产生 core 事件、无 footer。
- 不重试、不做客户端限流、不做断线补发；失败由 core 显示
  `[发送失败] 消息未送达。`。
- `send` 成功只表示 SDK ack 成功，不表示用户已读；主动发送的群聊时效需真机确认。

### 未 ready / 断线

- 未认证、断线、重连期间 `send` **直接返回 false，不排队等重连**，避免恢复后发送过期
  消息；此时 core 的失败气泡本身也可能发不出去，用户可能看到“没有回复也没有失败提示”。
- 恢复连接后不补发原消息/失败气泡，需要用户重新发送或重新操作。
- `send` 在以下情况返回 false：未 start、已 stop、未 ready、没有固定窗口、非字符串/空文本、
  deadline 到期、SDK ack 失败、分段/参数错误。不向 core 抛异常。

## 限制与已知平台假设

- 只做纯文本：不做图片/文件/视频/语音/贴纸、模板卡片、按钮、流式编辑、消息更新、
  已读回执、线程/话题、媒体引用、语音识别文本。
- 只做单 bot/单进程；不做多 bot、二维码登录、credential store、状态落盘、cursor/补拉。
- **群聊 @ 依赖平台只投递 @ 消息**：这是部署假设，不是 SDK/协议保证。如果企业微信
  后续允许接收全部群消息，本 backend 无法区分，会把普通群消息当成输入。
- **前导 @ 是启发式**：只剔开头一个，不是合同要求的“所有出现”；机器人名含空格、
  mention 后没有空白、`@alice @bot` 等格式可能残留或误删。真机确认后再决定是否加
  `botName` 精确剔除。
- **markdown 渲染**：见上；不保证代码块/列表跨气泡后的显示完整。
- **18000 bytes** 是参考实现验证过的安全预算；主动 markdown 的精确上限未在 SDK 1.0.7
  文档写明，真机需要确认。
- **不自愈**：认证/重连终态、被踢下线后只记录日志并置 `ready=false`，不会自动重启
  client；需要检查网络/凭据/其他进程后重启。
- **自消息**：平台通常不会把机器人自己的消息作为 msg callback 回推；帧里没有 bot 标志，
  首版不做额外过滤。若真机确认 `from.userid === body.aibotid` 可识别，后续再加防御。
- **固定窗口不持久化**：pin 只在进程内；重启回未固定态，原窗口首条消息自愈固定。重固定
  瞬间在途 send 仍送达旧窗口，已入队未派发的气泡送达新窗口（合同 §7 固有残余）。
- **安全：`/set-window-here` 受 `allowedUsers` 约束；名单为空时任何能给 bot 发消息的成员（含群成员）都能把窗口抢走，强烈建议填写白名单。**
- **代理/TLS**：SDK 用 `ws`，不保证读取 `HTTP_PROXY`/`HTTPS_PROXY`；私有部署自签 CA
  用 `NODE_EXTRA_CA_CERTS`，首版不暴露 `wsOptions`。

## 故障排查

- 启动后一直不回复：看日志是否有 `connected`；没有则检查网络/`wsUrl`/凭据。认证失败
  会由 SDK 重试，最终终态需重启。
- 突然不再回复且日志有 `connection replaced by another client`：另一个进程用了同一 bot，
  确认后只保留一个进程并重启。
- 日志有 `missing dependency @wecom/aibot-node-sdk`：在 dsh-imi 源码目录执行
  `npm install`（测试不需要安装）。
- 群聊不响应：确认机器人被拉进群、成员真的 @bot；非 @ 消息平台通常不会投递。
- 发送失败但用户没有看到提示：断线/未 ready 时失败气泡也可能发不出去，见上。
- 不要打开/打印 Secret；`wsUrl` 只填可信地址。

## 测试

```sh
node --test backends/wecom/tests/*.test.mjs
```

测试全部使用 fake client/fake `loadSdk`/fake `sendInput`，不访问网络、不安装/不 import
`@wecom/aibot-node-sdk`、不绑定全局 core port。覆盖 config、inbound（text/mixed、群 @、
引用、白名单、LRU）、segment（UTF-8/代理对/CRLF/尾行/短文本）、client（懒加载/构造/
终止错误）、runtime（start 不等待认证、断线/终态/被踢、串行顺序/分段/ack/deadline/
stop）、窗口固定（bootstrap 固定、命令固定/重固定/no-op 回执、其它聊天静默忽略、引用
正文命令识别、手打 `> ` 行/带参数/多行/大小写非命令、命令受白名单约束、回执排在在途
send 之后、回执超时放弃/失败只记日志、多窗口命令链序、排队期 deadline 跳过、
stop 跳过排队 send/回执、stop 后命令忽略）、index（三导出、closed 状态机、slot）。

## 相关

- [协议摘要](protocol.md)
- [设计](design.md) / [调研](analysis.md)
- [backend 合同](../../../docs/design/backend-contract.md)
