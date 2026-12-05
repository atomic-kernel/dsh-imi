# 需求定义记录（待审核）

> 本轮按“参考 dsh-tui、尽可能简单、复杂的不做”把剩余需求定义完了。
> 用户可见行为已经写进各需求文档；下面是对照表，方便直接审核。
> 本文件是审阅快照，不是规范；与各需求文档冲突时以需求文档为准。
> 若无异议，本文件可以只保留“明确不做”和“验收待补”。

## 1. 本轮定义

### 输入与命令

- 斜杠输入先查 **skills**，再查核心命令；命中即执行；都未命中才按普通文本处理。
- `/whoami` 删除；不扩展 backend 身份接口。
- 未注册 `/xxx` 不报错，running 时当插话，空闲时当 followup。
- `/stop`、`/cancel` 删除，统一 `/esc`。

### `/esc`

- 一次 `/esc` = 按一次 Esc 键，分层：审批 > 问卷 > 中断 turn > 取消 idle 手动压缩 > 无动作。
- 审批：拒绝，回 `[审批] 已拒绝。`
- 问卷第一页：取消整批，回 `[问卷] 已取消。`
- 问卷后续页：返回上一页，回 `[问卷] 回到第 <n> 题。` 并重发上一页。
- running：中断当前 turn，回 `[已中断] 当前回合已停止。`
- 有排队插话：中断 + 丢弃 + 一条通用未送达提示（不要求列出内容）。
- idle 且手动压缩中：取消压缩，回 `[已取消] 压缩已停止。`
- idle 其它：静默无动作。

### 会话

- `/new` 运行中拒绝：`当前回合运行中，先 /esc 中断后再 /new。`
- `/new` 成功：`已准备新会话，下一条非命令消息将在 <cwd> 新建。`
- `/resume` 运行中先中断旧 turn 再切换；不重放历史。
- `/resume` 成功：`已恢复会话 <id>。`
- 找不到：`没有找到会话：<参数>。`
- 失败：`恢复会话失败：<原因>。`
- `/sessions`：最近 10 个，最近在前，`* 1. <id> · <cwd>`；无会话 `没有可恢复的会话。`
- `/status`：固定 `session/cwd/model/effort/permission/status/ctx` 行；无会话只有
  `session: none` + `next: ...`。

### 插话

- running、无交互、非命令 → steer。
- 被下一步取走（claim）时发 `[插话] 已进入当前回合`；提交/排队不发。同一 run 的后续 turn 仍算成功；run 已 idle 后领取不算成功。
- 同步拒绝：`[插话] 未送入：<原因>`。
- 任何普通消息在可见前丢失都必须发一条通用 `[发送失败] 消息未送达。`；`/esc`、`/resume` 批量丢弃也只追加这一条，不要求列出内容；只有窗口完全不能输出时才只记日志。

### 审批

- 只支持 `允许` / `拒绝`；不支持 always。
- 提示固定三行：`[审批] <工具>`、`原因：...`、`回复：允许 / 拒绝；/esc 拒绝`。
- 精确匹配 `允许` 或 `拒绝`；其它回 `无效回复...` 并重发提示。
- 超时：`[审批] 已超时取消。`

### 问卷

- 一页一题（一泡），选项从 1 编号；提示固定为 `[问卷] (<n>/<N>) <问题>` + 选项 + `/reply <自定义回答>`，不受 `/show-tools`/`/show-tools-result` 影响，不显示普通工具卡。
- 只接受：选项序号（多选逗号分隔，如 `1,2,3`）、`/reply <自定义回答>`、`/esc`。
- 单选必须恰好一个序号；选项文字不再直接作为答案；自定义答案必须用 `/reply`。
- 其它输入（包括普通文本、命令/skill、空 `/reply`、`1,2 文字`）回一条指导气泡，不重发题目、不送 agent。
- 第一页 `/esc` 取消整批；后续页 `/esc` 返回上一页并重发上一页。
- 不支持“选中若干项 + 自定义”的混合多选。
- 与 dsh-tui 的差异：自定义答案必须用 `/reply`，选项只认序号、不认选项文字；问卷提示不显示普通工具卡，也不受 `/show-*` 影响。
- 超时：`[问卷] 已超时取消。`

### 输出与工具

- A/B 的工具窗口是需求：`toolSettleDelayMs` 默认 500ms；A 即使没有 tool-call 也启动，B 有自己的窗口，0 表示不等待；C/E 不受窗口影响。详见 [完整块与输出顺序](output-flow.md)。
- 临时零间隔：用户消息、每个 `turn/start`、审批/问卷展示期间生效 interval 临时 0；用户消息持续到模型可见后首条可发送 A，`turn/start` 持续到该 turn 首条 A，审批/问卷持续到交互结束；`idle` 强制恢复（idle 标记/状态显示见 [状态显示与转变时序](status-flow.md)）；`/output-interval` 修改配置不清除临时零间隔。详见 [完整块与输出顺序](output-flow.md) 3.2。
- 独立结果：`[工具结果] <工具名>` + 结果；错误 `[工具失败] <工具名>`。
- 尝试：`[尝试]` + 思考/正文；无失败标记、不合并。
- 异步：展示 `tool-jobs` / `subagent-settled` / `agent-message` / `team-message` /
  `webhook` / `schedule`，标签 `[任务]` / `[子 agent]` / `[agent]` / `[team]` /
  `[webhook]` / `[schedule]`；最多 20 行；不去重、不扩展来源；N 是普通 FIFO 完整块，
  footer 在 flush 时生成。
- `/show-subagent-result` 默认 on，控制 `[子 agent]` 结论；主 agent→子 agent 的消息/工具调用
  仍是 tool/call，不受影响。
- `/show-compact` 默认 off；`compaction/start` 的 K_start 总是显示，on 时额外显示 `[压缩摘要]` K_summary；两者都是普通 FIFO 完整块。无论 K_summary 是否显示，`compaction/start` 到 `compaction/end` 生效 interval 临时为 0，end 后恢复。
- 思考：`[思考] · 12s` + 文本；整数秒、>=1s 显示；默认 on、20 行；按 dsh-tui 活跃区间口径用 data.stream 重建，接受少量偏差。
- bash：结果原样显示；不拆 stdout/stderr、不解析 exit code；默认 20 行。
- read/write/edit：路径 + 结果文本；不做结构化行号/diff。
- 通用工具：不显示时长；错误只显示 `name: code — detail`。
- footer 固定为：
  `ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s`
  缺失分别用 `--/-- (--%)`、`-- tps`、`ttft --`；tps 整数、ttft 1 位小数。
- 错误统一固定 `[错误] 当前回合失败。`，不解析错误内容；`turn/end` 只有 `error` 发，其它原因不额外发。
- 发送失败：`[发送失败] 消息未送达。`，无 footer，不递归；可能排在之后已发出的输出后面。

### 状态显示

- 最后一条状态气泡的 footer 表示当前 running/idle；无状态气泡跳过。
- idle 手动压缩期间收到的普通消息：消息等待压缩结束；该消息不算 running 证据；压缩结束后再处理。
- running→idle 用实时 idle 标记（idle footer 或 D）；idle→running 不发 running 气泡。
- 正常路径下，普通消息最终没有插话成功、也没有未送达提示时，会被一个后续 run 取走（没有其它唤醒时由它触发 idle→running）；用户消息可作为状态证据。A running → B 普通消息（无插话成功）→ C idle（A-C 间无其它 idle）时，C 是 B 之前 run 的 idle，B 保证后续 run（没有其它唤醒时由 B 唤醒）。error/abort 停泊的普通消息等下一次唤醒，不保证后续 run；错误/中断气泡即异常信号。blocked 停泊发一条 `[发送失败] 消息可能未送达。`，pending 不清理。
- `[插话] 已进入当前回合` 只属于当前 run，必须在 idle 标记之前；在后续 run 取走不算插话成功。
- 异步 job/subagent 等唤醒以带 running footer 的 N 立即显示。

详见 [状态显示与转变时序](status-flow.md)。

### 配置

- 配置键/defaults 固定为 [命令与配置](commands-and-config.md) 第 5 节。
- `/output-interval`、`/show-*` 只影响当前窗口，不持久化。
- 未知配置键忽略；数值越界导致插件加载失败。
- 偏好只持久化 model/effort/permission。

## 2. 明确不做（保持简单）

- 不做审批 always / 审批理由输入。
- 不做混合多选（已选 + 自定义）。
- 不做一条气泡回答多题。
- 不做 conversation 历史重放、session 标题、后台会话面板。
- 不做后台会话：任何切换前先停止当前会话（`/new` 运行中拒绝、`/resume` 先中断旧 turn），旧会话 dispose；这是有意与 dsh-tui 的 park 行为不同。
- 不做工具时长、结构化 diff、bash stdout/stderr 拆分/exit code 解析。
- 不做异步通知去重、来源扩展、生成式摘要。
- 不做 `/output-interval`、`/show-*` 持久化。
- 不做 `/whoami`、backend bot 身份接口。

## 3. 仍未定

- 无用户可见行为未定。
- 验收黄金样例待补（建议 `docs/requirements/acceptance.md`），不影响开始实现。

## 4. 审核重点

1. `/xxx` 先 skills 再命令，找不到当普通输入。
2. `/esc` 在问卷后续页是“返回上一页”，不是取消整批。
3. `/resume` 运行中先中断旧 turn，不 park、不重放历史；任何切换都不留后台会话。
4. 审批只支持允许/拒绝。
5. 问卷只接受序号/`/reply`/`/esc`，不支持选项文字、混合多选；问卷不显示工具卡，不受 `/show-*` 影响。
6. 异步展示六类，不去重。
7. footer 固定格式和 `--` 占位。
8. `/show-compact` 默认 off、`/show-subagent-result` 默认 on。
9. A/B 的工具窗口（`toolSettleDelayMs`，默认 500ms）是需求，不是可删的实现细节；C/E 不受窗口影响。
10. 正常路径下，没有插话成功的普通消息必须触发 idle→running，不能静默丢弃；error/abort 停泊的消息等下一次唤醒，错误/中断气泡即异常信号；blocked 停泊发一条 `[发送失败] 消息可能未送达。`，pending 不清理。`[插话]` 成功只属于当前 run，必须在 idle 标记之前。
