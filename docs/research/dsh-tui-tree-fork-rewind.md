# 会话树、分叉与时间回溯（/tree、/fork、/rewind）

> dsh-tui 0.21.2 的三条"会话家族"命令研究：用户可见行为、统一实现机制、切口算法与宿主合同。
> 本文按 **dsh-tui 0.21.2 源码**写成（`TSRC` = v0.21.2 源码 checkout，本机 `/tmp/dsh-TUI`；源码路径行号与
> `TUI/lib/bundle/` 打包产物无对应，无 0.20.2 行号——同 [Agent preset](dsh-tui-presets.md) 的先例）。
> DSH 锚点用 0.2.2-rc.5 基线（`DSH` 缩写见 [README](README.md)；新版位置见 §9）。本文只记录 dsh-tui/DSH 的事实；dsh-imi 的取舍在 requirements/design。

## 1. 总览：一个机制，三条命令

- 三条命令**从不调用** `sessions.fork()`（`TSRC/src/dsh-adapter/compat/liveSession.ts:146` 注释
  "Never calls sessions.fork()"）。rewind、树内三个动作、fork 全部汇聚到同一条底层路径：
  `ctx.get('agents').create({ sessionId: 新UUID, seed: 事件前缀切片, meta: { cwd, parentSession,
  isSeeded }, inheritedEventCount, agentOptions: 路由, setup })`
  （`session-rewind.ts:109-123`、`session-fork.ts:81-91`、`session-tree-actions.ts:134-149`）。
- 宿主侧链路：`CreateAgentOptions`（`DSH/dsh-agent/src/index.ts:66-121`）→ `AgentRegistry.create`
  → `createAgent`（`dsh-agent-loop/src/index.ts:716-741`）→ `ctx.sessions.prepare(id,{seed,meta,
  inheritedEventCount})` → `sessionPersistence.create(header,{inheritedEventCount})`。
- **日志只复制、永不重写**：子会话 = 父日志前缀 + `session/end-seed {inherited:true}` 标记 + 可选的
  合成闭合（见 §5）。源会话原样保留，无任何标记。
- 三条命令共同的前置语义：回退/树动作在**模型运行中**先 `cancel('switch')` 并轮询落定（200ms 间隔、
  最长 30s，`session-rewind.ts:59-67`；超时提示 `rewind-settling`）；`/fork` 则运行中**硬拒绝**
  （`session-fork.ts:40-43`，gate key `fork-while-working`，`TSRC/src/commands.ts:337-339`）。
  /rewind 的 gate 是 backend `rewind` capability（非 DSH 后端缺失 → `capability-unavailable-backend`，
  `Chat.tsx:4950-4952`），但 DSH 后端下注释明说"rewind extension instead CANCELS the turn and
  re-arms"（`TSRC/src/commands.ts:347-349`）——即 /rewind 运行中不拒绝、自动取消。

## 2. /rewind：时间回溯

- 入口两条：命令 `/rewind`（`Chat.tsx:3996-4001`）与空输入**双击 Esc**（`PromptInput.tsx:3596-3638`，
  第一次 Esc 提示"再按一次回退"，3s 窗口）。无参数形态，纯交互选择。
- 选择器（`RewindPicker.tsx:64-174`）：列出**当前 live 会话**的 channel 行里 `kind==='user' &&
  label===undefined` 的消息（排除侧问等带 label 行）、**最新在前**（`Chat.tsx:4943-4947`）。
  `↑/↓`+`Enter`；鼠标点击只移动焦点不执行（"不可见确认的高危操作"）。
- Enter 后先派发 `tui/rewind-prompt` 决策事件（插件可否决或提供额外回退模式，如"回退并恢复文件"；
  确认页第 0 项恒为"仅回退会话"），再到确认页；选择插件模式后回退完成时收到 `tui/rewind-done`
  通知（payload 带 `{text, mode, boundarySeq, sourceSessionId, childSessionId, cwd}`）。
- 执行（`session-rewind.ts:97-133`）：取该消息所属 turn 的 `turn/start` 之前为边界；`boundary < 0`
  抛 "cannot rewind to the very first message"（**不能回退到第一条消息之前**）；`reserveNewSession`
  挂载账本宣告新 id；`agents.create` 建子会话；`adoptForkedAgent` 提交切换；**原消息文本回填输入框**
  （`setHistoryFill`），提示 `rewind-done`"已回退——编辑后按 Enter 重新发送"。
- rewind 模式的 setup 里调用 `agent.inbox.clear()`（`session-tree-actions.ts:146` 的 `if (mode === 'rewind') agent.inbox.clear()`、
  `session-rewind.ts:118-121` 无条件同款）：继承前缀里的 inbox fold 会恢复 pending 输入，rewind 语义要求
  清掉这部分"旧欠账"。
- 文案族：错误与流程串在 `TSRC/src/i18n.ts:305-324`（`rewind-unavailable`"回退不可用——会话服务未
  加载"、`rewind-settling`、`rewind-fork-failed`"无法回退到该处 · {{err}}"、`rewind-create-failed`"回退
  失败——无法创建替代会话"、`rewind-attach-failed`"已回退，但工作区挂载失败 · {{err}}"、
  `rewind-mode-both`"回退会话并恢复文件"等）；标题与空态在 `:1493-1500`（`rewind-title"回退"、
  `rewind-subtitle`"选择一条消息，将对话回退到该处"、`rewind-none`"还没有可回退的消息"、`rewind-done`
  "已回退——编辑后按 Enter 重新发送"）。

## 3. /fork：全量快照

- 无选择器、无确认，立即执行（`Chat.tsx:4009-4016` → `channel.forkSession()`）。
  **运行中硬拒绝**：`fork-while-working`"回合运行中，无法分叉会话"（`session-fork.ts:40-43`）。
- 行为（`session-fork.ts:46-125`）：复制**整条** live 日志为可恢复副本；**原会话与前台完全不动**
  （detached：`agents.create` → `attachForkToWorkspace` → 释放句柄）。setup 不调 `inbox.clear()`
  （快照语义：pending 输入随副本保留）。副本带 `parentSession` + seed 标记，归入同一会话家族。
- 成功通知（8s）：`fork-done`"已分叉（{{id}}）——仍在原会话中\n新进程进入分叉：{{command}}"，
  command = `dsh-tui --resume <id>`（win）或 `DSH_TUI_RESUME_SESSION=<id> dsh --profile <p>`
  （未配 profile 时是 `dsh --config cordis.yml`；`session-fork.ts:110-125`）。
- 离线标题写：给副本追加 `session/title` 事件 `Fork: <原标题或 id 前 8 位>`——直接 O_APPEND 压
  zstd 帧、绕过宿主服务（`compat/sessionLog.ts:1259-1280`）。
- 空会话 fork 出 `fork-done-unstored`（没有日志可恢复）。

## 4. /tree：整屏会话树

- 整屏场景 `SessionTree.tsx`：把**会话家族**（当前会话祖先链 + 顶祖先的全部后代，含兄弟/表亲）缝成
  一棵树，分叉节点接回它分歧的那条消息上，live 路径标 `•`。悬停预览全文、点击行弹菜单、打字即搜索、
  `Ctrl+O` 循环过滤器（默认/无工具/仅用户/全部）、高危动作过确认位。
- 树数据源：`ctx.get('sessionPersistence')` **纯读投影**（不用 dsh-session-query）。`enumerateSessions`
  （`sessions/list.ts:94-110`）拿 header（`id/cwd/createdAt/parentSession/origin/delegationDepth/
  agentPreset`，`sessions/header.ts:44-66`）→ 家族筛选（**cwd 匹配 + 排除 `origin==='subagent'` 与
  `delegationDepth>0`**，`session-tree.ts:62-66`）→ 预算（**24 会话 / 200k 事件 / bounded scan**，
  `session-tree.ts:180-190`）→ 事件读取优先 `persistence.locate` 直读文件，`open` 兜底迁移，
  `inspect(id)` 非文件后端（`session-tree.ts:341-476`）→ `buildSessionTree` 缝合（分叉锚 =
  `seq <= seedLength-1`，`sessionTree.ts:576-601`）。
- **树内三个动作（菜单项）**（`SessionTree.tsx:270-292`；动作统一走 `channel.rewindToNode`）：

| 动作 | 菜单文案 | 实现切口 | 效果 |
|---|---|---|---|
| 回退到这里 | `tree-menu-rewind`（详情"丢弃该轮对话，提示词回到输入框"） | `rewindTarget`（见 §5） | **新建** fork 会话 + 切换；user 行 = 丢整轮 + 原话回填输入框 |
| 从这分叉 | `tree-menu-fork`（Ctrl+F） | `forkTarget`（见 §5） | **新建** fork 会话 + 切换；user 行 = **保留该消息**、丢弃其后（"拿同一句话重开一轮"） |
| 切换到该分支 | `tree-menu-adopt`（Ctrl+B） | `rewindToNode(分支id, 分支末端 turn/end seq, 'rewind')`（`SessionTree.tsx:331-348`） | **同样是新建** fork 会话 + 切换：整条分支复制到末端。分支未加载到末端拒绝（`tree-adopt-unavailable`）；adopt 当前 live 会话拒绝（`tree-adopt-live`） |

- **三个动作全部 = 复制历史到新会话 + 切换前台**；没有任何一个原地修改或纯切换。adopt 之所以也要
  复制，从实现看是复用同一条 `rewindToNode` 提交口（切口取在分支末端 = "整条分支都保留"）。
- 树内动作的 running 处理与 /rewind 相同（取消 + 30s 等待，`session-tree-actions.ts:100-108`）；
  `settleCompaction` 在前，且做过 `tui/session-switch` 之外的会话变更检查。
- **树内 "从这分叉" 与 `/fork` 命令不是同一个东西**：树内 fork 保留被选条目（切口在条目处，mid-turn
  截断补合成 `turn/end`）且**切换前台**（`notifySessionSwitched('fork')`）；`/fork` 命令是全量复制、
  detached、不切换。
- 首条消息的 user 行**禁用**回退（`tree-first-message`）；菜单文案与提示见
  `i18n.ts:343-384`；`tree-rewound`/`tree-forked`/`tree-adopted` 在 `:387-389`。

## 5. 切口算法（sessionTree.ts，源码级）

`turnBoundary`（`:199-209`）：从目标行 seq 回扫到 `turn/start`，边界 = 该 `turn/start` 的 seq − 1
（丢整轮）；遇到 `turn/end` 先到则停（行在轮间）。

`rewindTarget`（`:247-273`）——"回退到这里"：
- `user/message` 行 → `{ boundary: turnBoundary(...) }`（丢整轮；第一条消息 boundary < 0 报错）；
- `turn/end` 行（中断/报错行）→ `{ boundary: seq }`（保留到该轮结束）；
- **其它行（assistant 消息/工具调用等）**：向日志尾部方向（seq 增大）找**所属 turn 的 `step/end`** → `{ boundary: 该
  step/end 的 seq, closeTurn: 轮号 }`（保留整个 step：同 step 的其它工具和结果都在）；先遇到
  `turn/end` → `{ boundary: 该 seq }`（轮已闭合，无需补）；先遇到 `turn/start`（行在轮间）→
  回退到 `turnBoundary`。

`forkTarget`（`:291-309`）——"从这分叉"：
- `user/message` 行 → `{ boundary: 该消息自身 seq, closeTurn: 轮号 }`（**保留这条消息**，切在它
  之后，轮中间需补闭合；轮间消息无需补）；
- **其它行 → 与 `rewindTarget` 完全相同**。源码注释原文：
  "any other entry → identical to rewindTarget (keep through the entry's enclosing step / turn end)"。

**等价性结论**（dsh-tui 0.21.2 源码证实）：
1. 非 user 行上，"回退到这里" ≡ "从这分叉"（同一切口、同一函数结果）；
2. user 行上两者只差"这条消息在不在新分支历史里"：回退丢整轮并把原话回填输入框，分叉保留原话
   丢弃其后的回答；
3. `/rewind` 命令与树内 user 行"回退到这里"是**两份独立代码、行为等价**：切口算法等价
   （/rewind 内联回扫 vs 树走 `rewindTarget`→`turnBoundary`，user 行算出同一边界、同样拒绝第一条
   消息）；底层创建/切换共用（`liveSessionCreateOptions` + `reserveNewSession` +
   `adoptForkedAgent` 唯一提交口；rewind 模式都 `inbox.clear()`；运行中都先 cancel + 30s 等待；
   回填机制同为 `setHistoryFill`）。实现差异：/rewind 有 `tui/rewind-prompt`/`tui/rewind-done`
   插件钩子（树内没有）；/rewind 只列当前 live 会话用户行（树可点任何家族成员的行，持久化日志
   为源、`parentSession` 记那个会话）；切片一个走 `sliceLiveSessionSeed`（带契约校验）、一个直接
   `filter(seq <= boundary)`；回填文本一个取转写行 `row.text`、一个取 `turnUserText`（边界后
   第一条用户文本，普通文本消息两者相同）。

## 6. seed 构造与宿主合同

- `sliceLiveSessionSeed(session, boundary?)`（`liveSession.ts:148-176`）：复制 live 会话事件到
  含边界 seq（省略 = 全量）；断言切片长度 = 排他 seq、边界命中连续 seq、**切片不结束在 open turn
  内**。live 事件来源 `snapshotLiveSessionEvents`（`:66-77`）：优先 `session.snapshotEvents()`，
  否则 `session.events`（seq = 数组下标、contiguous from 0）。
- seed 元数据双代兼容（`liveSessionSeedMetadata`，`:178-207`）：rc.5+ 传 `meta.isSeeded: true` +
  顶层 `inheritedEventCount`；更早 runtime 传 `meta.seedLength`。`usesIsSeeded` 检测
  `header.isSeeded` 是否为 boolean（`:89-91`）。
- `liveSessionCreateOptions`（`:262-279`）把上述拼成 `CreateAgentOptions`：`{ sessionId, seed,
  meta: { cwd, parentSession?, isSeeded/seedLength, agentPreset? }, inheritedEventCount?,
  agentOptions, setup? }`。`CreateAgentOptions` 的 `meta.origin` 在 0.2.2-rc.5 只有 `'subagent'`
  （`dsh-agent/src/index.ts:82-84`）——TUI 三个动作都不传 origin。
- 宿主 `buildForkSeed`（`DSH/dsh-session/src/fork.ts:21-30`）：`events[0..boundary]` +
  `session/end-seed {inherited:true}`（seq = boundary+1）+ `openTurnClosers(prefix, {kind:'forked'})`
  合成闭合。**Session 构造器会在切口自动补 `session/end-seed` 标记**，除非 seed 已自带标记且后随
  子属闭合（`CreateSessionOptions` jsdoc，`dsh-session/src/types.ts:150-165`；构造器实现
  `dsh-session/src/index.ts:715-732`：markedSeed 判定 `:715-716`、补标记 `:728-731`）。TUI 传裸切片（无标记），由构造器补。
- mid-turn 截断的合成闭合（TUI 两代实现）：pre-V3 `appendInterruptedTurnEnd` 在 seed 上补一条
  `turn/end {reason: {kind:'aborted', reason:{kind:'user'}}}`（"the same shape a real user
  cancellation writes"，`liveSession.ts:210-219`）；V3 `closeLiveForkTurn` 在**创建后**经
  `session.append` 补 `dshSession.interruptedTurnClosers` 生成的 tool/result + step/end +
  turn/end 序列（`liveSession.ts:221-242`，调用点 `session-tree-actions.ts:145` 的
  `closeAfterCreate`，该开关定义在 `:116`）。
- **`turn/end` reason 集合**含 `forked`；`interrupted`/`forked` **只由崩溃恢复 / fork seed 合成**，
  live loop 不发（`dsh-session/src/types.ts:201-235`；`turn/start`/`turn/end` 文法见
  [事件序列](dsh-agent-event-sequence.md)）。
- **seed 事件从不在 `session/event` 上发布**（`dsh-session/src/index.ts:586`）——继承前缀对
  live 监听不可见，只有子会话自己的新事件可见。
- 辅助机制：TUI 自有**挂载账本** `sessionMounts.reserveNewSession`（`sessionMounts.ts:737-755`，
  文件锁，先宣告 id 后建厂）防双进程驱动同一日志；fork 后 `attachForkToWorkspace`（
  `workspace.ts:44+`；其中 `ctx.get('workspaceRegistry').resolveByPath(cwd) ?? create(cwd)` →
  `attachSession` 在 `:35-38`）；`turnUserText`（`sessionTree.ts:359-375`）取被丢轮的第一条人工输入用于回填。

## 7. 会话家族事实（DSH 侧）

- `SessionHeader`（`DSH/dsh-session/src/types.ts:95-136`）：`parentSession`（"Direct creator of a
  subagent Session. **Ordinary forks omit this field; historical ordinary forks may retain their
  source id here**"）；`isSeeded`（fork 前缀标记，精确前缀长度是会话状态而非 header 元数据）；
  `origin?: 'subagent'`（0.2.2-rc.5）；`delegationDepth`；`agentPreset`。
- rewind/fork 产生的子会话：新 `SessionId(randomUUID())`，写 `parentSession`、**无 `origin` 标记**
  （不是子 agent）、delegation 深度不增加；照常出现在 /resume 列表、可再被 fork/rewind/resume。
- `sessionPersistence.list()` 快照带 header（`dsh-session-persistence/src/index.ts:51-77`）——
  家族枚举不需要打开日志；`open(id,'read') → read() → close()` 可读全量事件
  （`dsh-session-persistence/src/handle.ts:83`、`src/index.ts:174`）。
- 会话日志物理形态：jsonl+zstd 帧、append-only、lazy 物化
  （`dsh-session-persistence-jsonl/src/index.ts:287-291`）。

## 8. TUI 侧 cordis 事件

`tui/rewind-prompt`（决策，可否决/给模式）、`tui/rewind-done`（完成通知，带 boundary/新旧会话
id）、`tui/session-switch` / `tui/session-switched`（`session-switch.ts:133-176`）。这些是 TUI 插件
面事件，DSH 宿主不感知。

## 9. 版本差异（DSH 0.3.0-rc.2）

三个安装里的 TUI 包均为 0.21.2，两棵对照树（`/tmp/dsh-0222`、`/tmp/dsh-0300`，本机现已不存在）的 TUI `lib/` 全树 md5 一致
——**三条命令的 TUI 侧行为对两代宿主零差异**（peer 范围同时容纳两代）。差异全在宿主层：

- `dsh-session` 重构：`index.ts` 拆出 `session.ts/store.ts/validation.ts`，删 `preparation.ts` 等，
  新增 `fork-error.ts`（`SessionForkError`：`SESSION_NOT_FOUND/SESSION_NOT_LIVE/
  SESSION_ALREADY_EXISTS/INVALID_BOUNDARY`）；`buildForkSeed`（fork.ts）逐字节相同。
- `origin` 从 `'subagent'` 扩为 `SessionOrigin = 'subagent' | 'side' | 'rewind'`
  （0.3.0 `dsh-session/src/types.ts:126-133`）：宿主开始能**分类**回退子会话/侧聊；TUI 0.21.2 仍
  不写 origin，行为不变。
- 新包 `dsh-session-data`（`ctx.sessionData`、`buildForkCreation`、`parentSource`）；
  `SessionPersistence.create` 新增可选 `parentSource {sessionId, endSeq, events}`（共享前缀或
  复制）；`dsh-agent` 的 `CreateAgentOptions` 同步新增可选 `parentSource`、`meta.origin` 放宽——
  **向后兼容**，TUI 旧调用照常工作。
- `dsh-subagent-fork-in-process`：completed-turn 前缀切片移入 subagent manager（与 TUI 的
  /fork /rewind 无关，那是子代理委派路径）。

## 10. 证据锚点汇总

- 命令定义/门禁：`TSRC/src/commands.ts:72-74,209,332-338,337-339,352`
- /rewind：`TSRC/src/screens/Chat.tsx:3996-4001,4943-4997`；
  `TSRC/src/components/RewindPicker.tsx:64-174`；
  `TSRC/src/dsh-adapter/channel/session-rewind.ts:24-36,59-67,69-88,97-133,145-163`
- /fork：`TSRC/src/screens/Chat.tsx:4009-4016`；
  `TSRC/src/dsh-adapter/channel/session-fork.ts:40-43,46-59,69-96,110-125`；
  离线标题写 `TSRC/src/dsh-adapter/compat/sessionLog.ts:1259-1280`
- /tree：`TSRC/src/screens/Chat.tsx:4002-4008`；`TSRC/src/screens/SessionTree.tsx:160-178,270-292,
  331-348,350-398,455-487`；
  `TSRC/src/dsh-adapter/channel/session-tree.ts:23-66,90-127,180-190,341-476`；
  `TSRC/src/dsh-adapter/channel/session-tree-actions.ts:44-45,48-91,100-118,127-178`
- 切口算法：`TSRC/src/dsh-adapter/sessionTree.ts:199-209,247-273,291-309,359-375,576-601`
- seed/服务缝：`TSRC/src/dsh-adapter/compat/liveSession.ts:66-77,89-91,146-176,178-207,210-242,
  262-279`；`TSRC/src/dsh-adapter/sessions/list.ts:94-110`；
  `TSRC/src/dsh-adapter/sessions/header.ts:44-66`；`TSRC/src/dsh-adapter/compat/persistence.ts:11-33`
- 挂载账本/工作区/切换：`TSRC/src/sessionMounts.ts:737-755`；
  `TSRC/src/dsh-adapter/workspace.ts:29-43`；
  `TSRC/src/dsh-adapter/channel/core/session-switch.ts:133-176`
- 文案：`TSRC/src/i18n.ts:305-324,343-384,387-389,1431,1493-1502`
- DSH 0.2.2-rc.5：`dsh-session/src/fork.ts:21-30`、`types.ts:95-136,150-165,201-235`、
  `index.ts:586,715-732`；`dsh-agent/src/index.ts:54-58,66-121,410`（`AgentRegistry.create`）；
  `dsh-agent-loop/src/index.ts:716-741`；`dsh-session-persistence/src/index.ts:51-77,159-211`、
  `src/handle.ts:83`；`dsh-session-persistence-jsonl/src/index.ts:287-291`
- 0.3.0-rc.2：`dsh-session/src/types.ts:154`（`SessionOrigin`；`:124-133` 为 `origin` 字段 jsdoc）、`fork-error.ts`；
  `dsh-session-data/src/data.ts:280-350`；`dsh-session-persistence/src/index.ts`（parentSource）
- 用户文档：`TSRC/guide/dsh-tui-guide/interaction.md:458-477`（Rewind）、
  `user-guide.md:330-346,441-450`（命令表与时间回溯）
