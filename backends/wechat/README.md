# 微信个人号 backend（`wechat`）

> 用微信 **iLink 接口**把一个个人微信号当作 dsh-imi 的 bot：扫码登录后，你在这个微信里给 bot 发私聊，
> dsh 的回复从 bot 发回来。只支持私聊和文字。
>
> 设计与取舍见 [设计文档](docs/design/wechat.md)，平台事实与出处见[调研文档](docs/research/wechat.md)。
> 凭据的传入方式（环境变量）与重启后对离线消息的处理见
> [凭据与游标的变更设计](docs/design/wechat-env-credentials.md)。

## 1. 简介与能力

| 能力 | 支持情况 |
|---|---|
| 私聊 | ✓ 文字消息；语音取微信转写出的文字；图片、文件、视频只忽略不处理（文字加附件时取文字） |
| 群聊 | ✗ **群聊消息会被忽略**，不回复、不提示。想换窗口请私聊 bot 发 `/set-window-here` |
| 引用 | ✓ 回复某条消息时，被引用的文字以 `> ` 引用块放在正文前 |
| 窗口固定 | ✓ 第一条有效私聊自动固定；`/set-window-here` 可在任意被允许的私聊里重新固定 |
| 出站 | 纯文本，按 1800 个 UTF-16 单元分段顺序发送 |
| Markdown | 不受控：协议只有纯文本，是否渲染由微信客户端决定（见 §7） |

一个 dsh 进程只登录一个微信号、只服务一个输出窗口。

## 2. 前置条件

- Node.js >= 22（HTTP 请求用 Node 自带的 `fetch`）。
- 已按 [dsh-imi 的安装说明](../../README.md#安装) 安装 dsh-imi 并创建了 profile。
- 一个你**本人**的微信号，用来扫码登录。bot 会以「插件」会话的形式出现在这个微信里。
- 不需要额外安装依赖：扫码登录用的 `qrcode-terminal` 随 dsh-imi 一起安装。
- 一台能显示终端字符的机器来运行登录脚本（二维码直接画在终端里）。

## 3. 注册与登录

登录要做的事只有一件：运行登录脚本，用微信扫终端里的二维码。成功后脚本把凭据打印到终端（一段 JSON 和一行
`export` 命令），不写任何文件。启动 dsh 时通过环境变量 `DSH_IMI_WECHAT_CREDENTIALS` 把凭据交给 backend。

### 3.1 登录步骤

1. 在 **dsh-imi 的包目录**里运行登录脚本：

   ```sh
   node backends/wechat/login/login.js
   ```

   包目录的位置：从源码安装时就是仓库根目录；用 npm 安装时默认是
   `~/.dsh/profiles/<profile>/node_modules/@deepseek-harness-imi/dsh-imi`
   （设置了 `DSH_HOME` 时以 `$DSH_HOME/profiles/<profile>/` 开头）。

   可选参数：

   ```text
   --timeout <seconds>   整个登录过程的时限，默认 300 秒；0 表示不限时
   --help                查看帮助
   ```

2. 终端会出现一个二维码。用**你本人的微信**扫它（bot 的所有者必须是扫码的人；为他人绑定需要实名授权，
   本脚本不支持）。
3. 在手机上确认登录。**手机可能显示一串数字 PIN 并要求输入**：这时终端会提示
   `请输入 PIN:`，把手机上的数字原样输入后回车。
4. 二维码过期或 PIN 输错次数过多时，脚本会自动换一个新的二维码再画一次，最多换 3 次。
5. 看到下面这样的输出就是成功了：

   ```text

   登录成功。所有者的 user id：xxxxxxxx@im.wechat
   下面两行是凭据：第 1 行是 JSON，第 2 行可以直接粘贴到终端里执行，然后启动 dsh。
   {"bot_token":"…","ilink_bot_id":"…@im.bot","ilink_user_id":"xxxxxxxx@im.wechat","baseurl":"https://ilinkai.weixin.qq.com/"}

   export DSH_IMI_WECHAT_CREDENTIALS='{"bot_token":"…","ilink_bot_id":"…@im.bot","ilink_user_id":"xxxxxxxx@im.wechat","baseurl":"https://ilinkai.weixin.qq.com/"}'

   注意：凭据等同于账号密钥，不要发给别人，注意不要把它留在 shell 的历史记录里。
   allowedUsers 留空时只有这个微信号可以使用 bot；要明确写出时：allowedUsers: ['xxxxxxxx@im.wechat']
   ```

   请记下这个 user id：把它填进 `allowedUsers` 可以明确限定谁能使用 bot（见 §4）。

6. 如果脚本提示「该微信账号已经绑定过，微信不再签发新的凭据」并以退出码 1 结束：上一次登录得到的凭据还能用就
   继续用；不能用了，按 §3.3 第 3 步先在微信侧解除绑定，再重新运行脚本。

### 3.2 把凭据用于启动 dsh

凭据只通过环境变量 `DSH_IMI_WECHAT_CREDENTIALS` 传入，内容就是上面那段 JSON。profile 的 YAML 里不需要写凭据，
backend 也不读、不写任何凭据文件。两种用法：

- **只对这一次启动生效**（推荐）：把 JSON 放进启动命令：

  ```sh
  DSH_IMI_WECHAT_CREDENTIALS='{"bot_token":"…","ilink_bot_id":"…","ilink_user_id":"…","baseurl":"…"}' dsh --profile <name>
  ```

- **在当前终端里一直有效**：粘贴执行脚本输出的 `export` 行，之后在这个终端里直接 `dsh --profile <name>`；
  要换账号时，重新执行另一条 `export` 行。

**凭据等同于账号密钥**：JSON 行和 `export` 行里都有 `bot_token`，不要发给别人，也不要提交到代码仓库；
终端的回滚记录和 shell 的历史记录都可能留下它。粘贴执行 `export` 行之后，请按你所用 shell 的办法把这条命令
从历史记录里删掉（例如 bash 里用 `history -d <编号>`），或者先关闭命令历史再执行。

### 3.3 凭据失效时怎样恢复

微信可能让登录状态失效（接口返回 `-14`）。这时 bot 不再收发，日志里会出现一条包含 `-14` 的警告，或者
dsh 启动时直接提示凭据无效。按下面的顺序处理：

1. **先重启 dsh**：带上环境变量执行 `dsh --profile <name>`。`-14` 可能只是暂时失效，重启时 backend 会重新检查凭据。
2. 重启后仍然提示无效，再**重新扫码登录**：重新运行 `node backends/wechat/login/login.js`，用它新输出的凭据
   替换环境变量（写在了启动脚本或服务配置里的，改那里），然后重启 dsh。
3. 重新扫码时，如果脚本提示「该微信账号已经绑定过，微信不再签发新的凭据」，需要先在微信里解除这个 bot 的
   绑定再扫码。据用户报告，入口在微信的「设置 → 插件」里；这个入口没有得到官方确认。
4. 如果启动日志里出现过 `notifystart 失败`，之后却长时间收不到消息，也重启 dsh。

## 4. 配置

在 profile 的 `cordis.patch.yml` 里，把 `backend` 改成 `wechat`，再按需填写下面的键：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: wechat
    # wechat backend 专有配置
    allowedUsers: []
    # 通用配置（由核心读取）
    provider: deepseek-official
    model: deepseek-flash
    markdown: false
```

| 键 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `allowedUsers` | 可选 | `[]` | 允许使用 bot 的微信 user id 列表。**留空时只有扫码登录的那个人可以使用**，不是「不限制」 |

- 要让别的微信号也能使用 bot：让对方先给 bot 发一条消息，日志里会出现
  `ignored message from user <id>: not in allowedUsers`，把这个 id 加进 `allowedUsers` 后重启。
- `markdown` 保持 `false`（原因见 §7）。其余通用键（`provider`、`model`、`outputIntervalSec` 等）见
  [dsh-imi 的配置说明](../../README.md#配置)。
- 凭据只从环境变量 `DSH_IMI_WECHAT_CREDENTIALS` 读取（§3.2）；没有设置或内容无效时 dsh-imi 加载失败，
  日志会提示先运行登录脚本。

## 5. 启动与验证

1. 按登录脚本的输出设置环境变量（§3.2）。
2. 启动：`DSH_IMI_WECHAT_CREDENTIALS=… dsh --profile <name>`（已经 `export` 过时直接 `dsh --profile <name>`）。
3. 在微信里给 bot 发一条私聊消息，例如「你好」。然后检查：
   - 日志里出现 `[dsh-imi:backend:wechat] accepted message from user <id>`，说明消息已经收到并交给 dsh；
     这也是查看自己 user id 的办法。
   - 几秒后 bot 回复，说明整条链路正常。
4. 如果发了消息没有任何反应：先看日志有没有 `-14`（按 §3.3 处理）；再看是否有
   `ignored message from user …`（把你加入 `allowedUsers`）；都没有时，确认你发的是**私聊**而不是群聊。
5. dsh 没有运行时发给 bot 的消息不会在启动后补处理（见 §8）；启动之后请重新发送。

## 6. 回复预算

微信限制 bot 对一条用户消息能回复多少条。**每条用户消息之后最多回复 10 条**（这是社区实测的数字，
微信没有公开官方值；也有人在第 6 条就被拒绝的记录），之后微信会悄悄拒绝发送，直到你再发一条消息。

dsh-imi 对此的处理：

- 每条消息之后的第 11 条起不再尝试发送，所以你看到回复中断、没有下文时，**再发一条消息**（例如
  「继续」）即可恢复；恢复时 bot 会先发一条说明，告诉你上一轮有回复没能发出，再回答这条新消息。
- dsh-imi 自己发出的消息同样占名额：执行 `/set-window-here` 后收到的回执，以及恢复时先发的那条说明。
- 长时间没有发消息后，bot 的主动通知（后台任务的结果等）可能被微信拒绝，这条通知不会送达；
  你下一次发消息时会看到上述说明。
- 一个回合里的每条气泡都占一个名额，工具调用的卡片也算。想减少气泡数量，可以在聊天里用
  `/output-interval 2` 合并输出、用 `/show-tools` 减少工具卡。
- 这个额度无法自行提升；靠定时发消息「续期」没有用。

## 7. Markdown 渲染

**协议只有纯文本**，没有 Markdown 模式。微信客户端可能会自行把一部分 Markdown（粗体、列表、代码块、
表格等）渲染出来，但这不是协议保证的，不同版本的微信表现不同。

- 请**保持核心配置 `markdown: false`**（默认值）。设为 `true` 只是让 dsh-imi 输出 Markdown 源文，
  显示效果取决于你的微信版本，不保证更好。
- 无论 `markdown` 是什么，backend 发出的文字里半角 `<` 都会被改写成全角 `＜`。原因是微信可能把 `<`
  当作标签的开头，把它后面的整行内容吞掉；改写是有损的，代码里的 `<` 也会变成 `＜`，但比整行消失要好。
- 长回复会拆成多条气泡，一条代码块可能被拆在两条气泡之间。

## 8. 限制与安全注意事项

**平台风险**

- **这个接口没有腾讯公开发布的开发者文档。** dsh-imi 对它的全部认识来自开源实现和用户实测：字段、
  额度、时效都可能不经通知地变化，变化后可能需要升级 dsh-imi。单条消息的长度上限也没有官方数字，
  dsh-imi 按 1800 个 UTF-16 单元分段。
- 微信有风控：有用户遇到接口返回成功但消息没有送达的情况，dsh-imi 无法检测。
- 把个人微信号用作 bot 是否违反微信的使用规则，没有官方说明；绑定要求的实名、PIN 等流程也在变化。
  是否使用请自行评估。
- 有用户报告凭据丢失后无法重新扫码绑定（见 §3.3），请保管好登录脚本输出的凭据。

**使用限制**

- **不要用同一份凭据同时运行两个 dsh 进程。** 两个进程会各自收取消息，同一条消息可能被处理两次，
  回复名额也被两边分摊。
- 只支持私聊；群聊消息会被忽略。图片、文件、视频不会送给 dsh；语音依赖微信的转写结果，没有转写
  文字的语音等同于没有内容。
- `allowedUsers` 留空时只有扫码登录的那个人可以使用 bot；`/set-window-here` 同样只对名单里的人生效。
- 固定窗口之外的私聊不会收到任何回复或提示。
- **dsh 不在线时收到的消息不会得到回复，需要重发。** 重启后 backend 从头开始拉取，微信会把离线期间积压的消息
  一起返回；backend 按消息的创建时间丢弃启动前到达的消息，只处理启动之后到达的。判断时留了 60 秒的容差
  （为了容忍本机与微信服务器的时钟偏差），所以**启动前 60 秒内到达的消息也会被处理**。重启后窗口回到未固定
  状态，下一条有效消息决定窗口位置。
- **多个账号**：每个微信号各运行一次登录脚本，用各自得到的 `DSH_IMI_WECHAT_CREDENTIALS` 值各启动一个 dsh 进程；
  这些进程可以共用同一个 profile。

**安全**

- 凭据就是环境变量 `DSH_IMI_WECHAT_CREDENTIALS` 的值，里面有 `bot_token`，等同于账号密钥：不要发给别人，
  注意不要把 `export` 命令留在 shell 的历史记录里（§3.2）。环境变量会被 dsh 启动的子进程（包括 agent 执行的
  命令）继承。
- 日志不会打印 token，也不会打印消息正文。
