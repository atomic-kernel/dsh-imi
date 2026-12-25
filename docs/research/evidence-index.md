# DSH / dsh-tui 研究证据索引

> 研究记录，按 DSH dsh-v0.4.0-alpha.1（`DSH` = /tmp/dsh-tag，git tag `dsh-v0.4.0-alpha.1` 的 checkout）与
> dsh-tui v0.21.3（`TUI` = /tmp/dsh-TUI，git tag `v0.21.3` 的 checkout）写成（2026-12-24）：下表逐行取
> 各文的最终引用（行号以各文为准，已在 tag checkout 验证）。引用格式见 [README](README.md)
> （`DSH/packages/…/src/文件.ts:行`、`TUI/src/文件.ts:行`，外部依赖写包相对路径）；接口有变动的版本事实
> 见各文「版本沿革」一节。

| 主题 | 位置 |
|---|---|
| `assistant/message` / `assistant/attempt` 结构（stream/usage/interrupted） | `DSH/packages/core/session/src/types.ts:342-356` |
| 取消/中断处理（中断落定只保留非空前缀） | `DSH/packages/core/agent-loop/src/agent.ts:490-553`（中断分支 `:512-553`）；工具批次取消 drain + synthetic 结果 `DSH/packages/core/tools/src/batch.ts:214-225,238-275` |
| per-step 结算（assistant/message 先于工具执行；batch 未 settle 则 step 不结束） | `DSH/packages/core/agent-loop/src/agent.ts:578-608`；`DSH/packages/core/tools/src/index.ts:539-586` |
| content 形状 / 空消息（`deriveEventMessage` 空 content 返回 `null`） | `DSH/packages/llm/llm/src/assembler.ts:135-140,169-181,187-189`；`DSH/packages/core/session/src/surface.ts:120,141` |
| 空响应归一化（`EMPTY_RESPONSE` → `assistant/attempt`） | `DSH/packages/llm/llm-deepseek/src/translate.ts:184`；`DSH/packages/llm/llm-pi-ai/src/stream.ts:193-204` |
| 工具调用顺序 / aborted-before-dispatch 文案 | `DSH/packages/core/tools/src/pipeline.ts:884-895`；`DSH/docs/agent-lifecycle.md:54-68,92` |
| 事件时间 = append 时间（`Date.now()`） | `DSH/packages/core/session-store/src/index.ts:200,448` |
| `session/event` 同步、post-commit、按 seq / 禁止重入 / 监听器隔离 | `DSH/packages/core/session-store/src/index.ts:461-474,481-505`（隔离 `:62-80`）；`DSH/packages/core/session/src/index.ts:62-75` |
| `agent/status` 是 emit、无 seq；只在状态变化时发（running/idle 交替） | `DSH/packages/core/agent/src/dispatch.ts:104-121`；`DSH/packages/core/agent/src/runtime-types.ts:344-353`；`DSH/packages/core/agent-loop/src/agent.ts:154-166,249-258,276-289,412-419`；cordis 注销监听器不再执行 `DSH/vendor/cordis/src/events.ts:207-216` |
| live `agent/assistant-stream` 帧（start/chunk/end、`outcome`） | `DSH/packages/core/agent/src/runtime-types.ts:190-222,295-308,465-469`；`DSH/packages/core/agent-loop/src/agent.ts:473`；`DSH/packages/core/agent-loop/src/assistant-stream.ts:79-110` |
| stream chunk 类型（`StreamChunk`） | `DSH/packages/llm/llm/src/types.ts:505` |
| timed stream 重建（compact record / `expandAssistantStream` / 首 token） | `DSH/packages/llm/llm/src/assistant-stream.ts:19-43,201-236,249-261,311,332-337` |
| 一个 assistant message 可多 block | `DSH/packages/llm/llm/src/assembler.ts:38-208` |
| `tool/result` 可无对应 `tool/call`（合成 closer） | `DSH/packages/core/session/src/repair.ts:157-197`；调用点 `DSH/packages/core/agent-loop/src/agent.ts:355-377` |
| 工具结果字段/callId / `tool/result.meta` 持久化（opaque、JSON-serializable、replay 安全） | `DSH/packages/core/session/src/types.ts:362-390`；`DSH/packages/llm/llm/src/message.ts:198-205`（`ToolResultMessage`） |
| dsh-tui 订阅两条（`claimed`/`discarded`；pending 行的 retire 点） | `TUI/src/dsh-adapter/backend/session.ts:279-292`；`TUI/src/dsh-adapter/channel/core/binding-feed.ts:138-146,178` |
| dsh-tui translator（reasoning delta 过滤 / presenter / `assistant/chunk` 兼容） | `TUI/src/dsh-adapter/backend/translate.ts:218-231,297-345,552-568` |
| 思考边界/计时（四级判定、wall-clock、复活回填） | `TUI/src/channel/projection.ts:111-113,343-410,513-515,641-659,714-724,911-940,1077-1085` |
| 思考显示 / 折叠设置 | `TUI/src/components/messages/AssistantThinkingMessage.tsx:107-108`；`TUI/src/settings/definitions.ts:542-553` |
| 工具 card 类型（presenter 声明） | `DSH/packages/core/tools/src/presentation.ts:46,140`（`WebResultView` `:347`）；TUI `files` card `TUI/src/adapter/ports/channel-view.ts:233,291` |
| bash 渲染字段 / meta 只有 `cwd` / pwsh 标记同形（`parseExitStatus` 共用） | `DSH/packages/shell/tool-bash/src/index.ts:140-158,163-177,574`；`DSH/packages/shell/tool-bash/src/render.ts:56-63`；`DSH/packages/shell/shell/src/render.ts:37-43`；pwsh `DSH/packages/shell/tool-pwsh/src/render.ts:64-80` |
| read/write/edit 渲染字段与结构化 meta | `DSH/packages/fs/tool-fs/src/read.ts:147-157,190-216,214-227`；`write.ts:135-150`；`edit.ts:153-167`；`diff.ts:35,76` |
| glob/grep 渲染 meta / search card | `DSH/packages/fs/tool-fs-search/src/glob.ts:292,365-367`；`grep.ts:247`；`presentation.ts:41-42`；`TUI/src/components/messages/AssistantToolUseMessage.tsx:704-723` |
| 工具卡创建/更新（`applyToolCall` / `applyToolResult`，`running \| ok \| error` 三态） | `TUI/src/channel/projection.ts:911-968,969-1050`（三态 `:954,1011-1039`） |
| 通用 fallback 格式 / 参数与输出截断 | `TUI/src/channel/transcript.ts:4,29-32`（压空白 + `ARGS_PREVIEW_LIMIT = 160`）；`TUI/src/dsh-adapter/channel/transcript.ts:206-208,297-312`；`TUI/src/components/messages/AssistantToolUseMessage.tsx:292,295,1266,1286-1297,752`；`TUI/src/utils/fold-long-lines.ts:21` |
| present 卡 / job 工具只有 `presentCall` | `TUI/src/dsh-adapter/present-tool.ts:59-62,100-109`；`DSH/packages/jobs/tool-jobs/src/index.ts:528,551,597` |
| ask_user_question / todo_write 特殊卡；subagent 名单 | `TUI/src/channel/projection.ts:918-924,926-933`；`TUI/src/dsh-adapter/channel/projection-helpers.ts:7-18` |
| 并行结果 model order / 默认 exclusive / parallel 上限 10 | `DSH/packages/core/tools/src/batch.ts:19,104-110,133-150`；`DSH/packages/core/tools/src/pipeline.ts:170-181`；`DSH/packages/core/tools/src/contracts.ts:143-154` |
| 工具超时/取消（`ToolTimeoutError` 等只是 error 文本） | `DSH/packages/guard/timeout-policy/src/index.ts:25,46` |
| tps 公式（turn 级；默认底栏 `tps: false`） | `TUI/src/channel/projection.ts:36,564-579,730-758,1088-1105`；`TUI/src/tuiDisplayPrefs.ts:20-36`；`TUI/src/screens/StatusMetrics.ts:662-680` |
| ttft 公式（per-step、首条 record、first-wins） | `TUI/src/dsh-adapter/trajectory/aggregate.ts:224-233`；`TUI/src/dsh-adapter/trajectory/projection.ts:264-276,434`；`TUI/src/dsh-adapter/trajectory/guards.ts:188-205` |
| ctx 来源 / 上下文窗口（`used = projectedTokens ?? pressureTokens`；window 取 `request/context`） | `TUI/src/dsh-adapter/context-occupancy.ts:171-173,233-253`；`TUI/src/tuiDisplayPrefs.ts:280-292`；`DSH/docs/subsystems/token-meter.zh.md:58,77-90` |
| ctx wire view 读取入口（`getProjections` / `onChanged` / `projectedTokens`） | `DSH/packages/llm/token-meter/src/index.ts:121-127`；`DSH/packages/llm/token-meter/src/usage-projection.ts:67-75,208-214`；`DSH/packages/session/session-projection/src/index.ts:540-558,199-213,495-503` |
| `request/context` 去重 / `requestContext()` 折叠 | `DSH/packages/core/agent-loop/src/agent.ts:715-726`；`DSH/packages/core/session-store/src/index.ts:544-550` |
| 窗口/偏好（guardedFlush / hasPrompt / workspaceRoot / sessionMounts / 启动器 / 偏好三种写法） | `TUI/src/dsh-adapter/fresh-agent.ts:205-338,345-380`；`TUI/src/sessions/workspaceCounts.ts:18-19`；`TUI/src/utils/workspaceRoot.ts:25-55`；`TUI/src/sessionMounts.ts:1-12`；`TUI/bin/dsh-tui.js:83,1157-1187`；`DSH/packages/session/session-persistence-jsonl/src/index.ts:348-352,486-524` |
| job 事件 log-only | `DSH/packages/jobs/jobs/src/types.ts:56-64`；`DSH/packages/jobs/jobs-local/src/index.ts:482` |
| `tool-jobs` 完成通知 / 唤醒与不唤醒 / 不通知条件 | `DSH/packages/jobs/tool-jobs/src/index.ts:265-270,359-401,402-420`；`DSH/packages/jobs/tool-jobs/README.zh.md:64-70,95-103,171-178` |
| inbox splice 规范（README）/ 事件类型 | `DSH/packages/core/agent-loop/README.zh.md:48`；`DSH/packages/core/agent/src/types.ts:110-118`；`DSH/packages/core/session/src/known-event-types.ts:25` |
| `agent/inbox/claimed` / `discarded` 发射点 / `clear()`·`splice()` | `DSH/packages/core/agent-loop/src/inbox.ts:190,201-207,311`；`DSH/packages/core/agent/src/runtime-types.ts:394,402` |
| claim 后 reject/rewrite 无 discarded（pre-step 拒绝弃置已 claim） | `DSH/packages/core/agent/src/runtime-types.ts:385-394`；`DSH/packages/core/agent-loop/src/agent.ts:341-344`；`DSH/packages/core/agent/src/consumed-work.ts:40-49` |
| 排队消息撤回与两种中断（撤回收据协议） | `TUI/src/dsh-adapter/channel/input-actions.ts:128-147,160-283`；`TUI/src/dsh-adapter/backend/session.ts:96,110-119,206-221,372-384`；`TUI/guide/dsh-tui-guide/interaction.md:331-341` |
| 回合异常后的 inbox（`returnClaims` 回填 next-turn 队首 / interrupted 恢复；异步 `user/message` 的 append） | `DSH/packages/core/agent-loop/src/agent.ts:395-410,450-464`；`DSH/packages/core/agent-loop/src/inbox.ts:164-180`；`DSH/packages/core/agent-loop/src/index.ts:379` |
| `subagent-settled` source / 投递决策 / `sendWaking` | `DSH/packages/subagent/subagent/src/continuation-messages.ts:29-39`；`DSH/packages/subagent/subagent/src/manager.ts:825-834,853-866,1317-1339` |
| `agent/error` payload | `DSH/packages/core/agent/src/runtime-types.ts:499` |
| Agent preset 名册 / preset-patch / `/preset` / `switchPreset` / 宿主 `agentPresets` 服务面 | `TUI/src/dsh-adapter/bundled-presets.ts:12-13,76-88,145-251`；`TUI/src/preset-patch.ts:12-24`；`TUI/src/screens/Chat.tsx:3470-3519`；`TUI/src/dsh-adapter/channel/model-actions.ts:379-435`；`DSH/packages/preset/agent-preset-registry/src/index.ts:124,220,248,325,404,422`；详见 [Agent preset](dsh-tui-presets.md) |
| Computer Use 行 / 开关（`blockSystemInput`）/ 审批 / config editor | `DSH/packages/bundle/web-app/cua.patch.yml:1-32`；`DSH/packages/computer-use/cua/src/index.ts:263-267,666-683`；`DSH/packages/computer-use/cua/src/system-input.ts:25-31`；`DSH/packages/boot/config-editor/src/index.ts:215-254`；详见 [Computer Use 栈](dsh-cua.md) |
| compaction 事件 payload | `DSH/packages/compaction/compaction/src/types.ts:30-113` |
| 成功压缩顺序/锁 | `DSH/packages/compaction/compaction/README.zh.md:73,95` |
| 手动压缩 idle / `runMaintenance` / compactNow 同步 append `compaction/start` | `DSH/packages/compaction/compaction/src/index.ts:137-146`；`DSH/packages/core/agent/src/runtime-types.ts:259-267`；`DSH/packages/core/agent-loop/src/agent.ts:206-227,237-259`；`DSH/packages/compaction/compaction-basic/src/region.ts:288,313-315,726-768` |
| 自动压缩钩子（pre-step / request-finish；`agent/request` 已 `@deprecated`） | `DSH/packages/compaction/compaction-basic/src/index.ts:182-295`；`DSH/packages/core/agent/src/runtime-types.ts:424-439` |
| `compact-checkpoint` source | `DSH/packages/compaction/compaction/src/checkpoint.ts:23-32`；`DSH/packages/compaction/compaction-basic/src/region.ts:636` |
| 工具结果修剪：`compaction/prune` + 替换 `tool/result`（`surfaceOp: replace`） | `DSH/packages/compaction/compaction-basic/src/index.ts:365-366,418-494`；`DSH/packages/compaction/compaction-tool-result-pruner/src/index.ts:142-190`；`DSH/packages/core/agent-loop/src/agent.ts:366-373`（正常结果为 `'append'`）；详见 `dsh-compaction-events.md` §2.6 |
| compaction start/summary/end 保序 / end 至多一次 / 未配对 start 锁压缩不锁 turn | `DSH/packages/compaction/compaction-basic/src/region.ts:288,313-326,386-399,726-768,827-860`；`DSH/packages/core/session-store/src/index.ts:461-474,481-505` |
| 压缩期间无 step/turn 事件与状态翻转 | `DSH/packages/core/agent-loop/src/agent.ts:164,215,221,251,285,329,353,380,415`；`DSH/packages/compaction/compaction-basic/src/index.ts:355-395,418-494` |
| compaction/summary 时刻 ctx 投影不变、替换随 checkpoint 生效 | `DSH/packages/llm/token-meter/src/surface-projection.ts:54-74`；`DSH/packages/llm/token-meter/src/usage-projection.ts:151-213` |
| Enter/steer/followup（命令优先、Tab 排队、Ctrl+Enter 打断；插话失败 toast `send-failed`） | `TUI/src/components/PromptInput.tsx:2070-2095,2288-2300,3003-3009`；`TUI/src/dsh-adapter/channel/input-actions.ts:49-77,82-95,393-467`；`TUI/src/dsh-adapter/channel/input-delivery.ts:437-444`；`TUI/src/dsh-adapter/backend/session.ts:354-368` |
| steer 插入/claim；`next-turn` 只在 turn 首个 preStep 被 claim（`turn/start` 先于 `claimed`） | `DSH/packages/core/agent/src/runtime-types.ts:293-304`；`DSH/packages/core/agent-loop/src/agent.ts:177-183,291-295,335-340,412-419`；`DSH/packages/core/agent-loop/src/inbox.ts:203-204` |
| Esc 分层（审批/问卷/中断/双击回退/取消压缩） | `TUI/src/screens/Chat.tsx:6321-6362,6533-6556`；`TUI/src/components/approvals/ApprovalPanel.tsx:205-208`；`TUI/src/components/questions/AskUserQuestionPanel.tsx:564-571`；`TUI/src/components/PromptInput.tsx:3606-3638`；`TUI/src/dsh-adapter/channel/compaction.ts:49-66` |
| `/new` 运行中拒绝 / `/resume` park/重放 / 压缩中切换 | `TUI/src/dsh-adapter/channel/core/session-switch.ts:236-239`；`TUI/src/dsh-adapter/channel/session-resume.ts:225-253`；`TUI/src/dsh-adapter/channel/session-reset.ts:41`；`TUI/src/dsh-adapter/channel/compaction.ts:49-66` |
| 运行中模型/effort/权限 / 命令名正则 | `TUI/src/dsh-adapter/channel/model-switch.ts:30,43`；`TUI/src/dsh-adapter/channel/model-actions.ts:257-268`；`DSH/packages/interaction/permission-presets/src/index.ts:272-297`；`TUI/src/commands.ts:453-458` |
| agent dispose teardown / keepInbox | `DSH/packages/core/agent-loop/src/index.ts:243-275,395-399`（`cancel({ kind: 'disposed' }, { keepInbox: !ready })`；初始化失败 `:395` `keepInbox: true`）；`DSH/packages/core/agent-loop/src/agent.ts:194-196`（`!keepInbox → inbox.clear()`）；`DSH/packages/core/agent/src/index.ts:429-466`（detach → `agent/disposed`） |
| `ctx.agents.turnBoundaryOf` 投影（`turn/start` 置 `openTurnStartSeq`、`turn/end` 置 null） | `DSH/packages/core/agent/src/index.ts:261-263`；`DSH/packages/core/agent/src/projection.ts:11-17,26-29,33-43` |
| /rewind 入口/选择器/执行（双击 Esc；cancel+30s；回填输入框） | `TUI/src/screens/Chat.tsx:3996-4001,4943-4997`；`TUI/src/components/RewindPicker.tsx:64-174`；`TUI/src/dsh-adapter/channel/session-rewind.ts:24-36,59-67,97-133`；详见 [会话树、分叉与时间回溯](dsh-tui-tree-fork-rewind.md) |
| /fork（运行中硬拒绝、detached、标题写、恢复命令串） | `TUI/src/screens/Chat.tsx:4009-4016`；`TUI/src/dsh-adapter/channel/session-fork.ts:40-43,46-125`；`TUI/src/dsh-adapter/compat/sessionLog.ts:1259-1280` |
| /tree 三动作全部 create-with-seed+切换（含 adopt=rewindToNode 分支末端） | `TUI/src/screens/SessionTree.tsx:270-292,331-348`；`TUI/src/dsh-adapter/channel/session-tree-actions.ts:127-178` |
| 切口算法 turnBoundary/rewindTarget/forkTarget（非 user 行回退≡分叉） | `TUI/src/dsh-adapter/sessionTree.ts:199-209,247-273,291-309,359-375,576-601` |
| seed 构造（sliceLiveSessionSeed/liveSessionCreateOptions/end-seed 标记/合成闭合） | `TUI/src/dsh-adapter/compat/liveSession.ts:66-77,145-176,178-207,210-242,262-279`；`DSH/packages/core/session/src/fork.ts:21-30`；补标记 `DSH/packages/core/session-store/src/index.ts:270-281`、`DSH/packages/session/session-data-persisted/src/index.ts:29-48` |
| 家族枚举（persistence 纯读、cwd 过滤、24/200k 预算） | `TUI/src/dsh-adapter/sessions/list.ts:94-110`；`TUI/src/dsh-adapter/channel/session-tree.ts:23-66,180-190,288-476` |
| CreateAgentOptions（低层 seed 已移除；`meta.origin` 为 `SessionOrigin` 三值） | `DSH/packages/core/agent/src/index.ts:70-84,165-170,374-383,406-423`；`DSH/packages/core/session/src/types.ts:98-153,155` |
| seed 事件不在 session/event 发布、turn/end reason `forked` 仅合成 | `DSH/packages/core/session/src/session.ts:51`；`DSH/packages/core/session/src/types.ts:202-234` |
| 宿主分叉上层接口（data.fork/buildForkCreation/INVALID_BOUNDARY/parentSource；各切点宿主自动补的闭合） | `DSH/packages/core/session-data/src/data.ts:151-159,229-231,286-301,323-364`；`DSH/packages/session/session-data-persisted/src/data.ts:84-87`；`DSH/packages/session/session-persistence-jsonl/src/index.ts:486-531`；`DSH/packages/core/session/src/fork.ts:21-30`；详见 [分叉接口与 inbox 领取](dsh-fork-api-and-inbox-claims.md) |
| inbox 领取事件位置（preStep 首写、紧跟 turn/start 或 step/end；压缩在领取后） | `DSH/packages/core/agent-loop/src/agent.ts:295,303,353,384`；`DSH/packages/core/agent-loop/src/inbox.ts:201-206,280-316`；`DSH/packages/compaction/compaction-basic/src/index.ts:192-228`；详见 [分叉接口与 inbox 领取](dsh-fork-api-and-inbox-claims.md) |
| profile 模块解析（宿主依赖闭包 + 解析器拦截）与兼容门 | `DSH/packages/boot/app-boot/src/profile.ts:199-204,327-384,401-436`；`DSH/packages/boot/app-boot/src/profile-resolution/resolver.ts:858-1088,1095-1101`；`DSH/packages/boot/app-boot/src/plugin-compatibility.ts:87-102`；详见 [profile 解析](dsh-profile-resolution.md) |
| 附件三条链路（输入图片/输入文件/输出图片，`ctx.attachments`） | `DSH/packages/attachment/attachment/src/index.ts`；`DSH/packages/api/session-controller/src/commands.ts:373-420`；`DSH/packages/llm/llm-deepseek/src/images.ts:44-66`；详见 [图片 / 文件附件](dsh-attachments.md) |

未找到（以下均为确认不存在或确认不成立的项，佐证见各文）：

- 可实时订阅的 `assistant/delta` / `assistant/stream` session 事件（[assistant 输出通道](dsh-output-channels.md) §1：不存在，逐 token 通道是 live `agent/assistant-stream`）；
- `assistant/chunk` 的实时发射（仅 `dsh-session-format-v0-to-v1` / `v1-to-v2` 迁移代码使用）；
- `agent.followup` / `agent.steer` 的 stream 回调（[assistant 输出通道](dsh-output-channels.md) §2）；
- dsh-tui 用事件时间戳计算思考时长（[思考显示与计时](dsh-tui-thinking.md) §3：确认用本地 wall clock `Date.now()`）；
- dsh-tui 回放时显示思考时长（[思考显示与计时](dsh-tui-thinking.md) §3：`/resume` 重建的行无 `durationMs`，历史不显示）；
- dsh-tui 的 `/stop`、`/cancel`、`/sessions`、`/whoami` 命令（[输入、插话、Esc 与会话切换](dsh-tui-input-sessions.md) §3/§6：不存在，输入按未知命令处理）；
- dsh-tui 对 `agent/inbox/spliced`/`inserted` 的订阅或“插话成功”二次 toast（[输入、插话、Esc 与会话切换](dsh-tui-input-sessions.md) §2/§8：backend 只订 `claimed`/`discarded`）。
