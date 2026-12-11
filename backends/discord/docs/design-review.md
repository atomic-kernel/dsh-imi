# Discord backend 方案评审（design-review，第 2 轮）

> 评审对象：`backends/discord/docs/design.md`（2026-12-09 18:36 更新版，1039 行）。
> 上一轮结论：`CHANGES_REQUIRED`（B1 start 网络校验、B2 pump 并发守卫）。
> 本轮范围：确认 B1/B2 是否闭环，检查修订是否引入新的合同/顺序问题。
> 评审基准不变：`/tmp/imi-backend-brief.md`、`docs/design/backend-contract.md`、
> `docs/design/architecture.md`、`backends/telegram/`、参考实现
> `xmanrui/dsh-im`（只读）。

## 结论：**APPROVED**

B1、B2 均已闭环；修订没有引入正常路径上的合同/顺序阻断问题。

- **blocking：无**。
- **剩余 non-blocking**：N11（timeout 无上限）、N14（引用块总长口径）、
  N15（`stop` 在 starting 路径上对 null runtime 的判断；防御路径，正常生命周期
  不受影响）、N5 的 fatal-auth 文档取舍（已文档化，可接受）。
- 修订同时吸收了上一轮 N1/N2/N3/N4/N6/N7/N8/N9/N10/N12/N13。

### 复审结论一览

| ID | 上一轮问题 | 本轮状态 | 证据 |
|---|---|---|---|
| B1 | start 内 `GET /users/@me` 阻塞 apply，网络错误导致加载失败 | **CLOSED** | `design.md` §0/§4.1（第 21-23、282-325 行）、§5.4（第 452-462 行）、§8（第 832 行）、§11 Q1（第 966 行）；`runtime-lifecycle` 用例（第 900 行） |
| B2 | pump 缺 `pumping` 守卫/补泵/settled 跳过 | **CLOSED** | `design.md` §7.1（第 654-720 行）、§9.2（第 902 行）；结构与 Telegram `runtime.mjs:334-364` 一致 |
| N1 | 缺 API 测试 | CLOSED | 新增 `api.test.mjs`（第 201、896 行） |
| N2 | runtime deadline timer 不可注入 | CLOSED | `createRuntime` 注入 `setTimeout/clearTimeout`（第 259-267 行）；FakeScheduler（第 869-871 行） |
| N3 | malformed JSON/非对象帧未处理 | CLOSED | §5.9（第 528-542 行）；gateway 用例（第 899 行） |
| N4 | op1 心跳未明确置 `heartbeatAcked=false` | CLOSED | §5.3（第 417-425 行）；gateway 用例（第 899 行） |
| N6 | start-after-stop / stop-during-start 守卫 | CLOSED（有 N15 小尾巴） | §4.1/§4.3（第 286-301、342-365 行）；仍见 N15 |
| N7 | 自定义 URL 的 token 外发面 | CLOSED（文档化） | §2.5（第 158-161 行）、风险 13（第 1010-1012 行） |
| N8 | allowedUsers 合同措辞 | CLOSED（文档化） | §2.2（第 120-123 行）、§10.8（第 958 行） |
| N9 | outboundQuote 口径 | CLOSED（文档化） | §2.3（第 125-132 行）、§7.4（第 769-786 行） |
| N10 | channel_type 可选性 | CLOSED（文档化） | §6.2（第 570-588 行）、§10.7（第 951 行）、§11 Q5（第 970 行） |
| N12 | 日志脱敏测试 | CLOSED | §9.3（第 917-918 行） |
| N13 | README/protocol 必写内容 | CLOSED | §10.7（第 944-957 行） |
| N11 | timeout 无上限 | **仍为 non-blocking** | §2 配置表（第 83-89 行）仍只要求 positive integer |
| N14 | 引用块总长口径 | **仍为 non-blocking** | §6.4（第 608-614 行）、§11 Q7（第 972 行） |
| N15 | 新发现：stop-during-start 时 `runtime.stop()` 可能对 null 解引用 | **新增 non-blocking** | §4.3（第 342-365 行，尤其 349、352 行） |

---

## 1. B1 复审：start 不再联网，botId 来自 READY

### 1.1 闭环证据

1. **`start` 没有任何 REST 身份校验。** 更新版 §4.1 第 6 步只
   `await runtime.start()`，而 `runtime.start` 只注册 handler、调用
   `gateway.start()`、检查 stop-during-start、标记 started；`gateway.start()`
   按 §5.1（第 390 行）“只创建 WebSocket 并立即 resolve”，不等待 HELLO/READY。
   设计已在 §4.1“关键取舍（B1）”（第 305-315 行）明确：网络不可达/DNS/超时
   不会让 apply 失败，token 无效由后台 4004 / REST 401 暴露。
2. **全文不再调用 `/users/@me` 或 `getCurrentUser`。** 用 grep 核对：
   除 §11 Q1（第 966 行）解释“不调 `/users/@me`”外，没有残留调用；
   `createDiscordApi` 接口（第 246-250 行）只剩 `createMessage`。
3. **botId 来源改为 READY。** §5.4（第 452-462 行）在 READY 时保存 session/
   resume URL/user，并调用 `readyHandler({ id, username })`；runtime 侧
   `handleReady` 保存 `botId/botUsername`；§6.1 第 3 步（第 554 行）和 §6.5
   （第 630-644 行）明确 botId 未就绪时防御性丢弃，正常协议下 READY 先于所有
   `MESSAGE_CREATE`。
4. **测试已覆盖 B1 行为。** §9.2 `runtime-lifecycle`（第 900 行）：
   “start 不调用任何网络/API；fake gateway + emitReady；READY 前 guild mention
   不调 core；emitReady 后 botId 生效；READY 缺 id 保持 null”。这正好验证
   “start 只保证已开始、登录在后台”的合同语义。
5. **合同条款对齐。** 合同 §1（`backend-contract.md:42`）要求返回时只保证
   “已开始”，登录失败按策略重试；§10（`:275`）要求网络错误后台重试、不阻塞
   apply。更新版符合；配置/凭据**缺失**仍在 start 抛错（§4.1 第 3 步）。

### 1.2 是否引入新的合同/顺序问题

- **正常时序**：start 无网络 → 返回 → READY 到达 → `handleReady` 设置 botId
  → MESSAGE_CREATE。READY 先于 MESSAGE_CREATE 是 Gateway 协议保证；
  botId 未就绪的防御丢弃不会在正常路径触发。**无新问题。**
- **`start` 返回前后**：`runtime.start` 在 `gateway.start()` 返回后设置
  `started = true`；`gateway.start()` 是立即 resolve，READY/MESSAGE 都是后续
  事件任务，不会在 started 设置前投递业务消息。**无新问题。**
- **token 无效**：start 成功、Gateway 4004 fatal、REST 401；README 已写
  “修正后需重启”。这与合同“不要求已登录”一致；**可见性由日志保证**。
  B1 不要求启动时 fail-fast，这里没有回退到旧行为。
- **`READY` 缺 `d.user.id`**：botId 保持 null，后续入站防御丢弃并 warn；
  这是协议异常路径，不影响正常连接。可接受。
- **唯一残留**：`imi_backend_stop` 在 `starting` 时对 runtime 的 null 判断
  （N15，见 §4）。它影响的是“stop during start”的防御路径，不是 B1 正常路径；
  非阻断。

---

## 2. B2 复审：pump 守卫、补泵与 settled 跳过

### 2.1 闭环证据

更新版 §7.1（第 654-720 行）已给出可直接实现的结构：

- `pumping` 守卫：第 675-679 行，`if (pumping || stopped) return`，
  同一时刻只有一个消费循环。
- `while (!stopped && queue.length > 0)` + `queue.shift()`：第 683-684 行。
- `if (item.settled) continue`：第 685 行，deadline/stop 已 settle 的项跳过。
- `try/catch/finally` + `currentItem` 清理 + 幂等 `settleItem`：第 681-703 行。
- **`finally` 补泵**：第 699-702 行，`pumping = false; if (!stopped &&
  queue.length > 0) pump()`，覆盖“循环退出判断后、pumping 置回前入队”的丢唤醒
  竞态。
- **每个 chunk 前/请求 await 返回后检查 `stopped || item.settled`**：
  第 711-713 行；stop 后不会多发一个分片。
- **stop 顺序**：第 714-716 行，stopped → abort current → 清空队列并 settle
  false → 清 deadline timer；pump finally 看到 stopped 不再启动。
- **deadline timer 可注入**：第 665-666 行；与 N2 的修复一致。
- **`settleItem` 幂等**：第 667-668 行，deadline/stop/pump 三方 settle 安全。

### 2.2 测试覆盖

§9.2 `runtime-send`（第 902 行）已加入：

- 第一个请求延迟、第二个已入队：分片不交错且整体顺序 = 调用顺序；
- pump 退出边界补泵（微任务钩子在循环退出瞬间入队，第二条不被 deadline 漏掉）；
- deadline 已 settle 的 item 被 pump 跳过；
- stop 中断当前发送、不再发后续 chunks；
- FakeScheduler 确定性推进 deadline。

这些用例正对上一轮 B2 的失败模式，**测试计划闭环**。

### 2.3 是否引入新的顺序问题

- `pumpLoop` 的 `finally` 在 `stopped` 时不再补泵；stop 已清空队列并 settle，
  不会留下未处理项。**无问题。**
- `pump()` 在 `pumping === true` 时直接返回；`finally` 补泵覆盖了该窗口。
  **无问题。**
- `settleItem` 在 pump 的 `finally` 中正常成功也调用一次，幂等；成功路径的
  `ok = !stopped && !item.settled` 在 `deliver` 返回后同步计算，deadline 任务
  不能在这段同步代码中插入。**无问题。**
- `currentItem` 在 `finally` 先清空再 settle；`stop` 通过 `currentItem`
  abort 当前项；同步代码无插入点。**无问题。**
- B2 没有引入新的合同/顺序问题。

---

## 3. 逐项检查（更新版）

### 3.1 合同接口与生命周期

| 检查项 | 结论 | 说明 |
|---|---|---|
| 只导出三个合同函数 | 通过 | §3/§4.1 仍明确 `index.mjs` 只导出三个；只相对 import `../../../src/port.mjs`，无 DSH/cordis。 |
| logger 校验 | 通过 | §4.1 第 1 步精确错误；§4.5 只用 `context.logger`；logger 调用 try/catch。 |
| start 配置/凭据缺失抛错 | 通过 | 缺 token、非法 allowedUsers/outboundQuote/timeout/URL 在 `parseBackendConfig` 抛；不联网。 |
| start 网络错误后台重试 | **通过（B1 CLOSED）** | §4.1/§8 明确 start 不联网；Gateway 后台重连；README 写 token 错误在后台日志。 |
| start 不等待 READY | 通过 | §4.2/§5.1；`gateway.start()` 立即 resolve。 |
| stop 幂等 | 通过（N15 防御路径） | 正常 start 后 stop：置空 runtime → stop；重复 stop no-op；不碰 DSH/磁盘。 |
| stop 后不再调用 core | 通过 | 入站同步；入口检查 stopped；无异步引用拉取。 |
| 未完成 send stop 后 false | 通过 | §4.3/§7.6：abort current、清队列、settle false、清 timer。 |
| send 返回 Promise<boolean>、不抛 | 通过 | 无 output/未 start/已 stop/空文本 false；API/网络/429/超时转 false。 |
| send 并发顺序/分片连续 | **通过（B2 CLOSED）** | §7.1 单消费者 + pumping + 补泵；见 §2。 |
| send 有限返回 | 通过 | deadline timer + 请求 timeout + 429 deadline；N2 已解决测试确定性。 |
| 只文本、不越界 | 通过 | 非目标仍未变：无附件/Thread/编辑/Reactions/卡片/DSH 语义。 |

### 3.2 Gateway

| 检查项 | 结论 | 说明 |
|---|---|---|
| intents 37377 | 通过 | §5.4 常量与测试；无多余 intent。 |
| HELLO/IDENTIFY/RESUME | 通过 | §5.2-§5.5；resume URL 优先、resume 补发由 LRU 去重。 |
| 心跳 jitter/ACK/zombie | 通过（N4 CLOSED） | §5.3：任何心跳发送置 `heartbeatAcked=false`；op1 触发也在内；下个 tick 未 ACK close。 |
| session/seq/op9/close code | 通过 | §5.5-§5.7；4004/4013/4014/4010-4012 fatal；4007/4009 清 session；其他退避。 |
| 重连退避 | 通过 | `[1,3,5,10,30]s`，READY/RESUMED 重置，只一个 timer。 |
| 旧事件隔离 | 通过 | generation + stopped/fatal 检查；stop close(1000)。 |
| malformed JSON/非对象帧 | 通过（N3 CLOSED） | §5.9：JSON.parse try/catch、非对象忽略、handler 异常不破坏 socket；测试覆盖。 |
| READY 交接 bot user | 通过（B1 CLOSED） | §5.4：保存 user、调 readyHandler；缺 id warn 不设置。 |
| MESSAGE_CREATE 转发 | 通过 | 只分发；业务过滤在 runtime。 |

### 3.3 入站

| 检查项 | 结论 | 说明 |
|---|---|---|
| DM 全部接收 | 通过 | `guild_id` 缺失；`channel_type=3` 丢弃；字段缺失按 DM（N10 文档化）。 |
| guild 仅真实 mention | 通过 | `mentions` 数组含 bot；手写 `<@id>`、仅回复未 mention 不算。 |
| botId 就绪前防御 | 通过（B1 关联） | §6.1 第 3 步/§6.5：botId null 丢弃，正常 READY 先于消息。 |
| 自己/bot/webhook/系统事件 | 通过 | author.bot/self/webhook/type 非 0/19（含 21）丢弃。 |
| 正文清洗/空正文/纯附件 | 通过 | guild 删 `<@id>`/`<@!id>`，DM 不删；只读 content；空丢弃；文字+附件只送文字。 |
| 引用拼装 | 通过 | `referenced_message.content`；每行 `> `；空行 `> `；跨频道省略；不递归/不 REST 补拉；引用内 @bot 不删。 |
| allowedUsers | 通过（N8 文档化） | user id 字符串；拒绝 number；ID 不是 username，README/合同建议已写。 |
| 去重 | 通过 | 全局 LRU 1000；resume 重复；不持久化。 |
| 一次气泡一次 core | 通过 | 单个 text 一次 sendInput；多行不拆；输出点先更新再 core。 |
| core 异常 | 通过 | sync/Promise 都被吞并记录，不打印正文。 |

### 3.4 出站

| 检查项 | 结论 | 说明 |
|---|---|---|
| 1900 无损分段 | 通过 | 复用 Telegram 算法改 1900；代理对/CRLF/最后一行/硬切；`join('')===原文`。 |
| REST 形状 | 通过 | API 测试（N1）覆盖 URL/method/`Authorization: Bot`/UA/`redirect:'error'`/body。 |
| allowed_mentions | 通过 | 每分片 `{parse:[], replied_user:false}`；API 测试。 |
| outboundQuote | 通过（N9 文档化） | `none`/`last-input`；仅每条逻辑消息第一条物理气泡；`message_reference` 形状/`fail_if_not_exists:false`；README 口径。 |
| 429 | 通过 | 每分片一次；body/header/1s 回退；原始等待先查 deadline，再截 10s；abort 响应；第二次 false。 |
| deadline | 通过 | 入队起算；请求 timeout min(connect, remaining)；注入 timer；到点 abort false。 |
| 输出点 | 通过 | 入队快照；core 前更新；发送不移动；无 output false。 |
| 错误分类 | 通过 | 401/403/404/400/5xx/网络/超时 false 不重发；401 不关 Gateway。 |
| 部分送达/stop | 通过 | 前段成功后续失败 false；不撤回/重发；stop 后续 chunk 检查。 |

### 3.5 错误与安全

| 检查项 | 结论 | 说明 |
|---|---|---|
| token 来源/校验 | 通过 | 只从 env；非空/<=512/无空白控制字符；不照搬三段正则。 |
| 不泄露 token/正文 | 通过 | §4.5/§8：不记录 Authorization/body/正文；4004/token rejected 不含 token；N12 日志断言。 |
| 日志方式 | 通过 | 只用 context.logger；固定前缀；try/catch；无 console。 |
| URL 可信边界 | 通过（N7 文档化） | 自定义 URL 会收到 token；§2.5/风险 13/README 写“仅可信私有网关”。 |
| allowedUsers 访问控制 | 通过 | 唯一访问控制；按 user id；README 建议生产显式配置。 |
| token 失效可见性 | 通过 | start 不失败；4004/REST 401 日志；修正后重启。 |

### 3.6 测试

| 检查项 | 结论 | 说明 |
|---|---|---|
| 离线、无 SDK | 通过 | 无 npm 依赖；fake fetch/WebSocket/scheduler/sendInput；不绑定全局 port。 |
| API 层测试 | 通过（N1 CLOSED） | `api.test.mjs` 覆盖 header/body/429/错误分类/超时/脱敏；fake fetch。 |
| 定时器确定性 | 通过（N2 CLOSED） | FakeScheduler 注入 gateway/runtime/api；deadline/请求 timeout 可推进。 |
| 并发/补泵测试 | 通过（B2 CLOSED） | runtime-send 覆盖交错、补泵、settled skip、stop chunk。 |
| Gateway 边界测试 | 通过 | malformed JSON、op1 ack、op9、close code、READY handler、generation。 |
| index 成功 start 覆盖 | 接受（可视为 N16） | index 不联网成功路径未直接测；设计明确由 runtime fake gateway 覆盖，理由充分。 |
| 测试入口 | 通过 | `node --test backends/discord/tests/*.test.mjs`；根 npm test 通配已含。 |

### 3.7 集成与过度设计

| 检查项 | 结论 | 说明 |
|---|---|---|
| `src/backends.mjs` 注册 | 通过 | 路径正确；lead 执行。 |
| 不新增依赖 | 通过 | `dependencies` 不变；`files` 通配覆盖 src。 |
| Node 版本 | 通过 | engines >=22；README 建议 22.4。 |
| Developer Portal/权限 | 通过 | MESSAGE_CONTENT；68608；Thread 另加 1<<38；intents 37377。 |
| 文档产物 | 通过 | README/protocol 必写项已列（N13）。 |
| 过度设计 | 通过 | 7 模块与 Telegram 对齐；无 state/重放/重连框架；start 无网络后更简单；Rate/backoff 为协议最低要求。 |

---

## 4. 剩余 Non-blocking

### N11. `sendTimeoutMs`/`connectTimeoutMs` 仍无上限

**位置**：`design.md` §2 配置表（第 83-89 行）、§2.4（第 135-143 行）。

**问题**：只校验 positive integer；Node `setTimeout`/timer 对超过 2^31-1 的值
会截断/警告，极端配置会导致异常短的超时或不可预期行为。两轮均未处理。

**建议**：在 `parseBackendConfig` 给两个 timeout 加上限（例如 1_000..600_000ms），
或至少在 config 测试/README 写明合理范围。非阻断。

### N14. 引用块“1000 UTF-16”是原文上限还是最终块总长

**位置**：`design.md` §6.4（第 608-614 行）、§11 Q7（第 972 行）。

**问题**：1000 限制作用在 `referenced_message.content` 原文；最终拼进 core 的
引用块每行还有 `> ` 前缀、末尾 `…`，实际长度会略超 1000。若 1000 是 prompt
预算，应说明口径；若要求最终块 <=1000，需要把前缀计入截断。

**建议**：README/protocol 或 §6.4 明确“引用原文上限 1000，最终块约
1000 + 2×行数”；不是合同问题，非阻断。

### N15. `stop` 在 starting 路径上对 null runtime 的判断（修订新引入）

**位置**：`design.md` §4.3（第 342-365 行，尤其第 349、352 行）。

**问题**：`imi_backend_stop` 第 1 步只在 `!runtime && !starting` 时返回；
当 `start` 正在进行（`starting=true`，模块级 `runtime` 尚未赋值，仍为 null）时，
会继续执行第 2 步 `runtime = null`，随后第 3 步 `runtime.stop()` 对 null 解引用。
设计文字说“start 会在 runtime.start() 返回后看到 stopped，停止新 runtime”，
说明 stop 自己不应调用新 runtime；但第 3 步没有写这个条件。

**影响**：仅 stop-during-start 防御路径；核心正常生命周期不会并发 stop，
所以不阻断。测试计划在 runtime 层覆盖了 stop-during-start（第 900 行），
但 index 层的 `imi_backend_stop` 路径没有被覆盖，按当前文字实现会 TypeError。

**期望**：

```js
async function imi_backend_stop() {
  if (!runtime && !starting) return
  stopped = true
  const current = runtime
  runtime = null
  if (current) await current.stop()   // starting 时由 start 的 post-await 清理
}
```

并增加 index 层测试：start 的 `gateway.start` 用 deferred Promise，期间调用
`imi_backend_stop`，断言 start 最终 reject、没有 Gateway 泄漏、stop 本身不抛。
建议在实现阶段顺手修掉；不阻断方案批准。

### N5（残留，已文档化）. 4004/4013/4014 fatal 与合同“认证失败重试”措辞

**位置**：`design.md` §5.7（第 499-516 行）、§8（第 833-834 行）、§11 Q15（第 980 行）。

**状态**：设计选择 fatal、不自动重连，并要求 README 写“修 token/intent 后重启”。
这与 Telegram 启动 fail-fast、参考实现 fatal 的行为一致，且避免日志风暴/identify
限额；合同 §2 的“认证失败重试”是平台无关措辞。可接受；若 lead 希望字面满足，
可改为长延迟（如 60s）重试，但不建议首版做。非阻断。

### N16（可选）. `index.test` 未直接覆盖成功 start

**位置**：`design.md` §9.1（第 886-889 行）、§9.2 `index.test`（第 903 行）。

**状态**：设计明确“index 成功 start 需要真实 Gateway，保持不联网原则不新增该用例；
成功路径由 runtime fake gateway 覆盖”。这是合理的测试取舍；只是 `index` 的
wiring（api/gateway ↔ runtime、stopped 检查、赋值）没有端到端 fake 测试。
若希望更稳，可注入 fake api/gateway factory 给 index；首版非必须。非阻断。

### 已关闭/已吸收的上一轮项

- N1 API 测试：已加 `api.test.mjs`。
- N2 runtime timer 注入：已加。
- N3 malformed JSON/非对象帧：已写并测试。
- N4 op1 心跳 ACK：已写并测试。
- N6 start-after-stop/stop-during-start：已加守卫与 runtime 层测试；index 层见 N15。
- N7 URL token 外发面：已文档化（未移除配置，接受）。
- N8 allowedUsers 合同措辞：已文档化并建议 lead 改合同。
- N9 outboundQuote 口径：已明确第一条物理气泡。
- N10 channel_type 可选性：已文档化。
- N12 日志脱敏测试：已覆盖 401/4004/429/发送失败/stop。
- N13 README/protocol 必写内容：已列。

---

## 5. 修订是否引入新的合同/顺序问题

结论：**仅 N15，非阻断**。

- B1 的正常路径（start → READY → MESSAGE_CREATE）顺序正确：start 无网络、
  gateway.start 立即返回、READY 设置 botId；没有“start 等待网络”或
  “botId 未就绪却处理 guild mention”的正常路径。
- B2 的并发路径（send 入队 → pump → deliver → settle；stop）内部自洽：
  pumping 守卫 + finally 补泵 + settled 跳过 + chunk 前检查，未发现新的
  丢项、插队或 stop 后多发送路径。
- N15 只在 stop-during-start 防御路径触发，且设计已声明核心正常路径不会并发
  stop；按“只要求用户知道异常存在、异常处理从简”的 AGENTS 原则，不需要为它
  阻塞方案。
- B1 带来的可见性变化（token 无效不 fail-fast）已有 README/风险条目覆盖，
  不是合同问题。

---

## 6. 代码评审/验收重点

实现后 `code-review.md` 应用以下检查（本文件只评审方案，不写代码）：

1. `src/index.mjs`：三个导出；logger 首检；start 无 `/users/@me`/`getCurrentUser`；
   `stopped` 守卫；stop 先取 current 再置空（修 N15）；`next` 清理有 null 保护。
2. `src/runtime.mjs`：`handleReady` 设置 botId；botId 空时入站丢弃；pump 按
   §7.1 结构；`settleItem` 幂等；deadline timer 注入；stop 清队列/abort/清 timer；
   deliver 每个 chunk 前后检查 stopped/settled。
3. `src/gateway.mjs`：start 不等待 HELLO/READY；READY 调 readyHandler；
   malformed JSON/非对象帧吞掉；op1 心跳置 acked=false；close code 分类；
   generation/stopped 隔离。
4. `src/api.mjs`：无 getCurrentUser；Bearer 之外的 `Authorization: Bot`；UA；
   redirect error；allowed_mentions；429 body/header；无重试；错误不含 token/body。
5. `src/inbound.mjs`：botId 空防御；DM/guild/mention/quote/allowedUsers/type。
6. `src/segment.mjs`：1900 无损、代理对/CRLF/footer。
7. 测试：`node --test backends/discord/tests/*.test.mjs` 离线通过；
   重点看 runtime-send 的补泵/交错/deadline、runtime-lifecycle 的 READY/stop、
   api.test 的 header/body/429、gateway 的 malformed/op1。
8. 日志：401/4004/429/发送失败/stop 均不含 token、`Bot `、正文/引用。
9. lead 集成：`src/backends.mjs` 注册、README/docs README、无新依赖。

---

## 7. 摘要

- **verdict**：`APPROVED`
- **blocking**：无。
- **nonBlocking**：N11（timeout 上限）、N14（引用块总长口径）、
  N15（stop-during-start 的 null runtime 防御；实现时修）、N5 残留
  （fatal auth 文档取舍，已文档化）、N16（可选 index 成功 start 端到端 fake 测试）。
- **B1/B2**：均已闭环；修订没有引入正常路径的合同/顺序阻断问题。
