# fake-tui backend

`fake-tui` 让 DSH 在**没有任何真实 IM 账号**的情况下跑起来：仓库里自带一个在本机运行的假聊天服务器和一个
终端聊天客户端，你用客户端扮演一个普通用户和 bot 聊天，dsh-imi 核心照常工作。它是 dsh-imi 的默认 backend，
用来在开发、排障和验收时联调整个系统。

## 1. 简介与能力

| 能力 | 支持情况 |
|---|---|
| 私聊 | 发给 bot 的所有非空白文本都会交给 DSH，不需要 @ |
| 群聊 | 只有真正 @ 了 bot 的消息会交给 DSH。是否 @ 以服务器解析出的 mention 列表为准，正文里出现 `@bot` 字样但服务器没有解析出 mention 的消息不算 |
| 引用 / 回复 | 回复某条消息时，被引用消息的全文会以 `> ` 引用块的形式放在正文前一并交给 DSH；只 @bot 回复、不写正文时，引用原样作为你的消息 |
| 窗口固定 | 把输出固定在某个聊天里，见下文的 `/set-window-here` |
| Markdown | 不渲染，客户端按纯文本显示；请保持核心配置 `markdown: false`（见 §7） |

不支持：图片、文件、语音等非文本消息，话题，消息编辑 / 撤回 / 表情回应，出站引用（bot 回复时不引用你的消息）。

**窗口规则**：dsh 启动后，第一条有效消息所在的聊天自动成为输出窗口；之后只有这个窗口里的消息会交给 DSH，
其它聊天里的消息被静默忽略（不回复、不提示）。要把输出换到另一个聊天，在那个聊天里发送 `/set-window-here`
（群聊里需要 @bot，私聊里直接发），bot 会回复 `[窗口] 已固定在此处。`。窗口只保存在内存里，dsh 重启后由
下一条有效消息重新固定。

## 2. 前置条件

- Node.js `^24.22.3 || >=26.13.1`。
- 已经安装 dsh 命令行（创建 profile 的脚本会执行 `dsh plugin add`）。
- dsh-imi 的**源码目录**：假聊天服务器和客户端不随 npm 包发布，只能在仓库里运行。
- 在仓库目录里安装依赖并编译。设置了 `NODE_ENV=production` 时 npm 会跳过开发依赖，而编译需要的
  TypeScript 就在开发依赖里，所以要用 `--include=dev`：

  ```sh
  npm install --include=dev
  npm run build
  ```

  `npm run build` 会把 `backends/fake-tui/` 下 `src/` 与 `app/` 里的 `.ts` 编译到 `dist/backends/fake-tui/` 下的对应位置；下文的命令运行的都是编译产物。
- 不需要任何真实 IM 账号，也不需要额外安装任何依赖。

## 3. 注册与登录

没有真实平台的注册或扫码。bot 只是假聊天服务器里的一个普通账号，用户名和密码由你自己决定，dsh 用它们登录。
**账号必须在 dsh 启动之前已经存在**：backend 只登录，不注册。创建账号有两种办法：

1. **用演示账号（推荐）**：启动服务器时加 `--seed`。数据目录里还没有账号时，服务器会创建下表中的账号和一个
   三人都在的群「研发」，并把账号密码打印在启动输出里。

   | 用户名 | 密码 | 显示名 |
   |---|---|---|
   | `alice` | `pass1234` | 爱丽丝 |
   | `bob` | `pass5678` | 鲍勃 |
   | `dshbot` | `botpass1234` | 机器人 |

2. **自己注册**：用客户端注册一个账号并进入聊天界面：

   ```sh
   node dist/backends/fake-tui/app/chat-tui/src/main.js --register --user dshbot --display 机器人 --pass botpass1234
   ```

   注册完成后按 `Ctrl+C` 退出客户端即可。

bot 的用户名和密码通过环境变量交给 dsh：`DSH_IMI_USERNAME` 和 `DSH_IMI_PASSWORD`（可以换名字，见 §4）。
密码是否正确不需要单独检查：dsh 启动后看服务器终端有没有出现 `@dshbot 已登录`（见 §5）。

## 4. 配置

profile 的 `cordis.patch.yml` 里，dsh-imi 这一项的配置示例（`backend` 必须是 `fake-tui`）：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
```

| 键 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `backend` | 必填 | — | 必须是 `fake-tui` |
| `server` | 必填 | — | 假聊天服务器的地址，`host:port`，与启动服务器时的 `--host` / `--port` 一致，通常是 `127.0.0.1:7474` |
| `usernameEnv` | 可选 | `DSH_IMI_USERNAME` | 存放 bot 用户名的环境变量名 |
| `passwordEnv` | 可选 | `DSH_IMI_PASSWORD` | 存放 bot 密码的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许驱动 bot 的用户名列表；空表示不限制 |

- 两个环境变量缺失、`server` 不是 `host:port`、用户名不是 3–20 位小写字母开头的格式时，dsh-imi 插件加载失败，
  错误信息里会写明是哪个键或哪个变量。
- `provider`、`model` 等是核心的通用配置，见项目 README。
- `setup-profile` 生成的配置里还有一行 `outboundQuote: none`。backend 已经不读这个键，留着也不影响使用。

## 5. 启动与验证

需要三个终端，都在仓库目录里执行。

```sh
# 终端 1：假聊天服务器（默认监听 127.0.0.1:7474，数据保存在 ./data）。--seed 创建演示账号和群「研发」
node dist/backends/fake-tui/app/chat-server/src/main.js --seed

# 终端 2：聊天客户端，用 alice 登录
node dist/backends/fake-tui/app/chat-tui/src/main.js --user alice --pass pass1234

# 创建 profile（一次性命令；默认配置就是 fake-tui）
node scripts/setup-profile.mjs dsh-imi-fake-tui

# 终端 3：dsh，用 dshbot 账号登录聊天服务器
DSH_IMI_USERNAME=dshbot DSH_IMI_PASSWORD=botpass1234 dsh --profile dsh-imi-fake-tui
```

服务器其它的启动参数：`--host`、`--port`、`--data <目录>`；`--help` 查看全部。

**验证已经连通**：

1. dsh 启动后，终端 1 出现 `[chat-server] @dshbot 已登录`。这一行说明 dsh 已经连上服务器并登录成功。
   如果看到的是反复出现的连接失败，检查服务器是否已启动、`server` 配置是否一致；
   如果 dsh 的日志里反复出现 `CREDENTIALS`，说明用户名或密码不对。
2. **群聊**：在终端 2 的客户端里，左侧选中「研发」，输入 `@dshbot /help` 回车。几秒内 bot 的回复出现在消息区。
3. **私聊和窗口固定**：在客户端输入 `/dm dshbot` 回车，打开与 bot 的私聊；直接发送 `/help`（私聊不需要 @），
   应收到回复；再发送 `/set-window-here`，应收到 `[窗口] 已固定在此处。`，之后的回复都出现在这个私聊里。
4. 在 dsh 里可以用 `/status` 确认会话、模型与权限。

**客户端按键**：

| 按键 | 作用 |
|---|---|
| `Tab` | 在聊天列表、消息区、输入框之间切换焦点 |
| `↑` `↓` | 移动焦点所在区域的选中项 |
| `Enter` | 焦点在聊天列表时打开选中的聊天；在输入框时发送 |
| `r` | 焦点在消息区时，引用选中的消息（再按 `Esc` 取消） |
| `Ctrl+U` | 清空输入框 |
| `Ctrl+C` | 退出客户端 |

**客户端聊天命令**（在输入框里输入）。只有下表里的命令由客户端自己处理，其它以 `/` 开头的输入都会原样发给 bot，
例如 `/help`、`/status`、`/set-window-here`：

| 命令 | 作用 |
|---|---|
| `/dm <用户名>` | 打开与某个用户的一对一私聊 |
| `/create <群名>` | 建一个群，自己首先加入 |
| `/invite <用户名>` | 把某个用户加入当前打开的群。bot 不会自己进群，要用这条命令把它拉进来 |
| `/tui-help` | 显示上面的命令和按键 |

## 6. 回复预算

假聊天服务器对发送的频率和数量**没有任何限制**，不需要控制发送节奏。只有两种情况会让回复发不出去：

- bot 没有登录（服务器没启动，或正在重连）：此时 dsh 的输出直接发送失败，dsh 日志里出现
  `发送失败：NOT_READY`，聊天里可能出现核心补发的 `[发送失败]` 提示。
- 单条消息超过 30 秒没有发完：dsh 放弃这条消息，日志里出现 `发送失败：TIMEOUT`。

服务器重启后 backend 会自动重连并重新登录（dsh 日志里先出现 `毫秒后重连`，再出现 `已登录`），但断线期间
发给 bot 的消息不会补发，需要重新发送。

## 7. Markdown 渲染

不支持。聊天客户端把消息按纯文本显示，不渲染 Markdown。请保持核心配置 `markdown: false`（默认值）：
设为 `true` 时核心输出的是 Markdown 源码，在客户端里会直接看到 `**`、`#` 这类标记。

## 8. 限制与安全注意事项

- **只在本机使用**。服务器默认只监听 `127.0.0.1`，没有访问控制，账号密码是公开的演示值。不要用 `--host`
  把它暴露到网络上的其他机器也能访问的地址。
- `allowedUsers` 为空时，任何能给 bot 发消息的人都可以驱动它，也可以用 `/set-window-here` 把输出窗口移走。
  服务器在本机时这通常没有问题；如果与他人共用机器，建议把 `allowedUsers` 设为你自己的用户名。
- 假聊天服务器重启后，已经打开的客户端会断开并退出，重新运行客户端即可；dsh 会自动重连。
- 发给 bot 的单条消息最长 4000 个 UTF-16 单元，bot 发出的更长消息会被自动拆成多条。
- 引用回复时，交给 DSH 的引用内容是被引用消息的全文，最多 4000 个单元。
- 数据保存在服务器的数据目录（默认 `./data`）里，密码以哈希形式保存；删除这个目录可以重新开始。
- 线协议（帧格式、请求、事件、错误码）的完整说明见 [设计文档 §3](docs/design/fake-tui.md)。

> 图片 / 文件：本 backend 不做媒体支持，只做合同 §16 的签名切换（入站图片 / 文件被忽略、出站媒体以占位文本发送）；媒体支持的整体设计见 [docs/design/media.md](../../docs/design/media.md)。
