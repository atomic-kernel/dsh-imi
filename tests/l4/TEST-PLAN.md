# L4 黑盒测试补充设计（output-flow / status-flow 及相关需求）

> 本文件是测试设计与分工基线，不是产品需求。
> 黑盒边界：**需求文档 + 单窗口 IM 侧 + 大网关模型侧**。
> 测试代码只允许 import `tests/l4/lib/index.ts`（以及 `node:test` / `node:assert` /
> 仅用于临时文件清理的 `node:fs/promises`）；不 import 仓库 `src/`，不 import DSH 内部，
> 不读 core 内部状态。

## 1. 目标

在现有 L4 用例之上，补齐 `docs/requirements/output-flow.md`、`status-flow.md`
及相关 `status-footer.md` / `interactions.md` / `tools-and-rendering.md` /
`input-turn-control.md` / `commands-and-config.md` 中**用户可观测**的行为。

断言对象只有三类：

1. **IM 侧输出**：`h.bubbles.texts` / `h.bubbles.entries`（= `imi_backend_send` 逻辑消息，
   顺序即发送链顺序）；以及 `h.bubbles` 的谓词。
2. **IM 侧输入效果**：`h.say()` / `h.input()` 之后用户看到什么；`h.user` 只在需求保证的
   稳态路径上使用（丢弃/压缩/切换路径按 README §5 的已知偏差处理）。
3. **模型侧事实**：`h.model.chatAt(i)` / `h.model.chats()` / `h.model.pending()` 里
   模型实际收到的 user / tool 消息、请求顺序、是否 abort；这是“大网关模型侧”的断言面。

不要求覆盖 provider HTTP/SSE、平台过滤/@/引用/限流、多窗口路由、进程级并发；
这些属于 backend 单测，或 dsh-imi 之外的层。

## 2. 框架评估结论

现有 L4 框架**能满足**本次黑盒测试的主体诉求：

- 同进程真实 DSH + 真实 dsh-imi core；manual backend 是单窗口 IM 替身；
- `h.say` / `h.input` 覆盖普通消息、命令、审批/问卷答案；
- `h.bubbles` 记录每个逻辑输出气泡，顺序 = 发送链顺序；
- `h.model` 可脚本化流式正文/思考/工具调用、usage、finish、hold/乱序 respond；
- `h.setSendHandler` 可制造发送失败/背压；
- `h.user` 是 status-flow §1.2 的可执行 oracle（已知偏差见 README §5）；
- 已实测可触发：审批、问卷（含多页）、后台 job + tool-jobs N、自动唤醒、
  压缩 K 块、`/esc`、`/show-*`、`/output-interval`、`/new`、`/resume`、`/status`、
  `/sessions`、`/set-window-here`、markdown 配置。

本次只给 harness 增加**启动配置透传**：`markdown`、`separator`、三个 `*LineWidth`，
用于黑盒渲染测试。测试文件不得再改 `tests/l4/lib/`、`harness.ts`、`profile.ts`；
如确需新能力，先报告 lead，由 lead 统一改。

### 已知不可达 / 不测

- 回合异常结束撤回未领取消息（status-flow §3.3；L4 环境恢复后补配方）
- `[插话] 未送入：` 同步拒绝（当前无触发路径；只记录，不硬造）
- `webhook` / `schedule` / `team-message` 注入
- 多窗口/多聊天过滤、`allowedUsers`、引用/附件、平台分段
- provider HTTP/SSE/重试/鉴权
- 精确毫秒时序；只断言顺序、结构、范围、是否及时到达

## 3. 黑盒纪律

1. **先脚本后输入**：所有 `h.model.chat(...)` 必须在第一次 `say/input` 前写好。
2. **一个文件一个 harness 循环**；每个 test 用 `try/finally await h.close()`；
   `timeout` 至少 45_000，慢工具/压缩/自动唤醒可用 60_000–90_000。
3. 断言需求文本，不猜实现：固定文案用 `includes` / `exact` / `startsWith`；
   顺序用 `h.bubbles.texts` 相对位置；数量用 `countOf`。
4. **不要锁未规定的顺序**：例如“B 与实时命令无稳定先后”“N 可出现在 D 之后”
   只断言需求规定的那部分。
5. **异常/UB 路径**只断言设计动作（fail-closed、无重试、固定失败气泡），
   不锁 UB 后的文本顺序。
6. 工具真实执行：用确定性命令（`printf`、`seq`、临时目录），不要依赖网络；
   临时文件用 `${HOME}/.dsh-imi-l4-*` 或 `mkdtemp`，测试结束清理。
7. 测试文件内可以写局部 helper；共享 helper 只放 `tests/l4/lib/` 由 lead 统一加。
8. 发现需求歧义/实现与需求冲突：**不要改测试去迎合实现**；在交付说明里报告
   场景、需求条款、实际气泡。能绕开就绕开，不能绕开就标 `test.skip` 并注明原因。

## 4. 现有覆盖与缺口矩阵

| 区域 | 现有 L4 覆盖 | 主要缺口（本次补） |
|---|---|---|
| A 正文块 | 正文+footer；工具结果；插话 | 思考+正文顺序、A 吸收工具段、A 空块、A 目标判定、A 关闭边界 |
| B 独立工具调用 | toolSettleDelayMs=0 的 B/C | 500ms 窗口内/外、多个 B、B 过滤为空、B 关闭顺序 |
| C 独立结果 | toolSettleDelayMs=0 的 C | 空/错误 C、调用被过滤、晚到 result |
| E 尝试 | 流错误 + warning | 空内容 E、thinking off、E 不成为目标 A、E 与 idle 聚合 |
| N 异步 | 后台 job N + 自动唤醒 | N 的 20 行截断、N/idle/auto 顺序、N 后新 run、subagent-settled（可选） |
| K 压缩 | 手动 compact K_start/K_end | `/show-compact-summary` 行数、空摘要、自动压缩、K 不是 idle 标记、K/interval |
| FIFO/flush | outputIntervalSec=2 的 target A/B/C/idle | 临时零间隔四原因、`/output-interval` 变更、boundary merge、空 FIFO→D |
| 目标 A | 基础 target A | 空 A 跳过、多输入、旧 A 不算、turn/start 激活 flush |
| footer/指标 | 基本正则 | 缺指标占位、usage 数值格式、聚合最后一项、无 footer 的状态气泡 |
| 渲染 | plain 默认 | markdown、separator、`/show-*`、bash stderr/状态行、读写 diff、glob/grep、job |
| 状态计数 | 单 run/steer/auto/esc | 多消息计数、D vs idle footer、send failure、`/new` reset、N/idle 顺序 |
| 交互 | 审批允许 | 审批拒绝/无效/esc；问卷单页/多页/多选/自定义/无效/取消/队列/模态 gate |
| 窗口 | 无 | 首条自动固定、`/set-window-here` 回执/参数/顺序/失败 |
| 会话 | 无 | `/new`、`/sessions`、`/resume`、`/status` 的可见输出与 reset |

## 5. 用例清单（按文件）

> 每个文件独立运行；P0 必做，P1 尽量，P2 可选/记录。
> 断言栏写“至少”，实现时可按需求补强，但不要引入未规定断言。

### F1 `output-accumulation.test.ts`（target A / 临时零间隔 / FIFO）

- **P0-1 用户输入 target A 立即发送，后续输出按 interval 聚合**
  - `startHarness({ outputIntervalSec: 2, toolSettleDelayMs: 0 })`
  - 脚本：第一条响应正文 `alpha`；第二条响应正文 `beta`（或工具后续答）。
  - `say('go')`；断言 `alpha` 气泡在短等待内出现（target A），footer `running`；
    后续块等到 interval/idle 聚合；`h.user.status === 'idle'`。
- **P0-2 空 target A 被跳过，下一条非空 A 才结束原因**
  - `/show-thinking off` + `/show-tools nomatch` 先执行；
  - 脚本：`reasoning('hidden') + toolCall('bash', ...)` → 空 A（思考/工具均不可见），
    下一条响应 `text('visible')`；
  - 断言 `visible` 是第一条 A 气泡（或 target 立即发送），`hidden` 不出现；
    count/idle 正常。
- **P0-3 旧 A 在 FIFO 时不算新输入的 target**
  - `outputIntervalSec: 2`；先让第一条 A 进入 FIFO（未 flush），再发第二条普通消息；
  - 断言旧 A 被激活 flush 发出；新输入的 target 是后续 A；原因在 target flush 后清除。
  - 若难以稳定构造，降级为 `test.skip` + 说明。
- **P1-4 多用户输入：target A 必须晚于所有等待输入的可见/移除**
  - 用 `hold()` 保持第一步；期间发第二条；手动 respond 第一步并让第二步被 claim；
  - 断言第一条 A 若在第二条可见前产生，不作为 target；第二条可见后的 A 才立即发送。
  - 若 claim/visible 边界无法稳定控制，记录为需求歧义，不强行断言。
- **P1-5 审批/问卷开始 flush 当前 FIFO 并保持 0；回答后恢复 interval**
  - `outputIntervalSec: 2` + `permissionPreset: 'workspace-write'`；
  - 先用慢工具/分片正文让 FIFO 有内容；触发审批；
  - 断言审批提示前已 flush；提示无 footer；回答后后续正文的发送形态符合恢复后的 interval。
- **P2-6 压缩期间临时零间隔：K_start/K_end 立即，结束后恢复**
  - `outputIntervalSec: 2`；`/compact`；
  - 断言 K 气泡及时出现、不带 footer，不发 D、不关 count；
  - `/output-interval` 在压缩期间设置新值，结束后后续输出使用新值（至少断言命令成功 + K 不被聚合）。
- **P0-7 `/output-interval 0` 立即 flush 当前 FIFO，回复排在其后**
  - `outputIntervalSec: 2`；先产生待聚合正文；`/output-interval 0`；
  - 断言 pending 正文先出现，`输出间隔：0s` 回复在其后；空 FIFO 时回复正常。
- **P1-8 idle flush：有可见块→idle footer 聚合；无可见块→D**
  - 两个独立 test：一个普通 run 输出正文；一个 run 只有不可见块/无输出；
  - 断言前者恰一个 idle footer 聚合且无 D；后者恰一个 `[状态变更] idle`，无 footer。
- **P2-9 boundary merge：`step/start`/`turn/start` 同时关闭 A/B 时一个气泡一个 footer**
  - 至少断言 A+B 在同一边界的文本顺序和 footer 数量；顺序若需求未定，只断言“同一气泡/一个 footer”。

### F2 `status-ledger.test.ts`（计数、idle 标记、reset、send failure）

- **P0-1 单 run：一条普通消息 → 恰一个 idle 标记；无自动唤醒**
  - `say` → 输出 → idle；`countOf(isIdleMarker)===1`，`countOf(isAutoWake)===0`，
    `h.user.count===0`、`status==='idle'`。
- **P0-2 多消息：anchor + steer success 的计数与顺序**
  - `hold()` 第一步；`say('first')`（anchor），`say('second')`（steer）；
  - respond 第一步为 toolCall 让第二步被 claim；
  - 断言 `[插话]` 成功一条；成功在 idle 标记之前；`h.user.count=0`。
- **P0-3 `/esc` 分层：running 中断 / idle 无动作 / 交互优先**
  - running：hold 请求 → `/esc` → `[INFO: 回合已中断]`（回合结束提示）+ idle；
  - idle：`/esc` 后短 settle，断言无新气泡；
  - 交互：审批/问卷等待时 `/esc` 走对应层（见 F5，不重复）。
- **P1-4 丢弃提示：每条被丢弃的消息一条 `[INFO] 消息已丢弃。`，各关一格；idle 标记仍恰一条**
  - 复用现有 `/esc` 丢弃场景（两条排队插话），断言精确气泡序列/数量；
  - oracle 在该路径计数准确（锚点格留给 idle 标记）；断言 count/clamped 归零、无 clamped。
- **P0-5 自动唤醒标记：每个非用户 run 恰一条，且在 N/footer 之前、不被取消**
  - 后台 job 场景；断言 idle D → auto wake → `[任务]` N → 第二 run 输出/idle 的顺序；
  - auto 标记无 footer；`countOf(isAutoWake)===1`。
- **P1-6 发送失败：idle 标记失败只补一条固定失败气泡，不发 D**
  - `setSendHandler` 对 idle 聚合/D 返回 false；断言 `[发送失败] 消息未送达。` 出现；
    不递归；按需求状态推断不保证，不断言最终 status。
- **P1-7 发送失败：steer success / 普通正文失败**
  - 对 `[插话]` 成功或正文返回 false；断言固定失败气泡、无 footer、后续发送恢复。
- **P1-8 `/new` reset：旧 run 结束后 `/new`，会话为空、下一条创建新会话**
  - `/new` → `已准备新会话...`；`/status` → `session: none` + next；
    再 `say` → 新 session；原 idle 标记不关闭新格。
- **P2-9 `/status` 与 footer 的 ctx/status 口径**
  - `/status` 无 footer；`status:` 与最后状态气泡一致（稳态）；`ctx:` 缺失用 `--`。

### F3 `output-blocks.test.ts`（A/B/C/E 生命周期与边界）

- **P0-1 A 吸收工具段：500ms 窗口内 call+result 合入 A，一个 footer**
  - `startHarness({ toolSettleDelayMs: 500 })`；模型先 `text('before')` + `toolCall('bash','printf ok')`，
    再 `text('after')`；
  - 断言同一 A 气泡/相邻顺序含 `[bash]`、`ok`、`after`；整条 A 只有一个 footer。
- **P0-2 A 窗口过期：慢 result 走 C，A 先以 call 关闭**
  - `toolSettleDelayMs: 500` + `sleep 1.2`；断言 A/B 的 call 先出，result 后以 `[工具结果]` 出。
- **P0-3 B：toolSettleDelayMs=0 时 call 即 B，result 即 C；多个 B 按 call 顺序**
  - 两个 toolCall（不同 id，可能同一响应）；断言两个调用头/结果的相对顺序。
- **P0-4 过滤：`/show-tools` 隐藏 call 时 A/B/C 均不渲染；`/show-tools-result` 只隐藏 result**
  - 先 `/show-tools nomatch 1`；触发 call+result；断言无 `[bash]`/`[工具结果]`，正文仍出；
  - 再 `/show-tools .* 1` + `/show-tools-result nomatch 3`；断言只出调用头。
- **P0-5 E：流错误保留可见前缀，首行 `[WARNING: 非完整块] assistant/attempt`；空内容 E 只有首行**
  - 两个 test：有 `text('half')` 的流错误；只有 error 无 text/reasoning；
  - 断言首行出现、不显示 `[尝试]`、回合结束提示（`[WARNING: 未知错误，回合已中断]`）恰好一条。
- **P1-6 C：空结果 `(no output)`、错误错误标记、调用不可见时 C 为空**
  - 用 bash `true` / 失败工具 / `/show-tools` 过滤三组；
  - 断言空/错误/隐藏形状。
- **P2-7 A 内容顺序：思考 → 正文 → 工具段；多 text block 连接**
  - 用 `reasoning('R')` + `text('A')` + `text('B')` + toolCall；`/show-thinking on 3`；
  - 断言气泡内相对顺序 `[思考（共1行）]` < `A` < `B` < `[bash]`。

### F4 `output-async-compact.test.ts`（N/K/自动唤醒/压缩）

- **P0-1 tool-jobs N：20 行截断、auto wake 顺序、N 在 idle 之后**
  - 后台 job 输出 30 行；断言 `[任务]` N 最多 20 行 + `...`；
    序列为 idle 标记（run1）→ auto wake → N → run2 输出/idle；
    auto 标记无 footer，N 的 footer 为 running。
- **P0-2 摘要行数：默认 3 行；`/show-compact-summary 0` 只留头部、`-1` 不限制**
  - 手动 `/compact`，摘要脚本 5 行；默认断言 K_end 为 `压缩已结束，当前ctx …，摘要：` + 前 3 行 + `...`；
    设为 0 时 K_end 不带 `摘要：`，设为 -1 时 5 行全出；K 不是 idle 标记，不关 count。
- **P1-3 手动 idle `/compact`：K 气泡不带 footer，不发 D、不关 count**
  - 先完成一个 run，再 `/compact`；断言 K 气泡 + 无 D + `h.user.count===0`；
    与 status-flow §4 一致。
- **P1-4 自动压缩：假 usage 触发 K_start/K_end，压缩后正常收尾**
  - 用大 `usage.inputTokens` 逼近 context window；
    断言 K_start、K_end（或至少 K_start）、idle 标记恰一；
    不锁精确触发阈值，只锁“发生压缩时 K 形状”。
- **P2-5 subagent-settled N：`[子 agent]` + `/show-subagent-result` 开关**
  - 若 subagent 触发稳定：父模型 `subagent` 工具 → 子会话请求按 `sessionId` 应答；
    断言 `[子 agent]` N；off 时不显示结论但 auto wake 仍在。
  - 若不稳定：`test.skip` + 说明“L4 当前不可稳定触发”，不阻塞交付。

### F5 `output-render-tools.test.ts`（plain/markdown/工具渲染）

- **P0-1 plain：默认 separator 出现在 A 的思考/正文/工具段之间；footer 前单换行**
- **P0-2 markdown：块间 `---`、footer 前空行、工具 fence 至少 4 个反引号**
  - `startHarness({ markdown: true })`；断言形状，不解析 markdown。
- **P0-3 bash：末尾状态行剥离、非零 exit 显示、`[stderr]` 拆分**
  - `printf out; printf err >&2; exit 3`；断言 stdout/stderr 顺序、`[exit code: 3]`、
    不出现 `[dsh错误：工具失败]`。
- **P0-4 bash 预算：`/show-tools-result .* 2` 时最多 2 行 + `...`；`-1` 全量**
- **P1-5 read/write/edit：路径/内容/宿主句/diff**
  - 用临时文件：`write` 新建（无 diff）→ `read` → `edit` 更新（有 `-`/`+`）；
  - 断言文件名、内容、diff 前缀；错误路径给错误标记。
- **P1-6 glob/grep：结构化路径/`line: text`；空结果宿主文本**
- **P1-7 present/job/generic：`[present] N 个文件`、`[job_output]` 状态行、通用 `[tool] (...)`**
  - 能稳定触发的都测；present 文件可用临时文件。
- **P2-8 `/show-thinking`：off 隐藏、on 行数预算；`/show-tools` 查询文本**

### F6 `output-format-footer.test.ts`（footer/指标/无 footer 状态气泡）

- **P0-1 无 usage：`ctx --/-- (--%) · running · -- tps · ttft ...`；四个字段固定**
- **P0-2 有 usage：ctx 为 `k/k (n%)`、tps 整数、ttft 1 位小数；数值范围断言**
- **P0-3 idle 聚合：footer `idle`；聚合最后一块的 tps/ttft 口径**
  - 用 outputIntervalSec>0 + 两个块，断言 footer 状态/最后块特征；不锁精确数值。
- **P0-4 无 footer 状态气泡：D、auto wake、`[插话]` 成功、命令回复、审批/问卷提示、错误、`[INFO]`/`[WARNING]`**
- **P1-5 `/show-tools-result 0`：只调用头/状态行不占预算；错误标记仍显示**
- **P1-6 `/status` 的 ctx 与 footer 同口径（缺失 `--`）**

### F7 `interactions.test.ts`（审批/问卷/模态/队列）

- **P0-1 审批：允许（已有，不重复）/ 拒绝 / `/esc` 拒绝**
  - 拒绝后 agent 收到拒绝，工具不执行/结果错误；提示三行、无 footer。
- **P0-2 审批无效回复：回 `无效回复...` 并重发提示；内容不送 agent**
  - 断言模型请求数不增加，直到合法答案。
- **P0-3 问卷单页：提示格式、序号回答、模型收到 JSON answers**
  - `ask_user_question` 一个单选；断言 `[问卷] (1/1)`、选项编号、`/reply` 行；
    无 `[ask_user_question]` 工具卡；模型 tool result 含 `selected`。
- **P0-4 问卷无效输入：指导气泡，不重发题目，不送 agent**
  - `1,2 文字` 或普通文本；断言指导气泡、题目计数不变、模型请求数不变。
- **P1-5 问卷 `/reply` 自定义答案：模型结果 `custom`**
- **P1-6 问卷多页：第一页回答→第二页；`/esc` 返回上一页并重发；再答完成**
  - 两题；断言 `(1/2)`/`(2/2)`、`[问卷] 回到第 1 题。`、最终 answers 两项。
- **P1-7 问卷第一页 `/esc` 取消整批：`[问卷] 已取消。`**
- **P1-8 问卷多选：`1,2` → selected 两项；不支持混合自定义**
- **P1-9 模态 gate：等待时命令/普通文本不送 agent；`/set-window-here` 例外（见 F8）**
- **P2-10 交互队列：两个请求依次提示，前一个结束后下一个出现**
  - 两个 `ask_user_question`/审批；断言提示顺序、不是同时；队列期间的 gate。
- **P2-11 交互提示发送失败：fail-closed，补固定 `[发送失败]`，不伪造答案**
  - `setSendHandler` 对 `[审批]`/`[问卷]` 首条返回 false；断言固定失败气泡，
    不出现伪造“允许/答案”；后续输入不被当成答案（按 UB 只断言设计动作）。

### F8 `window-session.test.ts`（窗口/会话/命令输出）

- **P0-1 首条输入自动固定、无回执；`/set-window-here` 回执且无 footer**
  - 先 `say`；断言无 `[窗口]`；再 `/set-window-here`；断言回执；再 re-pin 仍回执。
- **P0-2 `/set-window-here` 识别：带参数/多余文字不算命令，按普通输入进模型**
  - 用 `h.input('/set-window-here extra')`；断言无回执、模型收到该文本。
- **P1-3 回执失败不回滚固定结果，也不产生核心的 [发送失败] 气泡**
  - `setSendHandler` 挂起/失败；按 manual README 行为断言；若实现与需求冲突，报告。
- **P0-4 `/new`：回执、`/status` 的 `session: none` + next、下一条输入创建新会话**
- **P1-5 `/new <path>`：相对/`~`/不存在目录创建；`/status` cwd 更新**
- **P1-6 `/sessions`：格式 `序号. 名称 · id · cwd`（序号从 0 起）、当前 `*`；参数窗口；`/resume` 当前/切换**
  - 先创建两个会话（`/new` + say），再 `/sessions`，`/resume` 序号/完整 id；
    断言成功/找不到/占用文案（占用难造可跳过）。
  - 名称回退链（title → 首条用户消息 → cwd 目录名）与参数形式
    （`/sessions <数量>`、`/sessions -1`、`/sessions <开始> <结束>`、用法错误、
    窗口空 `没有可恢复的会话。`）由 L2 `tests/acceptance/sessions-window.test.ts`
    覆盖；L4 只验证真实宿主日志下的行格式与 `/resume` 序号语义。
- **P1-7 running gate：`/new` 运行中拒绝；`/resume` 运行中先中断再切换**
  - `hold()` + `/new` / `/resume`；断言文案与顺序；`/resume` 的旧 turn abort。
- **P2-8 `/status`/`/help`/`/sessions` 无 footer；`/status` 字段与缺失 `--`**
- **P2-9 `/set-window-here` 在审批/问卷模态期间仍有效（backend 例外）**
  - 审批提示后 `/set-window-here`；断言回执、审批仍等待、下一次答案仍生效。

### F9 `tree-fork-rewind.test.ts`（会话家族：/rewind、/fork、/trees、/tree）

- **P0-1 `/rewind` 列表 + 执行：回执 + 输入框编辑气泡；模型请求历史不含被丢轮**
  - 两轮对话后 `/rewind`（真实宿主首轮前有内部上下文，两条都可回退）；
    `/rewind 0`（序号从 0 起）后续聊断言 `chatAt(2).messages` 含第一轮、不含第二轮。
- **P0-2 源会话保留：`/sessions` 可见、`/resume` 切回后历史完整**
- **P0-3 `/trees abs 0 -1`：根全行 + 分支行（行号从 0 起）、`从 #N 后分叉`、`◀` 当前行**
- **P0-4 `/tree` a 行：`已回退到该回复之后` 回执、无编辑气泡、历史保留该轮**
- **P0-5 `/fork`：不切换（下一条仍进原会话）；副本 `/resume` 可恢复且历史只到分叉点**
- **P0-6 插话回退保留前步（领取锚定切口）**：hold + 插话 + toolCall 应答后 `/rewind 0`（插话
  消息）→ 新分支请求历史含第一条消息与 step 1 工具结果、不含插话与其后步骤。
- **P0-7 压缩行**：`/compact` 后 `/trees abs 0 -1` 打印 `c <摘要首行>`（首个非空行）、行号
  只覆盖 u/a 且连续；窗口裁剪时 c 随其后紧邻的自有行显隐；`/tree` 寻址不受影响。
- **P0-8 无正文 a 行预览**：step 1 只含工具调用的回复 → `/trees` 该 a 行预览为工具名（如
  `bash`）。
- 说明：`不能回退到第一条消息之前` 在真实宿主不可达（内部上下文先于首轮
  turn/start），由 L1/L2 的 0 起最小日志覆盖。

## 6. 分工（并行度 ≤ 4）

| Agent | 文件 | 优先 |
|---|---|---|
| A | `output-accumulation.test.ts`, `status-ledger.test.ts` | P0/P1 |
| B | `output-blocks.test.ts`, `output-async-compact.test.ts` | P0/P1 |
| C | `output-render-tools.test.ts`, `output-format-footer.test.ts` | P0/P1 |
| D | `interactions.test.ts`, `window-session.test.ts` | P0/P1 |

每个 agent 只写自己的两个文件；不改 `tests/l4/lib/`、`harness.ts`、`profile.ts`、
`src/`、`docs/`。需要共享 helper 先报告 lead。

## 7. 运行与验收

```sh
# 单文件
node --import tsx/esm --test tests/l4/<file>.test.ts

# 新增全部
node --import tsx/esm --test tests/l4/output-accumulation.test.ts \
  tests/l4/status-ledger.test.ts \
  tests/l4/output-blocks.test.ts \
  tests/l4/output-async-compact.test.ts \
  tests/l4/output-render-tools.test.ts \
  tests/l4/output-format-footer.test.ts \
  tests/l4/interactions.test.ts \
  tests/l4/interactions-questionnaire.test.ts \
  tests/l4/window-session.test.ts

# 全 L4（最终）
npm run test:l4
```

验收标准：

1. 新增用例默认全绿；`test.skip` 必须有明确“不可达/歧义”注释。
2. 不出现未捕获异常/未关闭 harness；`close()` 在 finally。
3. 每个断言能对应到需求条款；不出现“因为实现如此所以断言如此”的注释。
4. 失败时输出能定位：气泡尾部 + 模型请求数（框架自带）。
5. 若发现实现与需求冲突：测试保留为失败或显式 `skip`，在交付说明中报告，
   不通过放宽断言掩盖。

## 8. 实际交付（本轮）

新增 9 个测试文件、51 个 L4 用例；`npm run test:l4` 全量 **116 passed / 0 failed**（含既有 L4 与 lib/model 离线自测）。

9 个文件（`interactions` 因单文件 harness 启动次数过多会触发 Node
listener warning，拆成 approval / questionnaire 两个文件）：

| 文件 | 主要覆盖 |
|---|---|
| `output-accumulation.test.ts` | 空 target A 跳过、`/output-interval 0` flush、无可见块 D、审批零间隔、压缩零间隔 |
| `output-blocks.test.ts` | A 吸收/窗口过期、B/C 顺序、`/show-tools` 过滤、E warning/单个 turn error、A 内容顺序 |
| `output-async-compact.test.ts` | tool-jobs N 20 行截断、auto wake 顺序、K off/on、K 不是 idle 标记 |
| `output-render-tools.test.ts` | plain/markdown、bash stderr/exit/budget、read/write/edit、glob/grep/present |
| `output-format-footer.test.ts` | footer 四字段、缺指标占位、usage 指标、idle 聚合、无 footer 气泡 |
| `status-ledger.test.ts` | 多 run idle 标记、`/esc` idle/running、`/status` 无 footer、`/new` reset 与新 session |
| `interactions.test.ts` | 审批拒绝/无效/esc/提示发送失败 |
| `interactions-questionnaire.test.ts` | 问卷单选/无效/自定义/多选/多页回退/取消/队列/模态 gate |
| `window-session.test.ts` | 窗口固定/回执/参数识别、`/new`/`/status`/`/sessions`/`/resume`、running gate |

明确未覆盖/记录项：

- 回合异常结束撤回未领取消息（status-flow §3.3）：L4 环境恢复后补配方。
- `[插话] 未送入：` 同步拒绝：L4 当前无触发路径。
- `webhook` / `schedule` / `team-message` 注入、多窗口、`allowedUsers`：归其它层。
- 自动压缩触发：压力路径已稳定触发（`output-prune-replace.test.ts`：大 `usage.inputTokens` 挂在带工具调用的响应上，总量 ≥ 窗口的 80%），断言的是工具结果修剪的替换副本不产生提示；修剪之后接摘要压缩（K）的自动触发仍未写硬断言。
- `subagent-settled` N：未稳定触发，未写硬断言。
- `turn/start` 激活 flush / 多输入 target A 边界：当前 harness 时序不稳定，未写 flaky 用例。
- idle 异常开放 B：当前 L4 触发路径不稳定，未写。
- `present` 的 description 追加：output-render-tools 那条用例用的是 `toolSettleDelayMs: 0`，结果按独立工具结果发送、没有调用参数，按需求不显示 description；带调用参数的场景由单测 B59/B64 固定。

框架改动：`tests/l4/profile.ts` / `harness.ts` 增加 `markdown`、`separator`、
`argsLineWidth`、`toolResultsLineWidth`、`textResultsLineWidth` 透传；其余测试只读 `lib/`。
