# DSH / dsh-tui 研究证据索引

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。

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
| compaction 事件 payload | `DSH/node_modules/@deepseek-ai/dsh-compaction/src/types.ts:21-75` |
| 成功压缩顺序/锁 | `DSH/node_modules/@deepseek-ai/dsh-compaction/README.zh.md:73,95` |
| 手动压缩 idle / runMaintenance | `DSH/node_modules/@deepseek-ai/dsh-compaction/src/index.ts:142-151`；`dsh-agent/src/runtime-types.ts:224-232` |
| 自动压缩钩子 | `DSH/node_modules/@deepseek-ai/dsh-compaction-basic/src/index.ts:151-250` |
| `compact-checkpoint` source | `DSH/node_modules/@deepseek-ai/dsh-compaction/src/checkpoint.ts:30-50`；`dsh-compaction-basic/src/region.ts:412` |
| `agent/error` payload | `DSH/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:430` |
| `subagent-settled` source | `DSH/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:486` |
| Enter/steer/followup | `TUI/lib/types/components/PromptInput.js:1938-1955`；`TUI/lib/types/dsh-adapter/channel/input-actions.js:10-57` |
| steer 插入/claim | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:171-190,289-293`；`inbox.ts:108-113` |
| Esc 分层 | `TUI/lib/types/screens/Chat.js:5686-5718`；`ApprovalPanel.js:158-182`；`AskUserQuestionPanel.js:437-444` |
| `/new` 运行中拒绝 | `TUI/lib/types/dsh-adapter/channel/core/session-switch.js:101-116` |
| `/resume` park/重放 | `TUI/lib/types/dsh-adapter/channel/session-resume.js:126-155,246-250`；`session-reset.js:7-17` |
| 运行中模型/effort/权限 | `TUI/lib/types/dsh-adapter/channel/model-switch.js:10-14`；`model-actions.js:199-208`；`DSH/dsh-permission-presets/lib/types/index.js:184-200` |
| agent dispose teardown / keepInbox | `DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/index.ts:506-520,540,640-649`（成功初始化后 `publication` 清空；`cancel({ kind: 'disposed' }, { keepInbox: !ready })` 在首个 await 前同步执行；`ready=true` 时清空 inbox，初始化失败路径 `:645` 用 `keepInbox:true`）；`.../dsh-agent-loop/src/agent.ts:192-194`（`!keepInbox → inbox.clear()`）；`.../dsh-agent/src/index.ts:511-538`（detach → `agent/disposed`） |
| manual `compactNow` 同步 append `compaction/start` | `DSH/node_modules/@deepseek-ai/dsh-compaction-basic/src/index.ts:407-438`；`.../dsh-agent-loop/src/agent.ts:204-220`（`runMaintenance` 同步 setPhase 后同步进入 job）；`.../dsh-compaction-basic/src/region.ts:204-223`（append 在 :210，首个 await 在 :223） |

未找到：

- 可实时订阅的 `assistant/delta` / `assistant/stream` session 事件；
- `assistant/chunk` 的实时发射（仅旧格式迁移）；
- `agent.followup` 的 stream 回调；
- dsh-tui 用事件时间戳计算思考时长（它用 `Date.now()`）；
- dsh-tui 回放时显示思考时长；
- dsh-tui 的 `/stop`、`/cancel`、`/sessions`、`/whoami` 命令；
- dsh-tui 对 `agent/inbox/spliced`/`inserted` 的订阅或“插话成功”二次 toast。
