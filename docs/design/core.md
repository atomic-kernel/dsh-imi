# dsh-imi

DSH Host 插件：把一个 IM bot 账号变成一个**单窗口**，接进 DeepSeek Harness 的 agent。

> 一个 dsh 进程 = 一个 bot 账号 = 一个窗口 = 一个 backend 实例。私聊 bot 或群里真正 `@` bot
> 的消息进入同一个窗口；模型只看到纯文本，不知道消息来自哪个群/私聊。输出发给最后一个
> 有效输入点，由 backend 维护。

## 架构

```text
backend 实现（选中一个）
  ├─ imi_backend_start / imi_backend_stop
  ├─ imi_backend_send(text)      core -> backend，一次一个逻辑消息
  └─ 渠道运行态：连接、过滤、引用、输出点、分段、发送队列
          │
          │ imi_core_input(text)  backend -> core，一次一条有效气泡
          ▼
桥接核心（src/）
  ├─ 单窗口 / 窗口设置 / 偏好
  ├─ 命令 / 审批 / 问答 / 进度
  └─ DSH Host API
```

- 完整 backend 合同见 [backend 合同](backend-contract.md)。
- 换平台 = 增加一个 backend 实现，导出三个函数并调用 `imi_core_input(text)`。
- dsh-imi 源码包含多个 backend 实现；每个 `dsh plugin add <profile-name> <dsh-imi源码目录>`
  创建完整、内容相同的 profile，YAML 的 `backend` 短名只实例化一个。
- `imi_backend_start` / `imi_backend_stop` 只在插件/窗口启动、退出时各调用一次；运行中只重复
  调用 `imi_backend_send` 和 `imi_core_input`。

## 配置

一份 profile 可以被多个 bot 进程复用；不同 backend 用不同 profile。账号/密码走环境变量。

```yaml
- id: dsh-imi
  name: dsh-imi
  config:
    backend: <短名>
    # backend 独有配置
    ...
    # 通用配置
    provider: deepseek-official         # core fallback；偏好文件优先
    model: deepseek-chat                # core fallback
    reasoningEffort: high               # core fallback
    permissionPreset: workspace-write   # core fallback
    toolSettleDelayMs: 500              # core：A/B 吸收窗口
    toolArgMaxChars: 100                # core：工具参数/命令行截断
    outputIntervalSec: 0                # core：0 立即；>0 聚合
    interactionTimeoutMs: 300000        # core：审批/问卷等待超时
```

核心读 `backend`、`provider`、`model`、`reasoningEffort`、`permissionPreset`、
`toolSettleDelayMs`、`toolArgMaxChars`、`outputIntervalSec`、`interactionTimeoutMs`；backend 独有键由对应 backend 读取。未知键由 core 忽略。
fake-tui 的完整配置见 [fake-tui backend](../../backends/fake-tui/docs/README.md)。

共享偏好缺失时，provider/model/permission 的 fallback 来自 profile 配置或 DSH 默认。

## 窗口生命周期

窗口状态是进程内存，不落盘、不自动 resume：

```text
窗口 = { provider, model, reasoningEffort, permissionPreset, cwd, active, pendingNew }
```

1. **启动**：新窗口，无会话；共享偏好 seed 窗口；cwd 按 dsh-tui 逻辑从进程 cwd 向上找最近的
   git worktree root，找不到用进程 cwd。
2. **第一条非命令消息**：用窗口状态创建会话并投递；不需要 `/new` 或 `/resume`。
3. **命令不创建会话**：`/model`、`/reasoning`、`/permission` 改窗口和偏好；
   `/goal`、`/plan`、`/compact` 无会话时提示先发普通消息。
4. **`/new [路径]`**：校验路径 → dispose 当前会话 → 更新窗口 cwd → 重新读共享偏好 →
   标记待新建；不立即 create、没有 session id；下一条非命令消息创建。
5. **`/resume <序号|id>`**：立即恢复；会话值覆盖窗口显示；cwd 取 `session.header.cwd`；
   不回写偏好；清掉待新建。
6. **`/new`、`/resume` 在运行中可直接切**；上一个会话只 dispose，不删除，之后仍可 `/resume`。
7. **会话切换用 `/new`、`/resume`**；换目录用 `/new <路径>`，停任务用 `/stop`，结束进程用 Ctrl+C。

## 命令

```text
/help
/new [路径]
/resume <序号|id>
/sessions
/status
/whoami
/model [provider/model]
/reasoning <effort>
/permission [名称]
/stop
/cancel
/goal ...
/plan ...
/compact
/output-interval <秒>
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] <行数>
```

- `/new` 后没有 session id；`/status` 显示“下一条非命令消息将在 <cwd> 新建会话”。
- 命令的 `@` / 私聊投递规则由 backend 决定。
- `/goal`、`/plan`、`/compact` 透传给 `ctx.commands.execute()`，需要活动会话。
- `/stop` 只停当前任务，不 dispose 会话；`/cancel` 只取消当前审批/问卷。

## 输入与输出

### 输入

backend 负责过滤和加工：

- 只放行私聊 bot 或真正 `@` bot 的消息；具体 `@` 判定和 `allowedUsers` 等过滤由 backend 定义；
- 忽略 bot 自己、系统事件、纯附件、剔除 `@bot` 后为空的消息；
- 剔除 `@bot` 关键字；
- 如果消息是引用回复，拼成 `> 引用内容`（一行或多行，以 `> ` 开头）+ 正文；
- 更新输出点 = 当前输入点；
- 调用 `imi_core_input(text)`。

核心：

- 有待处理审批/问卷：去掉开头连续的 `> ` 行，剩下的是本次回复正文；正文是 `/cancel` 则取消；否则解析答案；引用块不参与答案；
- 没有待处理交互且以 `/` 开头：命令；
- 否则：确保活动会话（没有就创建）→ `agent.followup(纯文本)`。

普通消息不剥引用，模型能看到 `> 引用内容` + 正文。`引用 + /status` 不会执行命令，会作为
普通正文进 agent。

### 输出

- 核心只接受当前活动会话的 `session/event`。
- 使用 `assistant/message`（非流式）；一条 message 一个 step。
- 输出先经过 A/B/C/E 完整块和 OutputFifo，再走单消费者发送链；不直接把 `assistant/message` 全文交给 backend。
- `assistant/message` 的 reasoning/text 进入 A；tool-call block 只做 callId 预登记，工具调用以 `tool/call` 为展示来源。
- `outputIntervalSec = 0` 每块立即 flush；`> 0` 合并 FIFO，flush 时只加一个 footer。
- 用户消息、`turn/start`、idle 有特殊 flush；`turn/end` 不 flush。
- `running → idle` 折进聚合 footer 或补发 D；异常开放 B 以 running 刷出后再发 D。不发 `[状态变更] running`。
- 异步 `user/message`（`tool-jobs` / `subagent-settled` / `agent-message` 等）绕过 FIFO、无 footer；`job/settled` 不显示。
- `turn/end` 错误、命令回复、审批/问卷提示走实时输出，不进入 FIFO、不等待 A 的 0.5s 窗口。
- 完整块、0.5s 工具窗口、OutputFifo、idle 折叠和发送顺序见 [输出状态机、FIFO 与发送链](output-flow.md)。
- 工具格式见 [tool-rendering.md](tool-rendering.md)；指标见 [状态与底栏](../requirements/status-footer.md)。
- 核心一次 `send` 一条逻辑消息，不分段；backend 按平台限制拆物理气泡并保序。
- `send` 返回 boolean；核心不对 `send` 计时，也不加自己的超时，只等 backend 返回；
  失败时核心记日志，再发一条“消息发送失败”气泡；这条也 false 就只记日志。核心不重放、不重试。
- 审批/问卷提示发送失败时按 fail-closed 结束，不等超时。
- 出站引用由 backend 的 `outboundQuote` 决定（默认 `none`）；核心不感知。

## 共享偏好

```text
~/.dsh-imi/
├─ model.json        # { provider, model }
├─ effort.json       # { reasoningEffort }
└─ permission.json   # { permissionPreset }
```

- 用户级共享，多个 bot 进程只共享“下一次新会话的默认值”，不会覆盖另一个进程的活动会话。
- `/model`、`/reasoning`、`/permission` 写偏好 + 窗口；有活动会话时立即应用。
- `/new` 重新读偏好；`/resume` 会话覆盖显示但不回写偏好。
- `/resume` 后再 `/new` 会回到最后一次 `/model` / `/permission` 的共享偏好（dsh-tui 行为）。
- cwd 不落偏好：启动 git root；`/new <路径>` 更新；`/resume` 从会话更新；重启回启动目录。
- 偏好缺失时用 profile 的 `provider` / `model` / `permissionPreset` 作 fallback，再退 DSH 默认。
- 偏好文件里不写密码、不写 session id、不写 cwd。

## 会话创建与恢复

创建（第一条非命令消息或 `/new` 后的第一条非命令消息）：

```text
ctx.agents.create({
  sessionId: `im-${randomUUID()}`,
  meta: { cwd },
  agentOptions: { provider, model, reasoningEffort? },
  setup: registerInteractionHandlers
})
```

创建后应用 permissionPreset，必要时 `agent.model.select()` 补齐 model/effort，再 followup 第一条消息。
创建失败时发错误到当前输出点，窗口保持无会话；下一条消息可重试。

恢复（`/resume`）：

```text
ctx.agents.resume({ resumeSessionId, agentOptions, setup })
```

- `agentOptions` 只是 fallback；会话日志里的 route 优先。
- 成功后从 session 读回 model、cwd、effort、permission 到窗口显示。
- 不覆盖会话记录；失败保留当前会话。

## 会话独占

一个会话同一时间只能被一个窗口使用：

- 同一进程：插件维护 `sessionId -> window` 归属表，并在 `resume` 前检查 `ctx.agents.get()`；
- 跨进程：DSH 的 JSONL 写租约会在第二个写者打开时抛 `SessionAlreadyOwnedError`，插件把它转成
  “正被其他窗口/进程使用”；
- `/resume` 失败时保留当前会话，不会先清空窗口。

## 审批与问答

- 工具审批走 `approval/request`，聊天里回「允许」或「拒绝」；
- `ask_user_question` 走 `user-questions/request`，回序号/选项文字/自定义答案；
- 审批和问答提示发到**当前输出点**；不做“按 turn 来源路由”，也不按群排队；
- 一次只处理一个交互（队列）；超时审批 `cancelled`，问卷空答案；
- 群里回答需要显式 `@bot`；私聊直接回；
- 审批/问卷的引用回答：去掉开头连续的 `> ` 行再解析；正文是 `/cancel` 则取消；引用块不参与答案匹配；
- 若 agent 未处于打开回合，DSH 审批服务会失败关闭（`unavailable`）。

## 限制

- 一个 dsh 进程只能跑一个 bot/backend/窗口；多个 bot 用多个进程；同一 backend 可共用一份
  profile，不同 backend 用不同 profile。
- 同一时间只有一个活动会话；`/new` 或 `/resume` 会 dispose 上一个会话，不保留后台运行。
- 输出点变化后，普通 assistant 文本可能发到另一个群/私聊；这是单窗口模型接受的取舍。
- 模型看不到来源信息；多个群/私聊的上下文会合并。
- 暂不支持线程、富文本、图片或文件，以及 `/preset`。
- 共享 `DSH_HOME`：多个 bot 进程共享 sessions/credentials，`/sessions` 会看到所有 bot 的会话。
- 共享偏好：`~/.dsh-imi` 是用户级；bot A 的 `/model` 会影响 bot B 下一次 `/new` 的默认值。
