# WeChat backend

> `wechat` 是 dsh-imi 的微信个人号 backend：通过腾讯 iLink 协议接收私聊文本
> （含微信已转写的语音文本），把核心输出按微信限制分段发回。
>
> 协议、登录状态机和平台限制见 [protocol.md](protocol.md)。backend 合同见
> [backend-contract.md](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`wechat`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
# 源码方式先安装依赖（登录脚本用 qrcode-terminal）
cd <dsh-imi源码目录> && npm install
dsh plugin --profile dsh-imi-wechat add <dsh-imi源码目录>
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: wechat` 和下面的配置。

示例：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: wechat
    # WeChat backend 独有配置
    tokenFile: ~/.dsh-imi/wechat.json
    stateFile: ~/.dsh-imi/wechat-state.json
    allowedUsers: []
    outboundQuote: none
    longPollTimeoutMs: 35000
    sendTimeoutMs: 30000
    # baseUrl: https://ilinkai.weixin.qq.com/   # 可选；默认用凭据文件里的地址
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
```

- `tokenFile`：登录脚本写出的凭据文件，默认 `~/.dsh-imi/wechat.json`。
  相对路径按进程 cwd 解析，`~` 会展开。文件缺失时 backend `start` 直接失败并提示先登录。
- `stateFile`：长轮询游标 + 近期消息 id 去重，默认 `~/.dsh-imi/wechat-state.json`；
  原子写入、权限 `0600`。文件损坏时从空状态开始并 warn。
- `allowedUsers`：允许驱动 bot 的 `from_user_id` 列表；空数组 = 不限制。
  个人号建议填扫码者自己的 `ownerUserId`（登录成功时会脱敏打印，完整值在凭据文件里）。
- `outboundQuote`：首版只支持 `none`（出站纯文本）。
- `longPollTimeoutMs`：单次 `getupdates` 长轮询超时，默认 35000ms。
- `sendTimeoutMs`：一条逻辑消息从调用到完成的总预算，默认 30000ms。
- `baseUrl`：可选；必须是受信任微信域名上的 HTTPS URL，优先于凭据文件里的地址。
- 未知配置键忽略；`provider` / `model` / `permissionPreset` 等通用键由核心读取。

## 登录

```sh
node backends/wechat/login/login.mjs
# 自定义凭据位置 / API 入口 / 超时
node backends/wechat/login/login.mjs --out ~/.dsh-imi/wechat.json \
  --base-url https://ilinkai.weixin.qq.com/ --timeout 300
```

流程：

1. 终端打印二维码（`qrcode-terminal`）；如果服务返回的是 URL，也会打印 `qrcode_img_content`。
2. 用微信扫码。二维码过期会自动刷新，最多刷新 3 次。
3. 手机要求 PIN 时，终端用 readline 提示输入数字 PIN；非交互式终端会给出明确错误。
4. 部分账号要求实名验证。本脚本不自动处理实名；请先在微信侧完成实名，或换账号。
5. 确认成功后原子写入凭据文件（权限 `0600`），只打印脱敏的
   `botId` / `ownerUserId`，不会打印 token。

凭据文件由登录脚本维护，backend 只读；`botToken` 仅用于请求头
`Authorization: Bearer ...`。

## 启动 bot

```sh
dsh --profile dsh-imi-wechat
```

backend 在 `start` 时读取凭据和游标、尽力发送 `notifystart`，然后启动后台长轮询；
长轮询不会阻塞插件启动。收到有效私聊消息后：首条有效消息把窗口固定到该私聊用户
（bootstrap），随后把文本交给核心；已固定后其它私聊的普通消息静默忽略。

## 行为

- **私聊输入**：只支持私聊（微信个人号没有群聊入口）。对端发给 bot 的文本或语音转写
  会进入核心。
- **过滤**：`message_type === 2`（bot 自己/出站回显）、bot 自己、缺
  `from_user_id`/`message_id`、重复消息 id、`allowedUsers` 外的发送者都不进核心。
- **纯附件**：图片、文件、视频和空文本不调用核心；文字 + 附件只送文字。
- **引用拼装**：引用回复会拼成每行以 `> ` 开头的引用块 + 正文；引用内容里的 `@` 不剔除。
  引用缺失（只有消息 id/时间）时省略引用块。
- **窗口固定**：输出点是固定窗口（私聊用户 id），只由首条有效输入（bootstrap）或
  `/set-window-here` 写入；普通输入不再移动它。固定后其它私聊用户的普通消息**静默忽略**
  （不调用核心、不回复、不提示）；固定不持久化，重启回未固定态。
- **命令**：`/set-window-here` 由 backend 截获：私聊正文 trim 后精确匹配（私聊不按
  mention 处理，无 @ 剔除步骤；带参数、多行、大小写不同都不算命令；平台引用不阻碍识别）。
  任何私聊的有效命令都会把窗口固定/重固定到该聊天并回执 `[窗口] 已固定在此处。`，
  同窗口重复固定也回执；命令不进入核心（`/help` 不列出）。回执失败只记日志、不重试、
  不回滚固定。命令受 `allowedUsers` 约束。
- **输出点**：固定窗口（私聊用户 id）。启动后首条有效输入自动固定；之后普通输入不移动；
  `/set-window-here` 可重固定。没有固定窗口时（未固定瞬态）`imi_backend_send` 返回 `false`。
- **分段**：单条平台气泡最多 1800 UTF-16 字符；无损拆分，尽量按换行切，不拆代理对/CRLF，
  footer 最后一行放得下时整体保留。
- **发送**：core 串行调用 `send`（上次 settle 后才发起下次）；backend 为顺序 async 实现：
  同一逻辑消息的分片连续发送；每段带该用户最新的 `context_token`；
  调用顺序即物理气泡顺序。固定回执与 `send` 共享 backend 内部串行链（互斥调用平台
  API），core 仍严格串行调用 `send`。
- **失败**：`sendmessage` 的 `ret`/`errcode` 非 0、HTTP/网络错误、超时都返回 `false`，
  记录日志但不抛给核心；首版不自动重试（避免重复消息）。
- **token 失效**：`-14` 会停止长轮询并提示重新运行登录脚本。
- **stop**：abort 正在进行的请求、让在途 `send` 返回 `false`；排队中的 `send` 以
  `false` settle、排队中的回执直接跳过；有界等待内部串行链排空后，尽力发送
  `notifystop`（10s 超时）；之后不再调用核心输入。

## 限制

- 只支持私聊文本；图片、文件、视频、富文本、表情等不进入核心。语音依赖微信转写文本。
- **安全**：`/set-window-here` 受 `allowedUsers` 约束；名单为空时任何能给 bot 发私聊的人
  都能把窗口抢走，强烈建议填写 `ownerUserId`。
- 平台约 **10 条 `sendmessage` / 每个入站 `context_token`**（社区实测，协议未承诺）。
  文字分段、失败提示等都计数，超出后会被拒。
- 长时间没有入站消息后，主动发送可能返回 `ret=-2 prepare failed`，直到用户再发一条消息。
  异步通知、主动状态提示等可能失败；失败时按合同返回 `false`，核心会尝试发
  `[发送失败] 消息未送达。`（这条也可能失败）。
- dsh-imi 默认 `outputIntervalSec=0` 且工具卡可见，多工具回合可能超过 10 条逻辑消息。
  建议在微信侧使用：

```text
/show-tools ^$ 0
/output-interval 2
```

  或接受部分发送失败。
- 一个进程只登录一个微信 bot 账号；不支持多账号/多实例。
- 个人号 iLink 的登录可能要求实名和 PIN；首版不自动处理实名。
- 未验证：真实账号下的出站引用（`outboundQuote` 首版固定 `none`）、真实网络重连/长期
  配额行为。

## 测试

```sh
node --test backends/wechat/tests/*.test.mjs
```

测试全部使用注入的 fake `fetch`/fake api、临时目录和短超时，不访问真实微信网络。
真实登录需要微信扫码/PIN/实名，不纳入 `node --test`。

## 相关文档

- [协议与登录状态机](protocol.md)
- [backend 合同](../../../docs/design/backend-contract.md)
- [命令与配置](../../../docs/requirements/commands-and-config.md)
- [输入、插话与 `/esc`](../../../docs/requirements/input-turn-control.md)
