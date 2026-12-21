# 需求文档

> 只写用户能看到什么、什么时候看到、失败看到什么。
> 不写事件名、timer、call registry、数据结构或算法；实现方式由实现者自由决定。
> 例外：[完整块与输出顺序](output-flow.md) 和 [状态显示与转变时序](status-flow.md) 可以引用 DSH 事件名、生效 interval 和时序约束；具体数据结构、timer 和算法仍只在 design。
> 设计基线只保留 [原则/边界](../design/architecture.md)、[backend API](../design/backend-contract.md)、
> [FIFO/流控](../design/output-flow.md)；备选方案单独存放；研究见 [research](../research/README.md)。

## 文档

- [窗口与会话](window-and-sessions.md)：启动、`/new`、`/resume`、`/sessions`、cwd、偏好。
- [Agent presets 与 `/preset`](agent-presets.md)：preset 名册、`/preset`、会话锁定、持久化、preset-patch 配置兼容。
- [输入、插话与 `/esc`](input-turn-control.md)：一气泡一输入、命令/插话/followup 分流、插话成功气泡、`/esc`。
- [审批与问卷](interactions.md)：模态、序号/`/reply` 自定义答案、多页、`/esc`；本版不设超时。
- [消息与输入](messages-and-output.md)：过滤、`@`、引用拼装、回答引用、窗口固定与 `/set-window-here`。
- [媒体](media.md)：入站图片 / 文件、出站正文图片与 `present` 文件、平台拆分、footer 位置、失败占位。
- [完整块与输出顺序](output-flow.md)：正文/工具/尝试/异步通知/回合结束提示块的生成、压缩块 K 的实时输出、FIFO/flush、临时零间隔（含压缩）与目标 A、实时旁路、N 白名单的边界。
- [状态显示与转变时序](status-flow.md)：计数规则、idle 标记、running→idle / idle→running、未结算用户消息/可见 N/自动唤醒标记证据、D/N/自动标记顺序一致性。
- [状态与底栏](status-footer.md)：footer、tps/ttft/ctx、idle 提示与 N 指标。
- [工具与渲染](tools-and-rendering.md)：术语、总则（三部分与控制开关、并入结果的判断、结果文本、格式、预算分配）、分隔与拼接、通用工具兜底、错误、结果气泡、问卷、`/show-*` 的渲染效果。
- [专用工具渲染](tools/)：`tools/` 下一工具一文件，共 16 个（bash、read、write、edit、glob、grep、present、job_output、job_kill、job_list、todo_write、apply_patch、subagent、send_message、create_goal、update_goal）的调用头、内容、结果文本、各情形的渲染与退回通用渲染的情形。
- [命令与配置](commands-and-config.md)：命令表、running gate、参数、输出、profile/偏好。
- [需求定义记录](definitions.md)：本轮定义、明确不做、审核重点。

## 职责边界

- [完整块与输出顺序](output-flow.md)：块生成/flush/临时零间隔/实时旁路/回合结束提示；不写 footer 格式、渲染文本、命令语法、idle 标记/状态显示/顺序。
- [状态显示与转变时序](status-flow.md)：计数/状态证据、idle 标记、running/idle 转变时序、D/N/自动标记/用户消息顺序；依赖 output-flow，不重复定义块/FIFO/flush。
- [状态与底栏](status-footer.md)：footer 格式、状态显示、指标取值；发送时机关联 output-flow，idle 标记/状态证据关联 status-flow。
- [工具与渲染](tools-and-rendering.md)（含 [专用工具渲染](tools/)）：通用渲染规则（三部分与控制开关、并入结果的判断、预算分配、分隔、错误、结果气泡、通用工具兜底）、各专用工具的细节（`tools/`）、截断、`/show-*` 的渲染效果；可见性/顺序/FIFO 关联 output-flow。
- [命令与配置](commands-and-config.md)：命令语法、默认值、回复、配置；输出行为关联 output-flow，渲染效果关联 tools-and-rendering。
- [Agent presets 与 `/preset`](agent-presets.md)：preset 名册、`/preset` 语法/回复/gate、会话锁定、持久化与 preset-patch 配置。
- [媒体](media.md)：入站图片 / 文件、出站图片 / 文件、平台拆分、上传失败占位；输入分流关联 input-turn-control，footer 关联 status-footer。

## 总原则

- 一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个前台窗口 = 最多一个会话（切换时旧会话 dispose，不并存）。
- dsh-imi 只做界面/窗口；agent、工具、会话、权限由 DSH 宿主提供。
- **一次用户气泡 = 一次 `input()` = 一次 dsh-tui 输入框 Enter 提交 = 一次 dsh-web 对话框发送**（含图片 / 文件时也一样）。
- **一次 `/esc` = 按一次 Esc 键**：交互面板 > 中断 turn > 取消 idle 手动压缩 > 无动作，分层处理。
- **`/pending [add] <消息内容>` 是唯一产生普通用户消息的核心命令**：开计数格、进投递台账、按既有规则 claim/丢失，但不触发用户输入临时零间隔；三个子命令只在存在开放回合时可用；idle 之后不留待发送的用户消息（含插话与排队消息）。
- 用户可见行为默认照 dsh-tui；无法映射到 IM 的行为先记录到需求定义记录，不自行发明。
- 模型只看到文字与已入库的图片 / 文件引用；消息来源、聊天框、输出点由 backend 维护。
- 窗口固定在聊天上：启动后首条有效输入固定窗口，之后仅 `/set-window-here`（唯一 backend 命令）可切换；其它聊天的输入静默忽略。见 [消息与输入](messages-and-output.md)。
- 窗口设置和共享偏好分开：偏好只做下一次新会话的默认值。
- agent preset 名册由 DSH 提供；`/preset` 只选择/保存，不定义 preset 内容；preset-patch 只替换 preset 内 row config。
- 输出行为（块/flush/临时零间隔）见 [完整块与输出顺序](output-flow.md)；状态显示/idle 顺序见 [状态显示与转变时序](status-flow.md)；footer/指标见 [状态与底栏](status-footer.md)；渲染见 [工具与渲染](tools-and-rendering.md)。
- N 来源白名单只是内容策略；非用户唤醒由 `[状态变更] 模型自动唤醒` 表示，不能把白名单当成完整唤醒清单。用户唤醒不发起始气泡，状态由未结算消息/自动标记计数判断；成功气泡（`[插话] 已进入当前回合`；`/pending` 排队的消息为 `[排队消息] 已拉起新回合`，按来源选）是后续 claim 的 running 状态气泡，但不额外开 run 格、不替代计数。

## 失败提示与未定义行为

- **UB 按原因判定，不按“看起来像失败”的文案判定。** 只有非预期错误才算 UB：
  - 发送通道最终失败：`imi_backend_send` 返回 false/抛错（断连、无输出点、平台超时/拒绝、重试耗尽等）。可见标志是 `[发送失败] 消息未送达。`。
  - core/backend 事件处理未捕获异常，或命中设计明确标注“正常不会发生”的分支/不变量（如可并入 result 的 B 跨 `step/start`/idle、主 agent 事件错配、render 抛错、发送链状态损坏）。可见标志是 `[ERROR] dsh-imi内部异常`。
  - 失败气泡自身也发送失败。
  - 其它系统已无法按状态机继续处理的情况。
- **以下都不是 UB**：命令参数/路径/无会话/找不到/占用/`/model`/`/effort`/`/permission` 无效、审批允许/拒绝/取消、问卷指导/翻页/取消、DSH 明确报告的 turn 结果（`completed`/`max-tokens`/`aborted`/`blocked`/`error`）、预期输入丢弃/未送达、非预期工具事件（所属 step/turn 结束后才到达的 `tool/call`/`tool/result`、没有对应调用的结果）、已显式忽略的迟到/重复事件、backend 内部正常重连/重试。
- **预期输入丢失的文案不是 UB 标志**：`[INFO] 消息已丢弃。`、`[WARNING] 消息可能未送达。` 都是已设计路径；回合结束提示（`[INFO: 回合已中断]`、`[WARNING: maxTokens超限，回合已中断]`、`[WARNING: 未知错误，回合已中断]`）、`[错误] 命令执行失败。`、`[插话] 未送入：<原因>` 也不是 UB。
- **UB 可以发生在提示之前。** 允许系统在弹出异常提示之前已经进入不一致/未定义状态；但一旦发生 UB，只要窗口仍能输出，就必须在有限时间内弹出异常消息提示，不能无限沉默。
- **UB 之后只保留“异常提示可见”这一项保证。** 异常提示的位置、条数、顺序、后续输出、状态推断、恢复/重试等都不再承诺；实现可以简单处理，不要求枚举异常细节。异常提示只要出现即可，位置不作要求。
- 审批/问卷提示发送失败属于发送通道失败（UB）。fail-closed 动作仍执行，但 UB 后不保证“只出现通用失败”或后续可见文案/顺序。
- 其它需求/设计文档对失败路径的细节描述，不得被理解为 UB 之后的额外保证；若与本定义冲突，以本定义为准。
