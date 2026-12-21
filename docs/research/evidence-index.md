# DSH / dsh-tui 研究证据索引

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2；2026-12-15 对 DSH 0.3.0-rc.2 / dsh-tui 0.21.3 复核，结论全部成立。
> 下表行号对应基线版本；两版间有搬家或漂移的引用汇总在文末「0.3.0-rc.2 / 0.21.3 新位置」，不逐行改写。路径缩写见 [README](README.md)。
> `TSRC/` 前缀的行按 dsh-tui 0.21.2 源码写成（无 0.20.2 行号，见 [会话树、分叉与时间回溯](dsh-tui-tree-fork-rewind.md)）。

| 主题 | 位置 |
|---|---|
| `assistant/message` 结构 | `DSH/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:338-347` |
| `assistant/attempt` | 同上 `:352-355` |
| 取消/中断处理 | 同上 `:330-336`；`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:903-942` |
| per-step 结算 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:962-975` |
| content 形状 / 空消息 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:931-969`；`DSH/node_modules/@deepseek-ai/dsh-llm/lib/index.js:1142-1145,1179-1186`；`DSH/node_modules/@deepseek-ai/dsh-session/lib/index.js:225-226` |
| 空响应归一化 | `DSH/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js:2073`；`DSH/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js:1510-1516` |
| 工具调用顺序 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:962-981`；`DSH/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:185-210,375-410`；`DSH/docs/agent-lifecycle.md:54-68,85` |
| 事件时间 = append 时间 | `DSH/node_modules/@deepseek-ai/dsh-session/lib/index.js:1380-1388` |
| `agent/assistant-stream` 帧 | `DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:132-163,394-406` |
| stream chunk 类型 | `DSH/node_modules/@deepseek-ai/dsh-llm/lib/types/types.d.ts:460-480` |
| timed stream 重建 | `DSH/node_modules/@deepseek-ai/dsh-llm/lib/types/assistant-stream.d.ts:11-71` |
| assistant stream compact 记录/首 token | `DSH/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:338-350`；`.../dsh-llm/lib/types/assistant-stream.d.ts:16-40,71-78,105-116`；`.../dsh-llm/lib/index.js:1348-1394,1403-1410,1453-1476` |
| dsh-tui 订阅两条 | `TUI/lib/types/dsh-adapter/backend/session.js:254-272` |
| dsh-tui translator | `TUI/lib/types/dsh-adapter/backend/translate.js:145-157,400-419,548-562` |
| 思考边界/计时 | `TUI/lib/types/channel/projection.js:235-263,403-410,503-545,598-611,962-972` |
| 思考显示 | `TUI/lib/types/components/messages/AssistantThinkingMessage.js:30,49-56` |
| 思考折叠设置 | `TUI/lib/types/settings/definitions.js:505-518` |
| 工具 card 类型 | `DSH/dsh-tools/lib/types/presentation.d.ts:41,130` |
| dsh-tui 调用 presenter | `TUI/lib/types/dsh-adapter/backend/translate.js:229-275` |
| bash 渲染字段 | `DSH/dsh-tool-bash/lib/index.js:253-293`；`DSH/dsh-shell/lib/index.js:31-46` |
| read/write/edit 渲染字段 | `DSH/dsh-tool-fs/lib/index.js:360-393,617-641,1534-1555` |
| 工具卡创建/更新 | `TUI/lib/types/channel/projection.js:798-850,854-940` |
| 通用 fallback 格式 | `TUI/lib/types/components/messages/AssistantToolUseMessage.js:737-762,932-948` |
| 参数/输出截断 | `TUI/lib/types/components/messages/AssistantToolUseMessage.js:160-174,661-665,950-967`；`TUI/lib/types/channel/transcript.js:3-4,16-18` |
| 工具结果字段/callId | `DSH/dsh-session/lib/types/types.d.ts:362-395`；`DSH/dsh-llm/lib/types/message.d.ts:153-160` |
| `tool/result.meta` 持久化 | `DSH/dsh-tools/src/contracts.ts:153-164` |
| read/write/edit 结构化 meta | `DSH/dsh-tool-fs/lib/index.js:324,594,1400` |
| bash meta 只有 cwd | `DSH/dsh-tool-bash/lib/index.js:678`；`dsh-tool-bash/src/render.ts:18-39` |
| pwsh 渲染标记与 bash 同形（deliberate twin；`parseExitStatus` 共用） | `DSH/dsh-tool-pwsh/src/render.ts:1-17,48-102`；`DSH/dsh-shell/src/render.ts:37-43`（0.3.0-rc.4 核对） |
| 并行结果 model order | `DSH/dsh-tools/lib/types/batch.js:82-89,106-118` |
| 工具超时/取消 | `DSH/dsh-tool-call-timeout-policy/lib/index.js:93-107`；`DSH/dsh-tools/lib/types/pipeline.js:700-722` |
| tps 公式 | `TUI/lib/types/channel/projection.js:437-449,619-641,975-993` |
| ttft 公式 | `TUI/lib/types/dsh-adapter/trajectory/projection.js:156-170,286` |
| ctx 来源 | `TUI/lib/types/dsh-adapter/context-occupancy.js:99-101,162-177`；`DSH/docs/subsystems/token-meter.zh.md:58,79-95` |
| ctx wire view 读取入口 | `DSH/node_modules/@deepseek-ai/dsh-token-meter/src/index.ts:122-131`（仅 pressure/contextWindow）；`.../dsh-token-meter/src/usage-projection.ts:67-75,160-211`（projectedTokens）；`.../dsh-session-projection/src/index.ts:473-481,514-525`；`.../dsh-session-projection/lib/types/index.d.ts:141-146` |
| `request/context` 去重 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:723-728`（`lib/index.js:1087-1088`）；`.../dsh-session/lib/index.js:1708-1714` |
| status 顺序 | `DSH/docs/agent-lifecycle.md:82-85`；`DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:666-677,828-836` |
| 上下文窗口 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:1079-1088` |
| 窗口/偏好 | `TUI/lib/types/dsh-adapter/channel/session-resume.js:86-95,138`；`TUI/lib/types/utils/workspaceRoot.js:23-41`；`TUI/lib/types/dsh-adapter/fresh-agent.js:169-245` |
| job 事件 log-only | `DSH/node_modules/@deepseek-ai/dsh-jobs/src/types.ts:54-64`；`dsh-jobs-local/src/index.ts:469` |
| `tool-jobs` 完成通知 | `DSH/node_modules/@deepseek-ai/dsh-tool-jobs/lib/index.js:328-338`；`dsh-tool-jobs/README.zh.md:40-44,95-99` |
| inbox splice | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/README.zh.md:71`；`dsh-agent/src/types.ts:110`；`dsh-session/src/known-event-types.ts:24` |
| `agent/inbox/claimed/discarded` | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/README.zh.md:71`；`dsh-agent/src/runtime-types.ts:329,337`；`dsh-agent-loop/src/inbox.ts:111,225`；批量同步性 `inbox.ts:97-99,108-112,186-225`、`dsh-agent/src/dispatch.ts:120-135`、`dsh-agent-loop/src/agent.ts:192-194` |
| claim 后 reject/rewrite 无 discarded | `DSH/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:320-333`；`dsh-agent-loop/src/agent.ts:349-357` |
| 排队消息撤回与两种中断（dsh-tui 0.21.3；0.21.1 的 `chunk-V4OK6JUQ.js` 已更名） | `TUI/lib/bundle/dsh-adapter/plugin.js:2126,2169-2175,2339`；`TUI/lib/bundle/chunks/chunk-IGTC5ICZ.js:3634-3640,3723-3733,3733,3845`；`TUI/guide/dsh-tui-guide/interaction.md:326-339`（0.21.3 未重核） |
| 回合异常后的 inbox（DSH 0.3.0-rc.2） | `DSH/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:198-213`；`DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/inbox.ts:240-250`；`DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:168-199,232-243,271-284,336-339,385-421` |
| Agent preset 名册 / preset-patch / `/preset`（dsh-tui 0.21.3，直接按新版写成） | `TUI/lib/bundle/chunks/chunk-L2ZXGI7N.js:1-3`；`TUI/lib/bundle/chunks/chunk-IGTC5ICZ.js:4069-4070,4078,4092,4096-4140,4141-4241,4313`；`TUI/lib/bundle/chunks/extensions-5IXX4WWY.js:4303-4380`；`TUI/lib/bundle/dsh-adapter/plugin.js:21892-21931`；`TUI/lib/bundle/chunks/chunk-ZGRUS63J.js:485-490`；`DSH/node_modules/@deepseek-ai/dsh-agent-preset-registry/src/index.ts:97,115,123,219,247,324,386,401-413`；详见 [Agent preset](dsh-tui-presets.md) |
| Computer Use 行 / 开关 / 审批 / config editor（DSH 0.3.0-rc.4，直接按新版写成） | `DSH/node_modules/@deepseek-ai/dsh-web-app/cua.patch.yml:1-32`；`.../dsh-cua/lib/index.js:248-252,264,3901-3907,3918`；`.../dsh-cua-windows/src/index.ts:17-21,32`；`SRC/packages/computer-use/cua/src/{application-access,system-input,first-use,access}.ts`；`SRC/packages/boot/config-editor/src/index.ts:136-141,215-249`；详见 [Computer Use 栈](dsh-cua.md) |
| compaction 事件 payload | `DSH/node_modules/@deepseek-ai/dsh-compaction/src/types.ts:21-75` |
| 成功压缩顺序/锁 | `DSH/node_modules/@deepseek-ai/dsh-compaction/README.zh.md:73,95` |
| 手动压缩 idle / runMaintenance | `DSH/node_modules/@deepseek-ai/dsh-compaction/src/index.ts:142-151`；`dsh-agent/src/runtime-types.ts:224-232` |
| 自动压缩钩子 | `DSH/node_modules/@deepseek-ai/dsh-compaction-basic/src/index.ts:151-250` |
| `compact-checkpoint` source | `DSH/node_modules/@deepseek-ai/dsh-compaction/src/checkpoint.ts:30-50`；`dsh-compaction-basic/src/region.ts:412` |
| `agent/error` payload | `DSH/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:430` |
| `subagent-settled` source | `DSH/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:486` |
| Enter/steer/followup | `TUI/lib/types/components/PromptInput.js:1938-1955`；`TUI/lib/types/dsh-adapter/channel/input-actions.js:10-57` |
| steer 插入/claim | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:171-190,289-293`；`inbox.ts:108-113` |
| Tab 排队 → `inbox.next-turn`（dsh-tui 0.21.3） | `TUI/lib/bundle/dsh-adapter/plugin.js:15113`（仅 `channel.working && 输入非空` 时排队）、`:14391`（`queueSend → channel.submit(text) → dispatchUserText(text, "followup")`）、`:2102-2112`、`:2732`；`chunks/chunk-IGTC5ICZ.js:3829-3843`（`session.submit`：`placement === "steer" ? agent.steer(message) : agent.followup(message)`）；`DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/inbox.ts:201-204`（`claim`：取走全部 next-step，`target === 'next-turn'` 时再取 next-turn 队首一条） |
| `ctx.agents.turnBoundaryOf` 投影（DSH 0.3.0-rc.3；自 0.2.1-rc.2 提供） | `DSH/node_modules/@deepseek-ai/dsh-agent/src/index.ts:344`；`.../dsh-agent/src/projection.ts:11-17,26-29,33-43`（`turn/start` 置 `openTurnStartSeq = seq` 并更新 `lastTurn`、`turn/end` 置 null）；`DSH/docs/upgrade-guide/v0.2.1-rc.2/session-projection-handles/guide.zh.md:15,21`（AgentRegistry 提供该方法；调用方须处理 `undefined`） |
| `next-turn` 只在 turn 首个 preStep 被 claim，故 `turn/start` 先于 `claimed`（DSH 0.3.0-rc.3） | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:330-335`（turn 以 `target = 'next-turn'` 起步，逐 step 调 `preStep`）、`:383`（其后改 `next-step`）、`:286-290`（`preStep` 内 `inbox.claim(target, turn)`）、`:415`（turn 结束后 `!inbox.hasPending` 才退出，否则开新 turn） |
| Esc 分层 | `TUI/lib/types/screens/Chat.js:5686-5718`；`ApprovalPanel.js:158-182`；`AskUserQuestionPanel.js:437-444` |
| `/new` 运行中拒绝 | `TUI/lib/types/dsh-adapter/channel/core/session-switch.js:101-116` |
| `/resume` park/重放 | `TUI/lib/types/dsh-adapter/channel/session-resume.js:126-155,246-250`；`session-reset.js:7-17` |
| 运行中模型/effort/权限 | `TUI/lib/types/dsh-adapter/channel/model-switch.js:10-14`；`model-actions.js:199-208`；`DSH/dsh-permission-presets/lib/types/index.js:184-200` |
| agent dispose teardown / keepInbox | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/index.ts:506-520,540,640-649`（成功初始化后 `publication` 清空；`cancel({ kind: 'disposed' }, { keepInbox: !ready })` 在首个 await 前同步执行；`ready=true` 时清空 inbox，初始化失败路径 `:645` 用 `keepInbox:true`）；`.../dsh-agent-loop/src/agent.ts:192-194`（`!keepInbox → inbox.clear()`）；`.../dsh-agent/src/index.ts:511-538`（detach → `agent/disposed`） |
| manual `compactNow` 同步 append `compaction/start` | `DSH/node_modules/@deepseek-ai/dsh-compaction-basic/src/index.ts:407-438`；`.../dsh-agent-loop/src/agent.ts:204-220`（`runMaintenance` 同步 setPhase 后同步进入 job）；`.../dsh-compaction-basic/src/region.ts:204-223`（append 在 :210，首个 await 在 :223） |
| compaction start/summary/end 保序 | `DSH/node_modules/@deepseek-ai/dsh-compaction-basic/src/region.ts:210,221-251,471-522`；`.../dsh-session/src/index.ts:972-985` |
| start 后 end 至多一次尝试、未配对 start 锁压缩不锁 turn | `DSH/node_modules/@deepseek-ai/dsh-compaction-basic/src/region.ts:236-250,308-320,566-600`；`.../dsh-session/src/index.ts:952-985`；`dsh-agent-loop/src` 全文无压缩锁检查 |
| 压缩期间无 step/turn 事件与状态翻转 | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:167,204-225,237-246,283,302,342-428,451,554,636`；`.../dsh-compaction-basic/src/index.ts:303-307,346-365` |
| compaction/summary 时刻 ctx 投影不变、替换随 checkpoint 生效 | `DSH/node_modules/@deepseek-ai/dsh-token-meter/src/surface-projection.ts:64-93`；`.../dsh-token-meter/src/usage-projection.ts:167-213` |
| /rewind 入口/选择器/执行（双击 Esc；cancel+30s；回填输入框） | `TSRC/src/screens/Chat.tsx:3996-4001,4943-4997`；`TSRC/src/components/RewindPicker.tsx:64-174`；`TSRC/src/dsh-adapter/channel/session-rewind.ts:24-36,59-67,97-133`；详见 [会话树、分叉与时间回溯](dsh-tui-tree-fork-rewind.md) |
| /fork（运行中硬拒绝、detached、标题写、恢复命令串） | `TSRC/src/screens/Chat.tsx:4009-4016`；`TSRC/src/dsh-adapter/channel/session-fork.ts:40-43,46-125`；`TSRC/src/dsh-adapter/compat/sessionLog.ts:1259-1280` |
| /tree 三动作全部 create-with-seed+切换（含 adopt=rewindToNode 分支末端） | `TSRC/src/screens/SessionTree.tsx:270-292,331-348`；`TSRC/src/dsh-adapter/channel/session-tree-actions.ts:127-178` |
| 切口算法 turnBoundary/rewindTarget/forkTarget（非 user 行回退≡分叉） | `TSRC/src/dsh-adapter/sessionTree.ts:199-209,247-273,291-309,359-375,576-601` |
| seed 构造（sliceLiveSessionSeed/liveSessionCreateOptions/end-seed 标记/合成闭合） | `TSRC/src/dsh-adapter/compat/liveSession.ts:66-77,146-176,178-207,210-242,262-279`；`DSH/node_modules/@deepseek-ai/dsh-session/src/fork.ts:21-30`；`.../dsh-session/src/types.ts:150-165`；`.../dsh-session/src/index.ts:731-737` |
| 家族枚举（persistence 纯读、cwd 过滤、24/200k 预算） | `TSRC/src/dsh-adapter/sessions/list.ts:94-110`；`TSRC/src/dsh-adapter/channel/session-tree.ts:23-66,180-190,341-476` |
| CreateAgentOptions（seed/inheritedEventCount/meta.parentSession/isSeeded/origin 仅 subagent） | `DSH/node_modules/@deepseek-ai/dsh-agent/src/index.ts:54-58,66-121`；`.../dsh-session/src/types.ts:95-133,201-230` |
| seed 事件不在 session/event 发布、turn/end reason `forked` 仅合成 | `DSH/node_modules/@deepseek-ai/dsh-session/src/index.ts:586`；`.../dsh-session/src/types.ts:201-230` |

## 0.3.0-rc.2 / 0.21.3 新位置

> 只列基线引用在新版已搬家、删除或语义有增删的条目；未列出的行号要么未动，要么只是小幅漂移（各文末「版本差异」有对照表）。
> DSH 路径相对 `DSH/node_modules/@deepseek-ai/`；TUI chunk 对应关系见 [README 的定位表](README.md)。

| 主题 | 基线引用 | 0.3.0-rc.2 / 0.21.3 | 变化 |
|---|---|---|---|
| 工具 batch 未 settle 则 step 不结束 | `dsh-tools/src/executor.ts:73-85` | `dsh-tools/src/index.ts:556-576`（`ToolsService.execute`） | `executor.ts` 已删；原句保留；内部失败以 `ToolBatchExecutionError` reject |
| `assistant/message` 后才执行工具 | `dsh-agent-loop/src/agent.ts:592-603` | `:568-586` | 入参 `toolSet` → `toolStep`；`additionalContexts` 回填 inbox |
| parallel 默认上限 10 | `dsh-agent-loop/src/constants.ts:6` | `dsh-tools/src/batch.ts:24`（`constants.ts:6` 为转发） | 值不变 |
| 默认 exclusive，只有 true 才 parallel | `dsh-tools/src/pipeline.ts:106-115` | `:170-180` | `resolveExecution()` 进 `try`：lookup 抛错也 exclusive |
| 并行结果 model order | `dsh-tools/lib/types/batch.js:82-89,106-118` | `dsh-tools/src/batch.ts:70-130` | `lib/types/batch.js` 已删 |
| `session/event` 同步、post-commit、按 seq / 禁止重入 | `dsh-session/src/index.ts:972-992,952-963` | `dsh-session-store/src/index.ts:481-501,461-473`（逐监听器隔离 `:61-79`） | `dsh-session` 不再是插件；语义不变 |
| content 形状 / 空消息（`deriveEventMessage`） | `dsh-session/lib/index.js:225-226` | `dsh-session/src/surface.ts:120,141` | 搬家；空 content 仍返回 `null` |
| 空响应归一化 | `dsh-llm-deepseek/lib/index.js:2073`；`dsh-llm-pi-ai/lib/index.js:1510-1516` | `dsh-llm-deepseek/src/translate.ts:180`；`dsh-llm-pi-ai/src/stream.ts:195-199` | 源码拆分；`EMPTY_RESPONSE` 不变 |
| 事件时间 = append 时间 | `dsh-session/lib/index.js:1380-1388` | `dsh-session-store/src/index.ts:200,448` | 仍 `Date.now()` |
| `assistant/message` / `assistant/attempt` 结构 | `dsh-session/lib/types/types.d.ts:338-355` | `dsh-session/src/types.ts:341-355` | 字段不变 |
| live stream 发射 / attempt·message append | `dsh-agent-loop/lib/index.js:886,903-975` | `dsh-agent-loop/src/agent.ts:468,481-565` | 逻辑不变 |
| `agent/assistant-stream` 帧类型 | `dsh-agent/lib/types/runtime-types.d.ts:132-163,394-406` | `dsh-agent/src/runtime-types.ts:155-180,400` | 不变 |
| aborted-before-dispatch 文案 | `dsh-tools/lib/pipeline.js:185-210,375-410` | `dsh-tools/src/pipeline.ts:905-908` | `lib/pipeline.js` 现为 re-export 壳 |
| `agent/status` 是 emit、无 seq | `dsh-agent/src/dispatch.ts:119-137` | `:120-137` | 不跟 Cordis `ctx.emit()` 的 AggregateError 变更；另：被注销监听器不再执行（`@deepseek-ai/cordis/src/events.ts:207-216`） |
| bash 渲染字段 | `dsh-tool-bash/lib/index.js:253-293`；`dsh-shell/lib/index.js:31-46`；`dsh-tool-bash/src/render.ts:18-39` | `dsh-tool-bash/src/index.ts:144-184`；`dsh-shell/src/render.ts:13-43`；`dsh-tool-bash/src/render.ts:58-62` | 搬家 |
| read/write/edit 渲染字段 / 结构化 meta | `dsh-tool-fs/lib/index.js:360-393,617-641,1534-1555`；`:324,594,1400` | `lib/index.js:628-660`（write）、`:1550-1592`（edit）、`:353`（read meta）、`:475`（`diffsFromMeta`）；源码 `src/read.ts:190,214`、`write.ts:134`、`edit.ts:152,162` | 源码按工具拆分 |
| glob/grep 渲染 meta | `dsh-tool-fs-search/lib/index.js:681-700,725-731,1018-1044` | `dsh-tool-fs-search/src/glob.ts:292,365-367`、`grep.ts:253`、`presentation.ts` | 源码拆分 |
| bash meta 只有 cwd | `dsh-tool-bash/lib/index.js:678` | `dsh-tool-bash/src/index.ts:598` | 不变 |
| `tool-jobs` user message / 不通知条件 | `dsh-tool-jobs/lib/index.js:328-338`；`src/index.ts:370-429,398-410,269-274` | `lib/index.js:186-196`；`src/index.ts:372-431,400-412,270-276` | 行号漂移 |
| `subagent-settled` 投递决策 / `sendWaking` | `dsh-subagent/lib/index.js:2185-2220,1795-1822` | `dsh-subagent/src/manager.ts:1323-1338,849-861` | 源码拆分 |
| inbox 领取 / `claimed`·`discarded` 发射点 / `clear()`·`splice()` | `dsh-agent-loop/src/inbox.ts:108-112,111,225,97-99,186-225` | `:201-207,205,311,189-193,280-317` | 行号漂移 |
| 异步 `user/message` append / next-step 阻止 turn 结束 / preStep claim | `dsh-agent-loop/src/agent.ts:469-483,400-407,293` | `:449-458,415,290` | 行号漂移 |
| inbox splice 规范（README） | `dsh-agent-loop/README.zh.md:71` | `:48` | README 重写；`:117` 新增 `returnClaims` 段 |
| 手动压缩 idle / `runMaintenance` 约定 | `dsh-agent/src/runtime-types.ts:224-232`；`dsh-agent-loop/src/agent.ts:204-225,226-252` | `:223-232`；`:201-222,232-254` | 行号漂移 |
| **自动压缩钩子** | `dsh-compaction-basic/src/index.ts:151-250` | `:181-285` | **`agent/request` 不再是压缩入口**（hook 已 `@deprecated`，`dsh-agent/src/runtime-types.ts:363-374`） |
| compaction start/summary/end 保序 / 至多一次 end / 未配对 start 锁 | `dsh-compaction-basic/src/region.ts:210,221-251,471-522,236-250,308-320,566-600` | `:211,222-252,477-528,237-251,309-321,572-606` | 行号漂移；解锁条件不变（空 seed 变更无影响） |
| compaction 事件 payload | `dsh-compaction/src/types.ts:21-75` | `:24-89` | 字段不变 |
| `request/context` 去重 / `requestContext()` 折叠 | `dsh-agent-loop/src/agent.ts:723-728`；`dsh-session/lib/index.js:1708-1714` | `:699-704`；`dsh-session-store/src/index.ts:534` | 搬家 |
| **ctx wire view 读取入口** | `dsh-session-projection/src/index.ts:514-525,473-481`；`lib/types/index.d.ts:141-146` | `snapshot()` `:586-590` **已 `@deprecated`** → `getProjections()` `:560-580`；`onChanged` `:516-524`；`lib/types/index.d.ts:165-179` | **返回多出 `meta` 与可选 `error`**（unit 的 `apply` 抛错不再让读取失败）；`onChanged` 改为每个 driven event 一帧 |
| ctx 来源（`contextPressure()` / projectedTokens） | `dsh-token-meter/src/index.ts:122-131`；`usage-projection.ts:67-75,160-211` | `:121-127`；`:67-75,166-213` | 不变，便捷方法仍拿不到 `projectedTokens` |
| dsh-tui 订阅两条 / translator / presenter 调用 | `TUI/lib/types/dsh-adapter/backend/session.js:254-272`；`translate.js:145-157,400-419,229-275,337-341` | `chunks/chunk-IGTC5ICZ.js:3650,3802`；`:3541,3584,6109-6175`；`:3331-3348`；`:1712-1713` | 路径失效，行为不变 |
| 思考边界/计时 / 思考显示 / 折叠设置 | `projection.js:235-263,403-410,503-545,598-611,962-972`；`AssistantThinkingMessage.js:30,49-56`；`settings/definitions.js:505-518` | `chunk-IGTC5ICZ.js:5901-5914,5925-5936,6027,6167,6406`；`chunks/chunk-W5WWQMDH.js:1576`；`chunks/chunk-VCSHXAQI.js:570,818` | 不变 |
| 工具卡创建/更新 / 通用 fallback / 参数·输出截断 / search·present 卡 | `projection.js:798-850,854-940`；`AssistantToolUseMessage.js:737-762,932-948,160-174,565-585`；`transcript.js:3-4,16-18,249-272`；`present-tool.js:43-97`；`projection-helpers.js:6-18` | `chunk-IGTC5ICZ.js:6285,1781-1792,2866-2910,3303-3304,2687-2699`；`chunk-W5WWQMDH.js:2226-2230,2591-2602,1042,2620,2884-2890`；`chunk-IGTC5ICZ.js:1770-1779` | 不变；参数“压空白 + 160 字符”截断未在 0.21.3 定位到 |
| tps / ttft / ctx 公式 / `tps: false` | `projection.js:437-449,619-641,975-993`；`trajectory/projection.js:156-170,286`；`context-occupancy.js:99-101,162-177` | `chunk-IGTC5ICZ.js:6074-6076,6183-6184,6420,6585-6587`；`chunks/chunk-HNF7XZTQ.js:236-245`；`chunks/chunk-B7QTI5TL.js:207`、`chunks/chunk-ASWVSN3G.js:16,152` | 不变 |
| Enter/steer/followup / pending retire / 插话失败 | `PromptInput.js:1938-1955`；`input-actions.js:10-57`；`session.js:237-238,325-328`；`binding-feed.js:73-88` | `chunk-IGTC5ICZ.js:3836-3837,3784-3785` | 不变 |
| Esc 分层（审批 / 问卷 / 中断 / dock / 取消压缩） | `Chat.js:5686-5718,5698-5706,5728-5777`；`ApprovalPanel.js:158-182`；`AskUserQuestionPanel.js:437-444`；`input-actions.js:123-243`；`compaction.js:18-22,211` | `plugin.js:24022,24040,2169-2175,2339`；`chunks/chunk-65SMHX5F.js:7,85,94`；`chunks/chunk-F4QXEEO6.js:1028,1032`；`chunk-IGTC5ICZ.js:3723-3733,3845`；`chunks/extensions-5IXX4WWY.js:2291,2343` | 不变 |
| `/new` 运行中拒绝 / `/resume` park·重放 / 压缩中切换 | `session-switch.js:101-116,140-186`；`session-resume.js:126-155,246-250,365-408`；`compaction.js:17-35,205-221` | `chunks/chunk-CK54PSTV.js:222`、`chunks/chunk-ZGRUS63J.js:346`；`plugin.js:4317-4325`；`chunks/extensions-5IXX4WWY.js:1854-1882,2240`；`chunk-IGTC5ICZ.js:903` | 不变 |
| 运行中模型/effort/权限 / 命令名正则 | `model-switch.js:10-14,39-43`；`model-actions.js:199-208`；`commands.js:380-386`；`dsh-permission-presets/lib/types/index.js:184-200` | `chunks/chunk-CK54PSTV.js:225,270`；`chunks/chunk-ZGRUS63J.js:363`；`dsh-agent/src/runtime-types.ts:56-70`；`dsh-permission-presets/lib/types/index.js:184-200`（仍有效） | 不变 |
| 窗口/偏好（guardedFlush / hasPrompt / workspaceRoot / sessionMounts / 启动器） | `fresh-agent.js:169-245`；`workspaceCounts.js:3-15`；`workspaceRoot.js:23-41`；`sessionMounts.js:1-20`；`TUI/bin/dsh-tui.js:79`；`dsh-session-persistence-jsonl/src/index.ts:353-380` | `chunk-IGTC5ICZ.js:4636-4662`；`chunks/chunk-HQY4OBLN.js:16`；`plugin.js:7203-7225`；`chunks/chunk-WFZ7UMB3.js:26`；`TUI/bin/dsh-tui.js:1105-1141`；`:341-346,452-456,476-481,587-589` | 不变；`DSH/docs/subsystems/credentials.md:143`（`.credentials.yaml`）在新版文档已不存在 |

未找到：

- 可实时订阅的 `assistant/delta` / `assistant/stream` session 事件；
- `assistant/chunk` 的实时发射（仅旧格式迁移）；
- `agent.followup` 的 stream 回调；
- dsh-tui 用事件时间戳计算思考时长（它用 `Date.now()`）；
- dsh-tui 回放时显示思考时长；
- dsh-tui 的 `/stop`、`/cancel`、`/sessions`、`/whoami` 命令；
- dsh-tui 对 `agent/inbox/spliced`/`inserted` 的订阅或“插话成功”二次 toast。
