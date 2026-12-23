# Telegram backend

> `telegram` 让 dsh-imi 通过一个 Telegram 机器人收发消息。它只负责连接、收消息、`@` 判定、
> 引用拼装、窗口固定（`/set-window-here`）、分段和发送；会话、命令、审批、preset 由 dsh-imi 核心
> 负责。设计见 [`docs/design/telegram.md`](docs/design/telegram.md)，平台事实见
> [`docs/research/telegram.md`](docs/research/telegram.md)。

## 1. 简介与能力

- **私聊**：你发给机器人的每条文字消息都会交给 dsh-imi。
- **群聊**（普通群与超级群）：只有“点到机器人”的消息才会被处理——文字里 `@机器人`、
  `/命令@机器人`，或者回复机器人发过的消息。隐私模式可以保持默认开启。
- **图片与文件**：发给机器人的照片、图片文件（PNG / JPEG / WebP / GIF）和任意文件会和文字一起交给模型；
  媒体消息的说明文字就是正文；相册按多条消息处理，每张图各是一次输入。模型回复里的图片和它交付的文件
  会真的发到聊天里（第 8 节列出大小上限）。
- **引用**：你回复某条消息时，被回复的文字（以及它带的图片 / 文件）会作为引用交给模型，文字以 `> ` 引用块的形式
  放在正文前面；只 @机器人 回复、不写正文时，引用原样作为你的消息。
- **话题**：开启了话题的超级群（forum）里，每个话题是一个独立的窗口；机器人私聊里开启的话题同理。
- **窗口固定**：启动后第一条有效消息所在的聊天（含话题）自动成为输出窗口；之后在任意聊天发送
  `/set-window-here` 可以把窗口换到那里（群里用 `/set-window-here@机器人用户名`，或回复机器人的消息）。
- **出站**：文字按平台上限自动分段、顺序发送；图片与文件流式上传、各成一条消息，紧跟在图片 / 文件后面的那段文字（不超过 1024 字符）
  会作为它的说明一起发；可选让回复引用你最后一条消息。

不支持：语音、视频、视频消息、动图、音频、贴纸的收发（带说明文字的只取说明文字），按钮与回调、消息编辑与撤回、频道、
Markdown 渲染（见第 7 节）、自建 Bot API 服务器地址。

## 2. 前置条件

- Node.js `^24.22.3 || >=26.13.1`，已安装 DeepSeek Harness（`dsh` 在 `PATH` 中）。
- 不需要安装任何额外的依赖或 Telegram SDK：backend 用 Node 自带的 `fetch` 直接调用 Bot API。
- 运行环境要能访问 `https://api.telegram.org/`。需要走代理时，由运行环境提供：Node 24 起可以
  设置 `NODE_USE_ENV_PROXY=1` 和 `HTTPS_PROXY`（以及可选的 `NO_PROXY`）让全局 `fetch` 走代理；
  更早的 Node 版本没有内建代理支持。

## 3. 注册与登录

Telegram 机器人不需要扫码，也没有账号密码：BotFather 发放的 **Bot Token** 就是全部凭据。

1. 在 Telegram 里搜索 **@BotFather**，发送 `/newbot`。
2. 按提示填写机器人的**显示名**（随时可改）和**用户名**（必须以 `bot` 结尾，创建后不可更改，
   例如 `dsh_imi_bot`）。
3. BotFather 会回复一个形如 `110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw` 的 token。
   它等同于密码：不要发到聊天里、不要写进 YAML、不要提交到仓库。
4. 把 token 放进环境变量（第 4 节的配置默认读取这个名字）：

   ```sh
   export DSH_IMI_TELEGRAM_BOT_TOKEN='110201543:AAH...'
   ```

5. 在 Telegram 里打开与机器人的私聊，点“开始”或发一条消息。机器人不能主动找用户开聊，
   你必须先开口。
6. 要在群里使用：把机器人加进群，之后用 `@机器人用户名`、`/命令@机器人用户名`，或回复机器人的
   消息来与它对话。BotFather 的隐私模式（`/setprivacy`）保持默认即可——本 backend 只响应点到的
   消息，不需要关闭隐私模式。

token 丢失或怀疑泄露时，在 BotFather 里用 `/token` 重新生成，然后更新环境变量并重启。
本 backend 没有登录脚本：启动时会用 token 调用 Bot API 的 `getMe`，token 无效时插件直接加载失败
并说明原因。

## 4. 配置

在 profile 的 `cordis.patch.yml` 里把 `backend` 设为 `telegram`，并按需填写下面的键：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: telegram
    # Telegram backend 专用配置
    botTokenEnv: DSH_IMI_TELEGRAM_BOT_TOKEN
    allowedUsers: []
    outboundQuote: none
    # 通用配置（由核心读取）
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    markdown: false
    outputIntervalSec: 0
```

| 键 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `backend` | 必填 | — | 固定为 `telegram` |
| `botTokenEnv` | 可选 | `DSH_IMI_TELEGRAM_BOT_TOKEN` | 存放 Bot Token 的环境变量名。token 只从环境变量读取，不接受写进 YAML |
| `allowedUsers` | 可选 | `[]` | 允许使用的 Telegram 数字 user id，写成数字或带引号的字符串都可以，例如 `[123456789, '987654321']`；空表示不限制 |
| `outboundQuote` | 可选 | `none` | `none`：回复不引用任何消息；`last-input`：每条回复的第一段引用你最后一条消息 |

- **关于 `allowedUsers`**：Telegram 的用户名是可选的、可以随时更改，所以白名单按稳定的数字 user id
  匹配，而不是用户名。查自己的 id：先不设白名单启动，给机器人发一条消息，日志里会出现
  `accepted private message from user <id>`，其中的数字就是你的 id。
- 以群管理员身份匿名发送、或以频道身份发送的消息无法归属到某个用户，设置了 `allowedUsers`
  时一律忽略。
- **安全提醒**：`allowedUsers` 为空时，任何能给机器人发消息的人（包括群里的任何成员）都可以使用
  它，也都可以用 `/set-window-here` 把输出窗口换到自己的聊天。建议始终设置白名单。
- 类型不对的键会让插件加载失败，错误信息里会给出键名；不认识的键会被忽略。

## 5. 启动与验证

```sh
export DSH_IMI_TELEGRAM_BOT_TOKEN='...'
dsh --profile <profile-name>
```

1. 启动后日志里出现 `[dsh-imi:backend:telegram] connected as @<机器人用户名>`，说明 token 有效、
   已经连上 Telegram。
2. 给机器人发一条私聊消息。日志出现 `accepted private message from user <id>` 说明消息已经收到，
   收到回复说明整条链路正常。
3. 可以发 `/status` 确认会话、模型与权限。

启动失败时看日志：`missing or malformed bot token` 表示环境变量没有设置或格式不对；
`Telegram rejected the bot token` 表示 token 已失效，需要重新生成；`polling failed ... retrying`
表示暂时连不上 Telegram 或有其它轮询错误，backend 会自动重试。

## 6. 回复预算

Telegram 按**聊天**计算额度，不区分“回复你”还是“主动发送”：官方建议单个聊天不超过
**1 条/秒**（允许短时突发，超出会返回 429），群聊另有限制**每分钟 20 条**。超出时 Bot API 返回
429 并附带需要等待的秒数 `retry_after`。

本 backend 的处理：

- **群聊**：每个群每分钟最多主动发送 **15 条**新消息（固定回执也计入），低于平台的 20 条。
  额度用完时后续消息会等待，等到额度就继续发。
- **私聊**：不做主动节流，遇到 429 时按 `retry_after` 加 1 秒等待后重发。
- 每条逻辑消息（一次回复）最多用 **60 秒**完成全部发送，每带一个图片 / 文件再加 60 秒；超时或其它发送失败会返回失败，
  核心会补发 `[发送失败] 消息未送达。`。
- 由此带来的限制：群聊里一条超过 **15 段**（每段 4000 字符）的纯文字回复，第 16 段起发不出去（带图片 / 文件的回复预算更长，会等槽位再发）。

建议：多工具调用的回合会产生很多条消息，在群里容易撞到额度，可以用 `/show-tools` 减少气泡数，
或用 `/output-interval <秒>` 把输出聚合后再发。

## 7. Markdown 渲染

本 backend **不渲染 Markdown**。Telegram 默认把消息当纯文本显示，本 backend 不开启任何格式解析
（不设置 `parse_mode`，也不使用 Rich Messages），核心的 `markdown` 配置对 Telegram 没有作用。

请保持 `markdown: false`（默认值）。设为 `true` 只会让核心输出 Markdown 风格的文本，而 Telegram
会把 `**粗体**`、`# 标题`、代码围栏这些符号原样显示出来；这不会导致发送失败。

## 8. 限制与安全注意事项

- **图片与文件的大小上限**：Telegram 机器人只能下载 **20 MB** 以内的文件，更大的图片 / 文件会以一行文字占位交给模型
  （`[图片: 平台不支持下载]` / `[文件 <文件名>: 平台不支持下载]`）。出站图片最多 **10 MB**、文件最多 **50 MB**，超限或 Telegram 拒绝（例如不是有效图片）
  时在聊天里留一行 `[图片 未发送]` / `[文件 <文件名> 未发送]`，其余内容照常发送，原因只在日志里。
- **相册按多条消息处理**：一次发多张图不会被合并成一条输入，而是每张图（带说明的那张连同说明）各是一次输入。
- **不收发的媒体**：语音、视频、视频消息、动图、音频、贴纸不会交给模型；带说明文字的只取说明文字，没有说明的整条忽略。
- **图片的说明文字也是纯文本**：不渲染 Markdown，见第 7 节。
- **离线期间的消息需要重发**：进程不在线时收到的消息不会在重启后补处理。启动时会跳过积压的
  更新，只处理之后到达的消息。
- **窗口不持久化**：重启后回到未固定状态，下一条有效消息会重新固定窗口。
- **群里只响应点到的消息**：没有 `@机器人`、不是 `/命令@机器人`、也不是回复机器人的群消息会被
  忽略。正文里出现 `@机器人用户名` 字样但 Telegram 没有把它识别为提及的，同样不算。
- **一个进程一个机器人**：同一个 token 同时只能有一个进程在轮询；如果日志里出现
  `polling failed` 且包含 `HTTP 409`，说明有另一个进程在用同一个 token，或者这个机器人设置了 webhook
  （长轮询与 webhook 互斥，需要先删除 webhook）。
- **不要泄露 token**：token 出现在请求地址里，本 backend 的日志和错误信息不会打印它；也请不要把
  token 写进配置文件或贴到聊天里。
- **单条消息上限 4096 个字符**：更长的回复会被自动拆成多条，按顺序发送，内容不会丢失。
- **不渲染 Markdown**：见第 7 节。
- **代理**：见第 2 节；本 backend 不提供自建 Bot API 服务器地址的配置。

> 图片 / 文件功能随包含媒体支持的 backend 版本提供（设计见 [docs/design/media.md](../../docs/design/media.md) 与
> [`docs/design/telegram.md` §11](docs/design/telegram.md)，合同见 [backend-contract §16](../../docs/design/backend-contract.md)）；
> 之前的版本对带说明文字的媒体消息只取说明文字。
