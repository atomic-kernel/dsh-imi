# fake-tui backend

> `fake-tui` 是 dsh-imi 的一个 backend 实现：本地 fake chat server + 零依赖 TUI 客户端，
> 用于开发和验证协议。它不是真实 IM，也不进入生产链路。

## 选择与 profile

- backend 短名：`fake-tui`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
dsh plugin --profile dsh-imi-fake-tui add <dsh-imi源码目录>
dsh --profile dsh-imi-fake-tui
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: fake-tui` 和下面的配置。
同一个 profile 可以用不同环境变量跑多个 bot 进程。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    # fake-tui 后端独有配置
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    outboundQuote: none
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
```

- `server`：fake chat server 地址。
- `usernameEnv` / `passwordEnv`：bot 登录用户名/密码的环境变量名。
- `allowedUsers`：允许驱动 bot 的用户名；空数组 = 不限制。
- `outboundQuote`：`none`（默认，出站不引用）或 `last-input`（所有出站气泡引用**当前输出点**的最后一条有效输入）。
- `provider` / `model` / `permissionPreset` 等是通用配置，语义见
  [命令与配置](../../../docs/requirements/commands-and-config.md) 和
  [backend 合同](../../../docs/design/backend-contract.md)。

## 启动本地聊天环境

```sh
# 1) fake chat server（默认 127.0.0.1:7474，数据写到 ./data）
node backends/fake-tui/app/chat-server/src/main.mjs --port 7474 --data ./data

# 2) 两个 TUI 客户端各开一个账号（第一次用 --register）
node backends/fake-tui/app/chat-tui/src/main.mjs --server 127.0.0.1:7474 --register \
  --user alice --display 爱丽丝 --pass pass1234
node backends/fake-tui/app/chat-tui/src/main.mjs --server 127.0.0.1:7474 --register \
  --user bob --display 鲍勃 --pass pass5678

# 3) 演示数据（含机器人账号 dshbot 和一个群）
node backends/fake-tui/app/scripts/seed-demo.mjs 127.0.0.1:7474
```

TUI 按键：`Tab` 切焦点、`↑↓` 选择、`Enter` 发送/打开、`r` 回复、`Esc` 取消、
`Ctrl+U` 清空输入、`Ctrl+C` 退出。

TUI 聊天命令：

```text
/dm <用户名>      打开一对一私聊（私聊不支持 @）
/dms              刷新私聊列表
/create <群名>    建群；用 /invite <用户名> 拉到 2 人后才能发群消息
/invite <用户名>  邀请成员加入当前群
```

私聊和群聊都支持引用回复（在消息区按 `r`）。

## 启动 bot

```sh
export DSH_IMI_USERNAME=dshbot
export DSH_IMI_PASSWORD='botpass1234'
dsh --profile dsh-imi-fake-tui
```

多个 bot 进程可以共用同一个 profile，只要环境变量不同：

```sh
DSH_IMI_USERNAME=dshbot_a DSH_IMI_PASSWORD='...' dsh --profile dsh-imi-fake-tui
DSH_IMI_USERNAME=dshbot_b DSH_IMI_PASSWORD='...' dsh --profile dsh-imi-fake-tui
```

## 行为

- **群聊输入**：只放行真正 `@bot` 的消息；只引用/回复 bot 但不 `@` 的消息不算输入。
- **私聊输入**：对端发给 bot 的所有消息。
- **窗口固定（`/set-window-here`）**：唯一由 backend 处理的命令（core 不感知）。启动后
  首条有效输入把所在聊天固定为窗口；之后其它聊天的普通消息被静默忽略（不回复、
  不提示），只有 `/set-window-here` 能切换窗口并回一条 `[窗口] 已固定在此处。`。
  命令识别：剔 `@bot` 后正文（引用拼装之前、去首尾空白后）恰好是命令；引用回复的
  正文恰为命令也算；带参数、换行、手打 `>` 行、大小写不同都不算命令。固定不持久化，
  重启后回到未固定态。详见 backend 合同 §15。
- **引用拼装**：引用回复会变成以 `> ` 开头的引用块 + 正文；普通消息原样交给 agent。
  只有待处理审批/问卷消费输入时，核心才去掉开头连续的 `> ` 行再解析答案。
- **输出点**：固定窗口（不再是「最后一个有效输入点」）。send 的 target 在派发同步段
  快照，切换窗口的瞬间在途消息仍送达旧窗口。core 串行调用 `send`（上次 settle 后才
  发起下次）；固定回执与 send 走同一条内部出站串行链（两者都有限时间），不会并发
  调用平台。
- **出站引用**：由 `outboundQuote` 控制，默认 `none`；`last-input` 引用固定窗口内
  最后一条进入核心的有效输入（不是任意最后收到的消息）；固定回执自身可引用命令
  消息。
- **过滤**：bot 自己、系统事件、纯附件、剔除 `@bot` 后为空的消息都不进核心；
  文字+附件只送文字。fake-tui 协议只有文本消息，没有附件/系统消息/表情消息事件；
  对应的附件/系统消息过滤是防御性检查（空正文/非消息事件），验收按 N/A 处理。
- **`allowedUsers`**：非空时按用户名白名单过滤。
- **bot 入群**：fake-tui backend 不会自动拉群；bot 必须是群成员，先用 `/invite` 或
  `groups.join` 加入。
- **限制**：没有线程、图片/文件、富文本；fake chat server 是开发用壳。
- **协议范围**：server 只实现 `protocol.md` 文档化的请求；未知请求返回 `BAD_REQUEST`
  （不提供旧实现的 `ping`/`server.info`）。

## 验证

用另一个账号在群里发：

```text
@dshbot /help
@dshbot 用 bash 执行 echo hello，只回复输出   # 第一条会创建会话的输入自动建会话并固定窗口
@dshbot /new /path/to/project              # 在指定路径准备下一次会话
@dshbot /resume <会话id|序号>
@dshbot /goal 在 /tmp/done.txt 写入 done，然后完成这个 goal
/set-window-here                           # 在哪个聊天发送就把窗口固定到哪里
```

- 群里只引用/回复 bot 但不 `@`，预期没有响应。
- 在另一个聊天（未固定的）发普通消息，预期被静默忽略；发 `/set-window-here`
  可把窗口切过去（无需 `@`，私聊直接发即可）。
- `/status` 在无会话时显示“下一条会创建会话的输入将在 <cwd> 新建会话”。
- fake chat server 重启后 token 失效，backend 负责自动重连并重新登录。

## 测试

```sh
node --test backends/fake-tui/tests/*.test.mjs
```

测试使用 `127.0.0.1:0`（临时端口）和临时 dataDir；每个 server/client 在测试结束前关闭，
timer 会清理，不需要真实 HOME 或 7474 端口。

## 相关文档

- [backend 合同](../../../docs/design/backend-contract.md)：backend 的通用接口、过滤、引用、输出点和发送语义。
- [架构与设计原则](../../../docs/design/architecture.md)：定位、边界、窗口模型。
- [需求索引](../../../docs/requirements/README.md)：窗口/会话、输入/插话/`/esc`、审批/问卷、命令、输出。
- [协议](protocol.md)：fake chat server/TUI 的 NDJSON 协议。
