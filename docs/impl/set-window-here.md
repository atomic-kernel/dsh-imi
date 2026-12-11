# /set-window-here：窗口固定（实现设计 · v2）

> 依据：本特性冻结规格（2026-12-11 与用户逐项确认，见 §0）与设计基线
> [backend-contract](../design/backend-contract.md)（下称「合同」）、
> [architecture](../design/architecture.md)、[output-flow](../design/output-flow.md)。
> 状态：v2——已吸收 design-discuss 评审（D1–D10，裁决见 §7）与 doc-reviewer
> 审核（15 项问题全部处置，见 §5.1）；requirements / design 基线已刷新。
> 硬约束：core（src/）零改动；事件架构（queue/loop/send actor）零改动。

## 0. 冻结规格

| 项 | 规格 |
|---|---|
| 未固定态 | 首条**有效输入**（过 DM/@bot + allowedUsers + 剔 @ 后非空）固定窗口；恰是命令 → 消费+回执、不调 `input()`；否则照常 `input()`（含核心命令/普通文本），无回执 |
| 已固定态 | 本窗口正常输入；其它窗口仅 `/set-window-here` 有效（重固定 + 回执），其余**静默忽略**（不调 input、不回复、不提示旧窗口） |
| 命令匹配 | 剔除 `@bot` 后的**正文**（引用拼装之前）trim 后恰好 `/set-window-here`；平台引用块不阻碍识别（正文为命令即命中）；用户手打 `> ` 行属正文、不被剥离；带参数/多余文字/多行不算命令 |
| 回执 | `[窗口] 已固定在此处。`；经出站串行点投递（有限时间），恰为新窗口第一条消息；同窗口 no-op 重固定也回执；stop 放弃 pending 回执；失败不回滚固定 |
| 粒度 | 聊天级（非用户级）；固定粒度 = 输出点粒度（chat + topic/thread 等路由维度） |
| 持久化 | 无；重启回未固定态，原窗口首条消息自愈固定 |
| 模态优先级 | 截获先于 `input()`，core 的问卷/审批模态天然看不到该命令；交互中切走 → 提示留旧窗口、后续提示/答案走新窗口，新窗口 `/esc` 可取消 |
| 固有残余 | 重固定瞬间在途 send 完成于旧窗口（target 同步段已快照）；已入队未派发气泡落新窗口 |
| core | 零改动；`/help` 不列、COMMANDS 不加、`/` 补全由 backend 本地附加 |
| 安全 | 命令受 allowedUsers 约束；名单为空时任何群成员可抢窗口（文档加粗提醒） |
| 已知取舍 | 名为 `set-window-here` 的可调用 skill 永远无法调用（截获优先于 core slash 路由） |

## 1. 总体设计

core 与事件架构零改动（输入过滤、输出点本来就是 backend 领地：合同 §4/§5/§7）。
backend 新增三件事：

| 新增 | 内容 |
|---|---|
| pin 状态 | `windowPin`（本平台输出点身份 key，或 null） |
| 命令截获 | 入站管道中、引用拼装之前识别 `/set-window-here` 并消费 |
| 自发回执 | 固定提示消息（含出站串行点与有限时间保证，与 `imi_backend_send` 合流） |

原有「输出点 = 最后一个有效输入点，调用 input 前更新」（合同 §7 旧行）**整体删除**：
输出点唯一写入点 = pin（bootstrap 或命令）。

## 2. 入站管道（改造后）

```text
平台事件
 → 忽略 bot 自己 / 系统事件 / 纯附件（既有规则）
 → DM / 真正 @bot 判定（既有规则）
 → allowedUsers 过滤（既有规则）
 → 剔除 @bot ＝ 正文 body
 → 命令匹配：body.trim() === '/set-window-here' ？
     是 → pin = windowKey(msg)；reply(msg)；return     【不调 input()】
     否 → 引用拼装（"> " 行 + body）＝ 最终文本 text（既有规则）
        → 窗口过滤：
           pin === null       → pin = windowKey(msg)；void input(text)   // bootstrap
           windowKey ≠ pin    → return                                    // 静默忽略
           否则               → void input(text)
```

要点：

- **命令匹配在引用拼装之前**（D3 裁决）：平台引用场景两位置等价（拼装只在正文
  前加引用块）；唯一差异是用户手打的 `> ` 行——拼装后剥行会产生假阳性并**吞掉
  用户消息**，拼装前匹配没有该问题且更简单（无需 strip 助手）。与 core 交互答案
  「剥 `> ` 行容忍假阳性」不同，此处从严，因为误截获的代价是消息不进模型。
- **插入点在全部既有过滤之后**：到达命令匹配/窗口过滤处 = 「本会调用 input 的
  有效输入」。bootstrap 的「首条有效输入」天然排除 allowedUsers 拒绝、纯附件、
  剔 @ 后为空等（它们到达不了这里）。
- **allowedUsers 先于命令截获**：非白名单用户的命令同样被忽略，不能抢窗口。
- **窗口身份 = 输出点身份**：`windowKey(msg)` 各 backend 自定义（chat id +
  topic/thread 等路由维度）；比较是聊天级，不是用户级。
- pin 决策跟随各 backend 既有入站保序管道（含 feishu 的异步引用读取），与
  `input()` 调用同序；单事件循环内与 send 派发的 target 快照无数据竞争（D4）。
- 出站引用锚点（合同 §9）：**只跟随进入 `input()` 的消息更新**；命令消息仅可
  作为回执自身的引用对象（D5 裁决——避免 core 后续输出引用命令消息）。
- 合同 §7 旧行「backend 在调用 input 之前更新输出点」删除；§5 追加固定窗口
  过滤与命令截获两行。

## 3. 出站串行点（回执与 imi_backend_send 合流）

```js
// runtime 内新增：
let serial = Promise.resolve()
function runSerial(op) { serial = serial.then(() => op()).catch((e) => log('warn', e)) }

// send（M2 形状不变，派发改走串行点）：
function send(text) {
  /* 既有同步段：校验、target 快照（= windowPin 映射的平台 target）、
     deadline、item 构造 —— 全部不变 */
  runSerial(() => dispatchItem(item))   // 原为直接 void dispatchItem(item)
  return item.promise                   // 返回形状/语义不变
}

// dispatchItem 首行新增（D2 + D8）：
//   if (stopped || item.settled) return settleItem(item, false)
//   （settleItem 幂等：deadline 排队期已 fire 时为 no-op）

// 回执（backend 自发输出，唯一一条）：
const REPLY_TEXT = '[窗口] 已固定在此处。'
function reply(msg) {
  const target = targetOf(msg)          // 命令所在聊天 ＝ 新固定窗口
  runSerial(() => deliverReplyWithDeadline(target, REPLY_TEXT))
}
// deliverReplyWithDeadline：复用 send 的超时口径（独立 deadline timer +
// AbortController）；超时/失败放弃并只记日志；无 item、无 settle 义务
// （不是 imi_backend_send 调用）。
```

- **core 串行合同不变**：core 仍只在上条 settle 后调用 send；串行点只兜
  「回执 vs 在途 send」的互斥（core 不知道回执存在，可能在回执执行期间发起
  下一次 send——该 send 同样过串行点，排在回执之后，互斥成立）。
- **有限时间（D1，义务与 §1 send 同级）**：串行链上任一环节挂死都会停摆整条
  输出管道（连 `/esc` 提示都发不出）。回执自身复用 send 的超时口径；send op
  排队等待计入 item deadline（timer 自 `send()` 调用点起算），deadline 在排队
  期先 fire 时按 `item.settled` 跳过派发（D8，settleItem 幂等）。
- **stop（D2）**：串行点上排队的 op 统一前置 `stopped` 检查——回执 op 直接
  跳过；send op 跳过并 `settleItem(item, false)`，履行合同 §1「未开始的 send
  以 false settle」；在途 send 的 settle 语义不变。fake-tui 的 stop「await 在途
  dispatch」顺势改为 await 串行链排空。
- **回执性质**：无 footer、不进 core、不产生 `Sent` 事件、不算一次 flush；
  投递失败只记日志，不重试、不递归、不回滚固定（D9）。
- **顺序推论**：重固定时，在途 send（旧 target 快照）完成后才投回执 →
  回执恰为新窗口第一条物理消息。
- **并发结论**（用户关切）：`imi_backend_send` 永远不会被并发调用——串行点是
  backend **内部**的合流，不改变 core 侧「上次 settle 后才发起下次」的调用
  合同；M2 删除的跨调用保序队列**不复活**（串行点只串 backend 自身的两条路径）。
- 微任务延迟（链空时一个 `.then` hop）与 M2「立即派发」等价；翻新时留意对
  「派发立即开始」敏感的既有断言。

## 4. 各 backend 改动样板（11 个）

1. `windowPin`（string key | null；进程内、不落盘、不进偏好）；
2. `windowKey(msg)`：本平台输出点身份（含 topic/thread 维度）；
3. §2 管道插入（命令截获 + 窗口过滤，**替代**旧「input 前更新输出点」行）；
4. `REPLY_TEXT` 常量（各 backend 复制同一字符串，不建共享模块——铁律 1）；
5. `runSerial` + send 派发接入 + `reply`（含回执超时与 stopSignal race）；
6. dispatchItem 首行 `stopped || item.settled` 检查；stop 顺序：
   signalStop → settle 排队/在途 op（false）→ await 链排空；
7. 各自 docs（README/protocol 的输入过滤与输出点段）；
8. 各自 tests：bootstrap 固定、命令固定/重固定（含 no-op 也回执）、其它窗口
   忽略（静默无回执）、引用正文识别为命令、**手打 `> ` 行非命令**、
   **带参数非命令**、回执排在旧窗口在途 send 之后、**回执超时放弃**、
   **stop 跳过排队 send（settle false）**、**多窗口连发命令（各回执按链序
   投递、最终 pin = 最后一条命令）**、**deadline 排队期 fire（settled 跳过）**、
   allowedUsers 拒命令、未固定时 send 仍 false 兜底、**stop 后命令被忽略（无回执）**。

manual（test-only）同样实现；bootstrap 规则让既有 l4 harness 的首条输入自动
固定。manual 的 `windowKey` 形状（是否有多聊天概念）标为**波次验证点**（D10）：
若无多聊天概念，pin 恒为唯一聊天，既有链路行为不变。

**全部 11 个 backend 已完成（2026-12-11）**：fake-tui 参考实现（`ef40770`）+
qq `26a9a86` / wechat `646f4d6` / telegram `f6bd09f` / discord `0eddb92` /
feishu `67696f8` / wecom `e99ad74` / dingtalk `98f26f0` / slack `8ae1037` /
whatsapp `76d709b` / manual `2d47d38`。每个 backend 由 impl + reviewer 两个子
agent 先互审方案、再写码 + 检视；全量 backend 套件 985/985 绿；core 与根

已知取舍：
| backend | 取舍 |
| --- | --- |
| qq | 被动回复必须携带触发 msg_id：回执占用命令消息第 1 条额度，后续 send 从第 2 条起；视觉出站引用首版等价 `none` |
| wechat | stop 用 2s 有界排空；回执 deadline 复用 `sendTimeoutMs`（无新配置键） |
| telegram | 群命令需真 @bot（`/set-window-here@bot` 可）；inbound body/quote 拆分移入 runtime；`replyTimeoutMs` 仅测试注入 |
| feishu | 命令在 pendingInbound 唯一投递点按到达序截获；topic reply 失败降级 create（可能落主时间线）；群命令须真 @bot |
| wecom | 无 `outboundQuote`（锚点规则无适用对象）；SDK `sendMessage` 无 AbortSignal，靠 deadline + stoppedSignal |
| dingtalk | 群 windowKey = conversationId-only（互审驳回 senderId 回退）；sessionWebhook 只随固定窗口的被接受消息刷新 |
| discord | 无偏差；回执可引用命令消息 |
| slack | 无引用拼装（D3/D5 N/A）；windowKey = channel + threadTs，频道根用 `event.ts` |
| whatsapp | windowKey = remoteJid，LID/PN 视为不同窗口；回执用命令到达时的 session/generation 快照，期间重连即弃 |
| manual | windowKey 恒为常量 `manual`（test-only）；命令经 `getInput()` 包装反向截获 |
| fake-tui | 样板实现（`ef40770`）；deadline 为时间戳式，D8 行为等价于 timer 型 |

## 5. 文档改动清单（已执行）

requirements（用户可见行为）：

- `messages-and-output.md` §1：输入过滤加「窗口固定」小节（含固定粒度、顺序保证、
  安全提醒加粗、换行非命令）；§2：命令截获例外行；
- `commands-and-config.md`：命令表加 `/set-window-here`（backend 命令、`/help`
  不列、无 running gate、**任何状态可用**、带参数非命令、§1 模态例外句）+
  §3 新增 `### /set-window-here` 小节 + §2 模态例外括注；
- `interactions.md`：模态例外贯穿（§1/§3.1/§4/§6 不变量）+ 切窗后的继续
  作答/恢复路径（后续提示落新窗口、新窗口 `/esc` 取消）；
- `input-turn-control.md`：模态例外贯穿（§2 分流/§4.1/§6 不变量）；
- `status-flow.md`：§1.2 scope 与例外表删「输出点串/串点」旧措辞；
- `definitions.md`：本特性决策记录（冻结规格 + 明确不做）；
- `requirements/README.md`：总原则加窗口固定行；文档列表描述更新；
- `requirements/output-flow.md` §3.3：加固定回执指针（backend 自发，不经本节
  发送链）；
- `docs/README.md`：核心约束加窗口固定行；
- 根 `README.md`：命令列表、限制（串台条目改「固定后不串台」+ 安全加粗）、
  「在聊天里能做什么」表、「它是怎么工作的」补一行、「首条有效消息」精确化。

design（基线）：

- `architecture.md`：§2.3 唯一例外条款（含防扩散护栏）+ §2.9 单窗口改写 +
  §4 职责表 + §5 安全（allowedUsers 加粗提醒）+ §6 索引行；
- `backend-contract.md`：§1 串行合同补内部串行点与有限时间、§3 目录外命令的
  唯一例外 + 补全本地附加、§5 固定窗口过滤、§7 输出点改写（唯一写入点 =
  固定）、§9 运行态（固定窗口 + 锚点规则）、§10 装配流程补固定行、
  **新增 §15「backend 自有命令与自发输出」**（截获/回执/串行点/stop/有限时间
  的完整合同）、§13 测试建议（输出点移动 → 窗口固定/重固定）；
- `design/README.md`：原则行「所有输出走同一个 send actor」加唯一例外注记、
  「backend 不知道命令语义」加例外指针；
- `design/output-flow.md`：仅加一处例外指针（§5 send actor 原则括注），
  **语义零改动**（事件架构不动）。

### 5.1 doc-reviewer 审核后的第二轮修订（2026-12-11）

- 问题 1（高）：模态例外只在各文件第一处落位、未贯穿——interactions
  §1/§3.1/§4/§6、input-turn-control §2/§4.1/§6、commands-and-config §2、
  根 README 限制节的「只有 `/esc` / 命令不适用」绝对化条款全部补例外括注
  或改「核心命令」；
- 问题 2：status-flow 删「串点」残留（两处）；
- 问题 3：安全条款进规范需求层（messages-and-output §1 加粗），
  architecture §5 与根 README 同步加粗，definitions 指针改指
  messages-and-output §1；
- 问题 4：固定粒度（topic/thread = 不同窗口）进 requirements；
- 问题 5：合同 §13 删「输出点移动」残留；
- 顺手项 6–15：本清单补 status-flow/input-turn-control/output-flow 行；
  合同 §9 改直陈、§1 指代明确；requirements 补顺序保证与「换行非命令」；
  architecture §6 索引行；根 README「首条有效消息」精确化 ×2；
  requirements/output-flow §3.3 与 design/output-flow §5 加固定回执指针。

措辞纪律（评审提醒）：requirements 写用户可见事实（「任何状态可用」），
理由句（「backend 不知道 running 状态」）留 design；`windowKey`/串行点/strip
等实现词不进 requirements。

## 6. 边缘与不变量

- 启动/重启 → `windowPin = null`；start 期间的早到消息同样按 bootstrap 固定
  （合同 §0：start 期间入站可安全调 input；截获/过滤发生在 input 调用之前）。
- 同一事件循环 tick 内两条不同聊天消息：平台事件到达序先者固定（确定，无竞态）。
- 交互模态：截获先于 `input()` → 模态看不到命令；模态期间裸命令被截获、永不
  成为交互答案。切走后：旧窗口答案被静默忽略，后续提示（下一页/重发）落新
  窗口可继续作答，或新窗口 `/esc` 取消（冻结规格确认有意）。
- 在途 send 完成于旧 target；已入队未派发（core send actor 队列里）的气泡
  落新 target。不召回、不重发。
- 未固定瞬态 `send` 无输出点 → false 的兜底分支保留，但实际不可达
  （core 在首条 input 前无会话无 agent，无任何输出）。
- `set-window-here` 同名 skill 永不可调用（截获优先；D6，需求已记录）。
- 带参数命令 → 非命令：当前窗口下进模型，其它窗口下被静默忽略（D7，需求已
  记录；与核心无参命令「忽略多余参数」惯例不同，需求显性写明）。
- 固定后普通输入不再移动输出点 ⇒ 各 backend「输出点跟随最后输入」的全部
  既有用例语义翻新（§4.8 测试改造面）。

## 7. 评审裁决记录（design-discuss，2026-12-11）

| # | 优先级 | 评审发现 | 裁决 |
|---|---|---|---|
| D1 | 高 | 回执无 deadline → 串行链挂死 → 输出管道停摆 | **采纳**：回执复用 send 超时口径（timer + abort），合同 §15 写为义务 |
| D2 | 高 | stop 只跳过回执；排队 send op 违反「未开始的 send settle false」+ stop 后仍物理 deliver + §3 不自洽 | **采纳**：排队 op 统一前置 stopped 检查，send op settle false；fake-tui stop 改 await 链排空 |
| D3 | 中 | 拼装后剥 `> ` 匹配有手打行假阳性（吞消息） | **采纳上移**：匹配移到引用拼装之前（剔 @ 后正文）；删 strip 助手；假阳性不存在 |
| D4 | 低 | 「同步段写入」对 feishu 异步入站失真 | **采纳**：改「跟随入站保序管道，与 input() 同序」 |
| D5 | 低 | 命令消息是否更新出站引用锚点未定 | **采纳收紧**：锚点只跟随进入 input() 的消息；命令消息仅可作回执引用 |
| D6 | 低 | 同名 skill 永不可调用 | **记录**：需求一句话（已知取舍） |
| D7 | 低 | 带参数非命令行为未写 | **记录**：需求 + 测试 |
| D8 | 低 | deadline 排队期先 fire 仍 deliver | **采纳**：dispatchItem 前置 `item.settled` 检查 |
| D9 | 低 | 回执失败不回滚固定未写 | **记录**：需求一句话 |
| D10 | 信息 | manual/l4 兼容依赖 windowKey 形状 | **标记**：波次验证点 |

骨架判定（评审确认）：管道顺序、串行点形状、bootstrap 语义、core 零改动、
「`imi_backend_send` 不会并发」结论全部成立；§0 与用户冻结规格逐项一致。

## 8. 遗留开放点

- `windowKey` 的具体形状由各 backend 波次自行定型（本文不预设；manual 的形状
  是 D10 验证点）。
- 回执是否引用命令消息：各 backend 出站引用能力内可选（D5 已定锚点规则，
  命令消息仅可作为**回执自身**的引用对象）。
