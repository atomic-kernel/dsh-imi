# 企业微信智能机器人 backend 方案评审（design-review，第 2 轮）

> 评审对象：`backends/wecom/docs/design.md`（2026-12-09 修订版，共 1248 行；
> 行号按本轮复审时文件）。
> 评审基准：`/tmp/imi-backend-brief.md`、`docs/design/backend-contract.md`、
> `docs/design/architecture.md`、`backends/telegram/` 模板、参考实现
> `xmanrui/dsh-im` 的 `src/channels/wecom/`（只读）。
>
> 复审范围：**方案级**，不评审尚未实现的代码。本文只更新评审文档，
> 不修改 `design.md`、不修改任何实现代码。
>
> **最终结论：APPROVED**

## 0. 复审结论

第 1 轮的三个阻断项均已闭环：

- **B1 已闭环**：`start` 不再等待 `authenticated`，只做配置校验、创建 client、
  注册监听、`connect()` 后立即返回；`ready` 由 `authenticated`/`disconnected`/
  `reconnecting`/终态/被踢事件维护；网络/认证失败只记日志、`ready=false`，
  不再让插件 apply 失败。`connectTimeoutMs` 已删除。
- **B2 已闭环**：§7.3 明确定义了 `pumping` 守卫、`currentItem`、幂等 `settleItem`、
  `finally` 补泵、`item.settled` 跳过、stop 与 pump 的交互；测试计划增加了并发交错、
  丢唤醒、settled 跳过、stop 在途等用例。
- **B3 已闭环**：`segmentText` 伪代码最后一段改为只在 `start < text.length` 时追加，
  并明确“每个 chunk 非空”；segment 测试增加了短文本、末尾换行、单字符、边界字节等用例。

新增的 `createRuntimeSlot` **不构成过度设计，也没有与 index/stop 语义冲突**：
它是一个约 40 行、无新文件/无外部依赖的纯状态机，解决的是第 1 轮 N2 的
“启动中 stop / stop 后二次 start”竞态，并提供了 fake runtime 注入 seam。
需要保持它最小、只作为内部实现；不要继续扩展成通用生命周期框架。

未 ready 时 `send` 直接返回 false 与 core 输出的关系是**合同允许的取舍**：
core 收到 false 后记日志、发失败气泡；若此时仍未 ready，失败气泡本身也会 false，
core 只记日志；不会循环。这一点需要在 README 中写清“断线期间输出可能丢失且
失败提示也不一定可见”，但不阻断方案。

**剩余 blocking：无。**
**剩余 non-blocking：N1–N8**（见第 6 节），其中 N1（`ok` 末尾多检查 `ready`）
建议在实现时顺手修掉，但不影响方案批准。

---

## 1. 复审方法与已核实事实

本轮重点重读了修订后的：

- `design.md` §0、§3、§4.1–§4.2、§5.1–§5.5、§6.4、§6.8、§7.2–§7.5、
  §8、§9、§10、§11、§13、§14；
- `@wecom/aibot-node-sdk@1.0.7` tarball 的 `dist/index.d.ts`、`dist/index.esm.js`
  （未执行 `npm install`，未改仓库）；
- `backends/telegram/src/runtime.mjs:334-364`、`segment.mjs:19-47`；
- 合同 §1/§3/§5/§6/§10 与第 1 轮 review 的 B1/B2/B3 原文。

关键事实仍与第 1 轮一致：

| 事实 | 证据 | 结论 |
|---|---|---|
| 1.0.7 主动发送无 `text` 分支 | `dist/index.d.ts:600`；`SendTextParams` 只导出未用于 `sendMessage` | markdown 选择正确 |
| `sendMessage` 每条新 `reqId` | `dist/index.esm.js:1149-1155` | backend FIFO 仍必要 |
| ack 超时 5000ms | `dist/index.esm.js:229` | deadline/ack 依据 |
| 被踢事件 `event.disconnected_event` | `dist/index.d.ts:791`；`dist/index.esm.js:379-399` | 事件名正确，不重连 |
| 终态 code/name | `dist/index.d.ts:20-35` | `isTerminalSdkError` 依据 |
| `BaseMessage` 无 mention 列表 | `dist/index.d.ts:141-190` | 群 @ 仍是平台假设，不是协议保证 |
| `mixed`/`quote` 结构 | `dist/index.d.ts:127-165` | text/mixed 提取、quote 省略图片正确 |
| 1.0.7 `connect()` 返回 `this` | `dist/index.esm.js` 的 `WSClient.connect()` | “不等待 thanable”表述已修正 |
| Telegram pump 结构 | `runtime.mjs:334-364` | B2 对照基线 |
| Telegram segment 循环 | `segment.mjs:19-47` | B3 对照基线 |

---

## 2. B1/B2/B3 闭环核对

### 2.1 B1：start 立即返回，ready 事件驱动

**设计位置**

- `design.md:18`（§0 生命周期）
- `design.md:282-302`（§5.1 状态；`start` 只保证 started，不保证 ready）
- `design.md:304-342`（§5.2 启动顺序与网络/认证失败处理）
- `design.md:344-369`（§5.3 事件表）
- `design.md:447-459`（§5.5 启动失败清理）
- `design.md:878-880`（§9 合同映射）
- `design.md:997-1021`（runtime-lifecycle 测试）
- `design.md:1241`（§14 验收）

**核对**

1. `start` 顺序：logger → `closed` 守卫 → 配置校验 → 创建/复用 slot →
   `await slot.start()`。`runtime.start()` 内部：依赖校验 → `await createClient`
   → 检查 stopped → 校验 client → 注册监听 → `started = true` → `client.connect()`
   → 立即返回。**没有 `authenticated` 等待，也没有 `connectTimeoutMs`。**
2. `ready` 初值 false；只有 `authenticated` 后 true；`disconnected`/`reconnecting`/
   终态/被踢后 false；事件处理器检查 stopped/当前 client。
3. 网络/认证失败只记录日志、`ready=false`，SDK 后台重试；终态只记 error，
   插件保持加载；只有配置、SDK 缺失、client 构造/方法非法、`connect()` 同步抛错、
   启动中 stop 会让 `start` 失败（§5.5）。
4. 测试覆盖：
   - fake `connect()` 不发事件时 `start` 立即 resolve，`ready=false`、`send` false；
   - 后台 emit `authenticated` 后 `ready=true`；
   - 启动期间 `error`/`disconnected`/`reconnecting` 不 reject `start`；
   - 启动期间终端 error 不 reject `start`；
   - stop 打断启动；
   - 旧 client 迟到事件不改变状态。
5. `start` 仍 `await createClient`（SDK 动态 import/构造），这是本地依赖加载，
   不是网络等待；SDK 缺失时按依赖错误让 start 失败，符合共同说明 §5/§10。
6. 第 1 轮担心的“15s 超时掩盖认证失败”已消失；`auth-failed` 固定摘要用于普通
   认证失败诊断（§5.3）。

**结论：B1 已闭环。**

### 2.2 B2：pump 守卫、补泵、settled 跳过、stop 交互

**设计位置**

- `design.md:708-783`（§7.3 队列、pump、stop 交互）
- `design.md:785-806`（§7.4 deadline/失败，含 N5 说明）
- `design.md:808-817`（§7.5 stop 与在途发送）
- `design.md:1037-1059`（runtime-send 用例）
- `design.md:1242`（§14 验收）

**核对**

1. `pump()` 有 `pumping` 守卫，`pumpLoop` 只允许一个消费者；
2. `pumpLoop` 的 `finally` 把 `pumping=false`，并在 `!stopped && queue.length > 0`
   时补泵，覆盖“判断为空→新入队”的丢唤醒窗口；
3. `queue.shift()` 后 `if (item.settled) continue`，deadline 已 settle 的 item
   不会被再次发送；
4. `settleItem` 幂等（deadline/stop/pump 三方都可能 settle），清 timer；
5. `deliver` 每个 chunk 前检查 `stopped`/`item.settled`/`ready`/deadline；
6. stop 先置 stopped，settle 当前 item 和队列、清 timer；pump 在下一个检查点退出，
   finally 不再补泵；stop 不等待 pump 无限结束；
7. 测试覆盖并发 A/B/C 顺序、分片连续、pump 退出边界连续入队、settled 跳过、
   stop 在途、deadline 不取消在途请求、日志脱敏。

**一个不影响批准的残留**：`pumpLoop` 末尾
`ok = !stopped && !item.settled && ready`（`design.md:746`）在“所有 chunk 已成功、
但随后刚好收到 disconnected/terminal 事件”时会把成功消息标成 false。`deliver`
已经在每个 chunk 前检查过 ready，因此末尾的 `&& ready` 不是必需，建议改为
`ok = !stopped && !item.settled`。见 N1；不阻断方案。

**结论：B2 已闭环。**

### 2.3 B3：无空 chunk

**设计位置**

- `design.md:650-706`（§7.2 分段）
- 关键修正 `design.md:690-692`：最后一段只在 `start < text.length` 时追加
- `design.md:970-985`（segment 用例）
- `design.md:1244`（§14 验收）

**核对**

1. 伪代码现在：
   ```text
   chunks.push(text.slice(start, cut))
   start = cut
   // 最后一段只在还有剩余时追加
   if (start < text.length) chunks.push(text.slice(start))
   ```
2. 规则明确“每个 chunk 非空；空输入返回 []”；其中 `join('') === text` 仍保留。
3. 测试覆盖 `segmentText('hello', 18000)` 必须为 `['hello']`（不是 `['hello','']`）、
   所有 chunk 非空、末尾 `\n`/`\r\n`、总字节恰好等于 max、单字符 `'a'`/max=4、
   长文本 18000 预算、join 无损。
4. 之前模拟的 `['hello','']`、`['a\nb\n','c','']` 反例已从伪代码消除。

**结论：B3 已闭环。**

### 2.4 闭环一览

| ID | 修订证据 | 状态 |
|---|---|---|
| B1 | `design.md:304-342`、`:447-459`、`:878-880`、`:997-1021`、`:1241` | **closed** |
| B2 | `design.md:708-783`、`:1037-1059`、`:1242` | **closed**（残留 N1） |
| B3 | `design.md:650-706`、`:970-985`、`:1244` | **closed** |

---

## 3. `createRuntimeSlot` 专项检查

### 3.1 它做了什么

`design.md:371-429` 在 `runtime.mjs` 中新增纯状态机：

- `runtime`：已成功 `start` 的实例；
- `pending`：正在 `start` 的实例；
- `starting`：`start` 进行中；
- `start()`：创建 next、`pending=next`、`await next.start()`；若 pending 被
  stop 清空，则 stop next 并抛 `STOPPED`；否则 `runtime=next`；catch 中 stop next；
- `stop()`：取 `runtime ?? pending`，清空两者，`await current.stop()`；
- `send()`：`runtime ? runtime.send(text) : Promise.resolve(false)`。

`index.mjs` 只持有 `slot` 和 `closed`：`stop` 时 `closed=true` 再 `slot.stop()`；
`start` 在配置校验前拒绝 closed；`send` 转发。

### 3.2 是否过度设计

**结论：不算过度设计，但处于“可接受的上界”。**

理由：

1. 约 40 行、没有新增文件、没有外部依赖；导出的只是一个 per-backend 状态机，
   不属于 backend 合同，不影响 `index.mjs` 的三导出。
2. 它解决的是真实竞态：`start` 在 `await createRuntime()/next.start()` 期间
   `stop` 会看到 `runtime=null`；第 1 轮 N2 已指出，若不处理，stop 返回后
   start 可能把已停实例安装为 runtime。
3. 纯状态机 + `createRuntime` 注入让 index 的启动/停止竞态可以离线测试，
   这是比“在 index 里塞 4 个模块级变量”更好的可测性；没有新增 `index-state.mjs`。
4. 没有出现新的分层/通用框架；它仍然只服务一个 backend 的一个生命周期。

**需要保持的约束**：

- 将其视为内部实现细节，不要继续扩成通用生命周期/通用队列；
- 不要给 slot 增加更多模式（如自动重试、自动重启），否则才是过度设计；
- 如果实现时发现它超过约 50 行，优先简化而不是加状态。

### 3.3 与 index/stop 语义是否冲突

**结论：无冲突，语义闭合。**

逐项核对：

1. **启动中 stop**：`slot.stop()` 取 `pending`，清空 `runtime/pending` 后
   `await pending.stop()`；`next.start()` 返回后 slot 检查 `pending !== next`，
   stop next 并抛 `STOPPED`；index `start` 收到 reject，不会安装 runtime。
2. **start 失败**：slot catch 调 `next.stop()` 后 rethrow；`runtime/pending/starting`
   复位；index 不保留 running 实例。
3. **stop 后 start**：index `closed` 在配置校验前拒绝；即使 slot 本身没有 closed，
   也不会通过 index 重新 start。
4. **stop 幂等**：index 重复调用安全；slot 第二次看到 runtime/pending 都 null，
   直接返回；runtime stop 自身幂等。
5. **send 竞态**：slot 只在 `runtime` 非空时转发；start pending / stop 后 /
   start 失败时一律 false；不会把 send 发到 pending 实例。
6. **slot 自身允许 start 失败后重试**：测试明确“slot 本身无 closed”；index
   `closed` 只在 stop 后置位。这是有意的：失败重试不违反“正常生命周期只 start
   一次”，stop 后 start 仍被 index 拒绝。

**两个边缘（非阻断）**：

- 如果 `createClient` 在 stop 之后**永不 settle**，`slot.stop()` 会正常返回
  （runtime.stop 不等待 createClient），但 `slot.start()` 的 Promise 会一直 pending，
  `starting` 保持 true；index 已 closed，send false，没有 core 调用。正常 SDK
  import/构造不会这样，测试用 deferred 也覆盖了“resolve 后 STOPPED”的路径；
  建议实现时保证 stop 路径不留下悬挂的 start Promise，或在测试中明确接受。
- `index.mjs` 的成功连接路径没有 SDK 注入 seam；slot 状态机和 runtime 测试覆盖了
  同一实现，但 index 的接线本身（创建 slot、closed 守卫、转发 send/stop）只能靠
  代码评审和简单配置失败/closed 测试。见 N3；不阻断。

**结论：`createRuntimeSlot` 可以保留；当前没有过度设计或 index/stop 语义冲突。**

---

## 4. 未 ready 时 `send` false 与 core 输出的关系

### 4.1 设计与合同

- `send` 前置检查（`design.md:716-718`）：未 `started`、已 `stopped`、
  `ready !== true`、无 `output` → `Promise.resolve(false)`；
- `deliver`（`design.md:760-766`）每个 chunk 还检查 `ready`，断线时停止剩余分片；
- 合同 §6 要求 `send` 有限时间返回；未要求未 ready 时必须排队；合同 §1 也没有
  保证 start 后已登录。因此**未 ready 直接 false 是合同允许的取舍**。
- 设计明确“不排队等重连”，理由是避免重连后发送过期消息；这与单窗口输出模型一致。

### 4.2 core 会看到什么

按合同 §6 的失败语义：

1. core 调 `send` → backend false；
2. core 记日志，并把固定失败气泡 `[发送失败] 消息未送达。` 交给发送链；
3. 如果此时仍未 ready，失败气泡的 `send` 也会 false，core 只记日志；
4. 不会形成循环，也不会永久 pending；
5. 恢复连接后不会补发原消息或失败气泡。

所以用户可能看到的是“没有回复，也没有失败提示”，这是断线期间的真实体验。
README/protocol 应写清：

- 断线/未认证/重连期间 `send` 直接 false，不排队；
- core 的失败气泡本身也可能发不出去；
- 恢复后不补发，需要用户重发/重新操作；
- `send` 成功只表示 ack 成功，不表示用户已读。

### 4.3 `ok` 末尾 `&& ready` 的问题（N1）

`design.md:746`：

```text
ok = !stopped && !item.settled && ready
```

`deliver` 已经在**每个 chunk 发送前**检查 `ready`；所有 chunk 成功意味着每次发送
都是在 ready 时完成的。末尾再要求 `ready`，只可能把“已经全部送达”的消息标成
false：如果最后一个 ack 之后、`ok` 执行之前刚好收到 `disconnected`/终态/被踢事件，
用户会先收到正常消息，再收到一个失败气泡。这是 false negative，不是数据丢失。

建议：

```text
ok = !stopped && !item.settled
```

或保留 per-chunk ready 检查，但不要在最终结果里再叠加 ready。补一个测试：
fake 在最后一个 `sendMessage` resolve 后立刻 emit `disconnected`，断言 send 仍为
true（或者明确接受 false，并在文档写“可能误报失败”）；首版建议改成 true。

**结论：未 ready 时 send false 本身不阻断；N1 是建议修的小问题。**

---

## 5. 逐项检查

### 5.1 合同接口与生命周期

| 检查项 | 结论 | 说明 |
|---|---|---|
| 只导出三个合同函数 | 通过 | `index.mjs` 只导出 `imi_backend_start/stop/send`；slot/常量不影响。 |
| 零 DSH import | 通过 | 只相对 import `../../../src/port.mjs`；SDK 只在 `client.mjs` 函数内动态 import。 |
| `start` 先校验 logger | 通过 | 精确错误 `imi_backend_start: missing context.logger`，先于 closed/配置/SDK。 |
| 配置/凭据错误直接抛 | 通过 | env、allowedUsers、sendTimeoutMs、wsUrl 校验；错误只含变量名/键名。 |
| `start` 不阻塞网络 | 通过 | B1 已闭环；start 不等待 authenticated/connected。 |
| `start` 返回状态 | 通过 | 只保证 started；ready 事件驱动；未 ready send false。 |
| `stop` 幂等 | 通过 | index closed + slot stop；runtime stop 幂等。 |
| stop 后不再 core | 通过 | stopped guard + 监听移除；slot pending stop 覆盖启动中。 |
| stop 未完成 send false | 通过 | 当前/队列 item settle false，清 timer；disconnect 使 pending ack reject。 |
| send 返回 boolean、不抛 | 通过 | 前置 false；pump 捕获；slot 转发；无 throw 路径。 |
| send 并发/顺序 | 通过 | B2 已闭环；pumping + finally + settled。 |
| send 有限时间 | 通过 | deadline timer + per-chunk deadline 检查。 |
| 不重入 core | 通过 | 入站走 SDK 事件；send 不调 `imi_core_input`。 |
| 只文本过界 | 通过 | 无媒体/卡片/流式/线程；text/mixed 文字；图片/文件/语音省略。 |
| 单进程单 bot | 通过 | 设计明确；README 要写“一个 bot 一个进程”。 |

### 5.2 SDK 懒加载、ready、start

| 检查项 | 结论 | 说明 |
|---|---|---|
| 顶层不 import SDK | 通过 | client.mjs 只在函数内 `await import`；runtime 只 import 纯函数。 |
| `loadSdk`/`createClient` 注入 | 通过 | client/runtime/slot 三个 seam；测试不装 SDK。 |
| client options | 通过 | botId/secret/maxReconnectAttempts/wsUrl；SDK logger silent。 |
| client 方法校验 | 通过 | on/connect/disconnect/sendMessage；removeAllListeners 可选。 |
| ready 事件 | 通过 | authenticated true；disconnected/reconnecting/终态/被踢 false。 |
| 终态识别 | 通过 | code/name 双查；1.0.7 两错误都有 code/name。 |
| 认证诊断 | 通过 | 普通认证失败记固定 `auth-failed`，不打印 message/frame。 |
| 被踢 | 通过 | `event.disconnected_event` + disconnected；ready false；不自愈。 |
| 启动失败清理 | 通过 | §5.5；slot catch stop next；测试 stop 正在 createClient。 |
| 旧 client 迟到事件 | 通过 | stopped/当前 client 检查；测试 11。 |

### 5.3 入站

| 检查项 | 结论 | 说明 |
|---|---|---|
| 只处理 msg callback | 通过 | 只监听 `message`；事件帧单独。 |
| chattype/from/msgid 校验 | 通过 | 缺失/非法忽略；msgid 字符串。 |
| text 提取 | 通过 | text.content 字符串；trim；空忽略。 |
| mixed 提取 | 通过 | text item 按序 `\n` join；图片丢弃；无 text → null。 |
| 纯附件/空正文 | 通过 | image/file/video/voice 忽略；mixed 只有图片忽略。 |
| 一条气泡一次 core | 通过 | 合成一个字符串；只调一次 sendInput。 |
| 群 @ 判定 | 通过（平台假设） | 信任平台只投递 @；无正文匹配；README 写平台假设。 |
| 前导 @ 剥离 | 通过（启发式限制） | 只剔开头一个 `@\S+`；已知名字空格/无空白/首个 @ 是别人；只剔一个。 |
| 引用拼装 | 通过 | text/mixed text → 每行 `> `；CRLF 归一；空行 `> `；图片/文件/语音省略。 |
| 引用顺序 | 通过 | 先剔正文 @，再拼引用；引用里的 @ 不剔。 |
| 白名单 | 通过 | from.userid 精确；空不限制；过滤在输出点/core 前。 |
| 去重 | 通过 | msgid LRU 1000；重复忽略；不落盘；边界文档化。 |
| 输出点先更新 | 通过 | output 在 callCore 之前；send 入队快照。 |
| 输出点目标 | 通过 | 私聊 from.userid；群聊 chatid；不持久化。 |
| core 调用异常 | 通过 | try/catch + thenable catch；只记 code。 |
| 自己/系统事件 | 通过（平台假设） | 只监听 message；无 bot 标志；自消息假设文档化。 |
| 忽略清单 | 通过 | cmd/chattype/缺字段/媒体/空正文/群 @ 后空/白名单/重复/未 ready/stop。 |

**群聊 @ / 前导 @ 复核**：design §6.4（`:525-547`）和 §13.1 #3/#4（`:1183-1188`）
已明确“平台只投递 @ 是平台假设，不是 SDK/协议保证”“只剔前导一个，不是所有出现”
“首个 @ 是别人时可能误删并保留机器人 mention”；inbound 测试第 7 条还专门把
`@alice @bot 文本` 的误删行为记录为已知限制。文档已到位；剩余风险是平台能力/
真机格式，不是方案缺陷。README/protocol 必须按 §11.1 写清；若真机与假设不符，
再决定 `botName` 精确剔除或 require-prefix 模式，首版不阻断。

### 5.4 出站

| 检查项 | 结论 | 说明 |
|---|---|---|
| markdown payload | 通过 | 1.0.7 SendMsgBody 无 text；参考实现 markdown。 |
| 目标 | 通过 | 私聊 from.userid；群聊 chatid；不使用 reply/replyStream。 |
| 18000 bytes 分段 | 通过 | 无损、非空、代理对/CRLF/尾行；B3 已闭环。 |
| 分段伪代码 | 通过 | 最后一段 conditional；测试短文本/边界。 |
| FIFO 单消费者 | 通过 | B2 已闭环。 |
| 并发顺序/分片连续 | 通过 | pumping/finally/deliver 连续 await。 |
| ack | 通过 | errcode 0 true；非 0/超时/断线 false；resolved 非 0 防御。 |
| deadline | 通过 | 入队 deadline；timer false；pump 检查；部分送达可能。 |
| 失败策略 | 通过 | 不重试/不限流/不补发；false；日志只 code/errcode。 |
| 未 ready | 通过 | 直接 false，不排队；N2 文档口径。 |
| 输出点快照 | 通过 | 入队 snapshot；发送不改变输出点。 |
| outboundQuote | 通过 | 不提供；README 写明。 |
| 群聊主动发送时效 | 通过（真机） | 已列为风险；失败 false。 |

### 5.5 错误与安全

| 检查项 | 结论 | 说明 |
|---|---|---|
| 凭据来源 | 通过 | 只从 env；不写 YAML/state/磁盘；不提供直写键。 |
| 凭据不泄露 | 通过 | 错误只含变量名；client 构造 sanitize；日志禁止 secret/正文/chatId/msgid/from/ack frame。 |
| wsUrl 信任 | 通过 | 明确 SDK 会把 secret 发往该地址；README 提醒不可信网关。 |
| 日志方式 | 通过 | context.logger；前缀；try/catch；SDK logger silent。 |
| 错误归类 | 通过 | 缺 logger/配置/SDK 缺失/构造/网络/终态/被踢/发送失败/未 ready/core 异常都有行为。 |
| 自愈边界 | 通过 | SDK 网络重连；终态/被踢不自愈；不重启 client。 |
| 认证诊断 | 通过 | 固定 auth-failed 摘要，不打印原始 message。 |
| 超时上限 | 通过 | sendTimeoutMs <= 600000；connectTimeoutMs 删除。 |
| 重连/认证重试 | 通过 | SDK 负责；启动不等待，日志/ready。 |
| 平台风险文档 | 通过 | 群 @、前导 @、自消息、重复 msgid 都写入 README/protocol 要求。 |

### 5.6 测试

| 检查项 | 结论 | 说明 |
|---|---|---|
| 不联网 | 通过 | fake sendInput/createClient/loadSdk/slot；index 成功路径不启动 SDK/网络。 |
| 不装/不 import SDK | 通过 | 顶层不 import；client 测试注入 fake；测试可直接运行。 |
| 不绑全局 core port | 通过 | runtime 注入 sendInput。 |
| 最低覆盖 | 通过 | config/inbound/segment/client/lifecycle/inbound/send/index 均覆盖；B1/B2/B3 加用例。 |
| slot 测试 | 通过 | start pending send false、stop 打断、start 失败重试、stop 后 send false、幂等。 |
| 并发/丢唤醒 | 通过 | runtime-send 4/5/6 覆盖；测试设计合理。 |
| 分段 | 通过 | 短文本单 chunk、无空 chunk、边界、末尾换行、长文本。 |
| 日志脱敏 | 通过 | lifecycle 10、send 12 等断言 entries。 |
| 定时器确定性 | 部分（N6） | deadline 用 20–50ms 真实 timer + waitFor；可接受，必要时注入 timer。 |
| index 成功路径 | 部分（N3） | 无 SDK seam；slot 测试 + code review；设计明确说明。 |
| 入口 | 通过 | `node --test backends/wecom/tests/*.test.mjs`；根 npm test 通配覆盖。 |

### 5.7 集成

| 检查项 | 结论 | 说明 |
|---|---|---|
| 注册 backend | 通过 | `src/backends.mjs` 在 feishu 后加 wecom；known 顺序明确。 |
| foundation 测试 | 通过 | 第 13 行数组、第 38 行 known 正则、telegram/feishu SDK-less 循环加 wecom。 |
| 依赖 | 通过 | `@wecom/aibot-node-sdk: 1.0.7` 精确版本；npm registry 存在。 |
| files/scripts | 通过 | `backends/*/src`、`backends/*/tests/*.test.mjs` 已覆盖；docs 不在 npm files 与现有 backend 一致。 |
| 根 README/docs | 通过 | §11 列出多处具体行和 docs/README 链接；README 必写平台假设/限制/测试命令。 |
| 不修改根文件 | 通过 | 实现子 agent 只写 backends/wecom/**；lead 改根文件。 |
| 真机联调 | 通过 | §13.2 包含启动断网/错误凭据、群 @/非 @/@all、前导 @、长文本、并发、断线、被踢、错误、停止、凭据。 |

### 5.8 是否过度设计

**结论：没有明显过度设计。**

- 6 个源模块与 Telegram 分层一致；slot 是唯一新增抽象，约 40 行、无新文件、
  无外部依赖，解决真实竞态并提供测试 seam（见第 3 节）。
- 不做状态持久化、cursor、media 缓存、多 bot、二维码、流式/卡片、客户端限流/重试、
  backend 重连 supervisor；符合共同说明与 AGENTS “异常从简”。
- `sendTimeoutMs` 上限、auth-failed 摘要、日志脱敏、slot 测试都是对第 1 轮
  N3/N4/N6/N2 的直接响应，不是为了扩展能力。
- 唯一建议：保持 slot 内部、最小；不要继续增加模式，否则会从“解决竞态”滑向
  “通用生命周期框架”。

---

## 6. 剩余 non-blocking（建议修改，不阻断）

### N1. `pumpLoop` 末尾 `&& ready` 可能把已送达消息标成 false

**位置**：`design.md:746`；`design.md:760-766`；`design.md:1037-1059`。

**问题**：`deliver` 已在每个 chunk 前检查 `ready`；所有 chunk 成功后，末尾
`ok = !stopped && !item.settled && ready` 若刚好遇到 disconnected/terminal/被踢，
会把成功消息 settle 成 false，core 随后发失败气泡，用户看到“消息 + 失败提示”。

**建议**：改为 `ok = !stopped && !item.settled`；补测试：最后一个 ack resolve 后
立刻 emit `disconnected`，断言 send true（或明确接受 false 并写文档）。首版建议 true。

### N2. 未 ready 的 send false 与 core 失败气泡的文档口径

**位置**：`design.md:300-301`、`:716-718`、`:851-857`、`:1134-1135`。

**问题**：设计说“失败由 core 显示失败气泡”，但未 ready 时 core 的失败气泡本身
也可能 false；用户可能既没有原回复，也没有失败提示。这不是违反合同，但 README
应明确：“断线/重连期间 send 直接 false；失败气泡也可能发不出去；恢复后不补发。”

**建议**：在 README/protocol 的“未 ready 的 send”条目补一句；
必要时在 core 侧文档说明这种 UB 的表现，而不是承诺一定看到失败提示。

### N3. `createRuntimeSlot` 保持内部，index 成功路径缺直接测试

**位置**：`design.md:225-229`、`:241-246`、`:371-429`、`:1069-1078`。

**问题**：slot 本身不是过度设计，但它是本轮新增的间接层；`index.mjs` 的成功连接
路径没有 SDK 注入 seam，现有 index 测试主要覆盖配置失败/closed 守卫。slot 测试
证明状态机正确，但“index 确实使用这个 slot、closed/stop/send 接线正确”只能靠
代码评审。

**建议**：把 slot 视为内部实现，不扩展；实现后在 code review 中逐行核对 index
的 start/stop/send 接线；如成本低，可给 index 增加一个仅供测试的 `createSlot`
注入，或至少测试“正常 start 后 stop，再 start 被 closed 拒绝”。不阻断。

### N4. start 期间 stop 且 createClient 永不 settle，start Promise 会悬挂

**位置**：`design.md:386-417`（slot）、`:440-444`（runtime start/stop）、
`:1007-1009`（测试 5）。

**问题**：stop 会清 pending 并等待 runtime.stop 返回；如果 `createClient` 永不
settle，slot.stop 能返回，但 slot.start 的 `await next.start()` 永远 pending，
`starting` 保持 true。index 已 closed，send false，不会调用 core；正常 SDK
import/构造不会这样，测试用 deferred 也覆盖了 resolve 后 STOPPED 的路径。

**建议**：实现时确保 stop 后不再等待无意义 createClient（例如 runtime.start 在
createClient 返回后检查 stopped 并立即清理）；或在测试/文档中明确接受该边缘。
不阻断。

### N5. `connect()` 同步抛错的启动清理缺少显式用例

**位置**：`design.md:447-459`（启动失败清理）、`:997-1021`。

**问题**：设计把 `connect()` 同步抛错误列为 start 失败路径，但测试计划 5 用的是
createClient deferred，没有“client.connect() 抛错 → start reject、disconnect/
removeAllListeners、无残留”的显式用例。

**建议**：lifecycle 测试补一条 fake `connect()` throw，断言 start reject、
client.disconnect/removeAllListeners 被调用、后续 send false、stop 安全。不阻断。

### N6. 测试定时器仍是真实 20–50ms

**位置**：`design.md:913-914`。

**问题**：deadline/短超时依赖真实 timer + `waitFor`，CI 高负载下可能 flaky；
设计已用 `now` 注入检查 deadline，但 deadline timer 本身仍是 setTimeout。

**建议**：如果实测不稳，给 runtime 注入 `setTimeout/clearTimeout` 或 fake clock；
当前 20–50ms + waitFor 可接受，不阻断。

### N7. 群聊平台假设/前导 @ 误删仍是发布前真机门禁

**位置**：`design.md:537-547`、`:1183-1188`、`:1211-1213`。

**问题**：文档已经写清“平台只投递 @ 是假设，不是协议保证”“只剔前导一个”
“首个 @ 是别人时可能误删”，并且测试第 7 条明确记录了 `@alice @bot` 的误删行为。
这已经不是文档缺失，而是**平台能力风险**：若真机发现平台会投递非 @ 群消息，
或 mention 格式不是前置 `@机器人 `，首版会把错误内容送入 core 或漏掉正确 mention。

**建议**：把真机清单作为发布门禁；若真机行为与假设不符，先更新 README/protocol
的限制，再决定是否加 `botName` 精确剔除或 require-prefix 模式。首版不阻断。

### N8. 自消息/重复 msgid 仍是平台假设，需在 README 保持显式

**位置**：`design.md:617-619`、`:1140-1145`。

**问题**：自消息不做代码过滤、不同 `msgid` 重推无法去重，都依赖平台行为；
README 已要求写清，但这是上线后最容易产生“重复回答/自问自答”的边界。

**建议**：真机确认 `from.userid` 与 `body.aibotid`/config botId 的关系；若可稳定
识别自消息，加廉价防御并测试。首版不阻断。

---

## 7. 代码评审重点（实现后）

1. `index.mjs`：三导出、logger 首检、closed 守卫、slot 创建/转发、stop 幂等；
2. `runtime.mjs`：B1 的 start 立即返回、B2 的 pump 结构、stop 顺序、事件 identity guard；
3. `createRuntimeSlot`：pending/started/stop 竞态、无残留、失败后 retry 语义；
4. `segment.mjs`：无空 chunk、短文本单 chunk、join 无损、代理对/CRLF/尾行；
5. `inbound.mjs`：text/mixed、群 @、quote、allowedUsers、LRU；
6. `client.mjs`：懒加载、构造 sanitize、终止错误、无 secret 泄漏；
7. 测试：离线、无 SDK、无全局 port；B1/B2/B3、slot、日志脱敏、短文本/边界；
8. 集成：`src/backends.mjs`、`tests/foundation-backends.test.mjs`、`package.json`、
   根 README（多处列表）、`docs/README.md`、README/protocol。

## 8. 结论摘要

- **verdict**：`APPROVED`
- **approved**：`true`
- **blocking**：无
- **non-blocking**：
  - N1：`pumpLoop` 末尾 `&& ready` 可能把已送达消息标成 false；建议去掉。
  - N2：未 ready 的 send false 与 core 失败气泡的文档口径需补。
  - N3：`createRuntimeSlot` 保留但保持内部；index 成功接线靠 code review。
  - N4：start 期间 stop 且 createClient 永不 settle 时 start Promise 悬挂；实现/测试注意。
  - N5：补 `connect()` 同步抛错的启动清理用例。
  - N6：真实 20–50ms timer 可能 flaky；必要时注入 timer。
  - N7：群聊 @ 平台假设/前导 @ 误删仍是真机发布门禁。
  - N8：自消息/不同 msgid 重推的边界保持 README 显式。
- **总体**：B1/B2/B3 已闭环；新增 slot 可接受、未过度设计、与 index/stop 语义不冲突；
  未 ready send false 是合同允许的取舍。方案可以进入代码实现。
