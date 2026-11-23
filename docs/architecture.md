# 架构

> 设计原则：dsh-imi 只做界面。bash/文件/job/goal/子 agent/skills 由 DSH 官方 host 包实现；
> 模型/effort/压缩/goal/plan/permission/会话由宿主服务与命令实现。桥接层只负责消息注入、
> 命令路由、窗口会话状态、审批/问答回填和输出分段，不重写任何 agent 能力。

`dsh-imi` 由两块互相独立的部分组成：一个**聊天服务**（它不知道 DSH 的存在），和一个
**DSH Host 插件**（它不知道具体聊天平台的协议，只依赖渠道适配器）。

```text
TUI 客户端 ──┐
             ├── TCP / NDJSON ── chat-server ── 群、私聊、消息、账号、历史
其他客户端 ──┘                             │
                                           │ 机器人账号登录 + 入站事件
                                           ▼
                                  dsh-im-tui（Host 插件）
                                     ├─ 单窗口：一个账号一个活动会话
                                     ├─ 输入合流 / 输出点（不暴露给模型）
                                     ├─ 命令层（/new /resume /exit …）
                                     ├─ 审批 / ask_user 桥
                                     └─ DSH 宿主服务
                                          ├─ ctx.agents.create/resume/get/dispose
                                          ├─ ctx.commands.execute
                                          ├─ ctx.sessionQuery
                                          ├─ ctx.workingDirectory
                                          └─ ctx.permissionPresets
```

## 分层

| 层 | 位置 | 职责 |
|---|---|---|
| 协议 | `packages/protocol` | NDJSON 帧、@ 解析、限额、错误码；客户端、服务端、插件共用 |
| 聊天服务 | `apps/chat-server` | 账号（scrypt）、群组、私聊、消息、@、引用、JSONL 持久化 |
| TUI 客户端 | `apps/chat-tui` | 登录、群列表、私聊列表、消息流、输入、@ 补全、引用回复、滚动 |
| 桥接引擎 | `packages/dsh-im-tui/src/index.mjs` | 单窗口会话、输入合流、输出点、命令、审批/问答、分段 |
| 渠道适配 | `packages/dsh-im-tui/src/adapters` | `ChannelAdapter` 合同 + `tui-chat` 实现 |
| Profile | `profiles/bot` | `dsh-base + dsh-im-tui` 的无界面常驻 profile 模板 |

## 消息流

### 入站

```text
私聊 / 群 @ / 群回复 → chat-server 事件
      → dsh-im-tui 判断 addressed 并更新输出点
      → 若有待处理审批/问答：作为回答消费
      → 是 / 开头：窗口命令
      → 否则：ensure 活动会话 → agent.followup({ id, content: [纯文本], source })
```

送给模型的只有消息正文，不带群名、私聊标记、发送者或引用块；模型不感知聊天来源。
每个用户消息都带一个 `id`（`randomUUID()`）；缺少 `id` 会导致恢复后的会话校验失败。

### 出站

```text
agent 提交 assistant/message
      → ctx.on('session/event')
      → 只接受当前活动会话的事件
      → chunkText(3500) → 当前输出点（群或私聊）
      → 回包带上该输出点最近一条入站消息的 replyTo
```

工具调用进度只在 `showToolCalls: true` 时发送；`turn/end` 为错误时把错误文本发到当前输出点。

### 聊天模式

- **群聊**：至少 2 名成员；`@username` 由服务端解析成成员 id；支持引用回复。
- **私聊**：固定两个账号；不解析 `@`，每条消息带唯一的 `recipientId`；支持引用回复。
- 两者都会进入桥接：私聊消息、群里 `@` 机器人、群里回复机器人的消息都算输入，并会移动输出点。
- 输出点：最后一个 `@`/回复机器人的群，或最后一个私聊机器人的人。
  输出点由插件维护，模型无法选择。
- 群聊用 `message.new` 广播；私聊用 `dm.message` 分别推给两个参与者
  （`conversation.peer` 按接收者视角生成）。

## 窗口状态

一个 bot 账号是一个窗口，最多一个活动会话。状态文件：
`<stateDir>/windows/<username>.json`。

```json
{
  "version": 2,
  "sessionId": "im-<uuid>",
  "source": { "kind": "group", "groupId": "…", "name": "研发" },
  "cwd": "/path/to/workspace",
  "provider": "…",
  "model": "…",
  "reasoningEffort": "high",
  "permissionPreset": "workspace-write",
  "updatedAt": "…"
}
```

- 启动时若 `sessionId` 存在，尝试 `ctx.agents.resume({ resumeSessionId, agentOptions, setup })`；
  失败则窗口处于“无活动会话”，等 `/new` 或 `/resume`。
- `/new` 创建新会话并 dispose 旧会话；`/resume <序号|id>` 恢复已有会话并 dispose 旧会话；
  `/exit` dispose 当前会话但保留窗口。三者都串行执行。
- 切换不保留后台会话，也没有单独的忙时策略；`dispose()` 自己停止 loop。
- 会话独占：进程内 `sessionId -> window` 归属表 + `ctx.agents.get()` 检查；跨进程由 DSH 的
  JSONL 写租约拒绝第二个写者（`SessionAlreadyOwnedError`）。
- `agentOptions` 在 resume 时补齐，避免“会话没有 provider/model”的恢复失败。

## 命令层

窗口级：`/help /new /resume <序号|id> /exit /sessions /status /whoami`。
会话级：`/workspace /model /reasoning /permission /stop`。

宿主命令直接透传：`ctx.commands.execute(agent, line, [], signal)`，目前覆盖
`/goal`、`/plan`、`/compact`，行为与 TUI 完全一致。这样插件不需要重新实现宿主命令。

## 审批与问答

两类交互都注册在**该 agent 的 scoped context** 上：

- `approval/request` → 发 `[审批] 工具：… 原因：…`，等待「允许/拒绝」→ 返回
  `allowed-once` / `rejected` / `cancelled`。
- `user-questions/request` → 逐题发选项，按序号/标签解析 → 返回 `{ answers }`。

提示发到**当前输出点**，不按来源/会话路由；单窗口一次只处理一个交互（队列），
超时按取消/跳过；`/cancel` 可取消当前交互。群里回答需要 `@` 机器人或回复提示消息。
若 agent 未处于打开回合，DSH 自身的审批服务会失败关闭（`unavailable`）。

## 渠道适配

桥接引擎只依赖下面这个接口；换平台时写一个 `src/adapters/<name>.mjs` 并注册：

```ts
interface ChannelAdapter {
  id: string
  capabilities: { threads, edit, reply, mentions, maxTextLength }
  start(): void
  stop(): void
  on(event: 'ready' | 'message' | 'dm-message' | 'close', handler): void
  listGroups(): Promise<Group[]>
  joinGroup(groupId): Promise<Group>
  sendMessage(groupId, text, replyTo?): Promise<Message>
  sendDirect(conversationId, text, replyTo?): Promise<Message>
}
```

群 id / 私聊 conversation id 都是渠道不透明字符串；窗口状态、命令、审批、分段都与平台无关。
私聊入站通过 `dm-message({ conversation, message })`，出站通过 `sendDirect()`。

## 安全边界

- 聊天服务只监听本机回环（默认 `127.0.0.1:7474`）；远程使用应部署在可达的公网服务上，
  bot 只发起出站连接，不需要反代或端口映射。
- `allowedUsers` 为空表示不限制；生产环境应填用户名白名单。
- 私聊只有两个参与者能读/写；群聊只有成员能读/写，邀请人必须是群成员。
- 审批策略来自 DSH profile：`workspace-write` 会要求聊天内批准；`danger-full-access` 不询问。
- 机器人密码只从配置或 `passwordEnv` 读取，不写入窗口状态文件。
