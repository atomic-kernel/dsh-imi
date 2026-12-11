# 钉钉（DingTalk）backend 设计评审（第2轮复审）

> 评审对象：[design.md](design.md)（已按第1轮 [design-review.md](design-review.md) 的 B1–B3 修订）
>
> 评审依据：[backend 合同](../../../docs/design/backend-contract.md)、[analysis.md](analysis.md)、
> `backends/telegram` 模板、`backends/feishu` 的 SDK 懒加载模板、
> `xmanrui/dsh-im` 参考实现（公开仓库，只读）、`dingtalk-stream@2.1.4` 实际源码
> （[client.mjs](https://unpkg.com/dingtalk-stream@2.1.4/dist/client.mjs)、
> [constants.mjs](https://unpkg.com/dingtalk-stream@2.1.4/dist/constants.mjs)、
> [package.json](https://unpkg.com/dingtalk-stream@2.1.4/package.json)）。
>
> 结论：**APPROVED**
>
> blocking：**0**；non-blocking：**10**（N1–N10）。
>
> 本轮只更新评审文档，未修改 `design.md`、代码或任何根文件。

## 0. 第2轮结论

第1轮的 3 个 blocking 已闭环：

- **B1 断线重连**：已改为 `autoReconnect:false` + backend 单层连接循环（初始连接与运行期
  恢复共用），含 `streamIsOpen` 对 `SYSTEM disconnect` 的识别、在途 `connect()` 防并发、
  超时/stop 后迟到 settle 的 best-effort 清理、stop 取消循环与 2s 等待。正常 close、
  `SYSTEM disconnect`、keepAlive `terminate()`、stop 路径都有明确处理。
- **B2 `start` 立即返回**：`runtime.start()` 只做校验/注册/启动后台循环，不等待网络；
  网络/连接/ready 失败由循环重试，不再让插件加载失败。fail-fast 收窄为 logger/配置/
  依赖/client 形状/listener 注册错误。
- **B3 引用 JSON 归一化**：`normalizeRepliedContent` 先处理对象/JSON 字符串/普通字符串，
  再按 `text` → `richText` → `summary/title` 提取；5.4 给出 8 组 fixture，覆盖 JSON
  字符串、对象、坏 JSON、richText、纯附件和 `isReplyMsg` 缺失。

同时确认：

- **ACK 顺序**：`started/stopped` 检查后立即 ACK，然后才 JSON parse/过滤/core；坏 JSON
  也 ACK。与 SDK 2.1.4 的 `onCallback` 只 `emit`、不自动 ACK 的事实一致。
- **4000 分段**：仍采用 Telegram 式无损算法，`join('') === input`、不拆代理对/CRLF、
  保 footer 尾行，测试计划覆盖边界。

连接循环整体只有一层 `while + 退避`，没有 supervisor/状态机分层；正常断线、超时、stop
的竞态有对应设计，**未发现需要阻塞实现的新竞态**。剩余问题为 N1–N10，主要是 SDK 悬挂
连接、认证失败策略、`trackConnect` 实现约定和测试补强，均不阻塞设计定稿。

## 1. 关键事实核对

| # | 事实 | 证据 | 本轮设计 |
|---|---|---|---|
| F1 | SDK 2.1.4 默认 `autoReconnect:true`；socket `close` 只在 `autoReconnect && !userDisconnect` 时 `setTimeout(connect, 1000)`；`disconnect()` 先置 `userDisconnect=true` 再 `close` | [client.mjs](https://unpkg.com/dingtalk-stream@2.1.4/dist/client.mjs) | 设计保持 `autoReconnect:false`，重连由 backend 循环负责；正常 stop 不触发 SDK 重连 |
| F2 | SDK 的定时重连对 `connect()` rejection 没有 catch；`getEndpoint()` 失败会 reject；Node 22 默认 unhandled rejection 为 throw | client.mjs | 设计不启用 SDK autoReconnect，避免该路径；backend 内所有 connect 都有 catch |
| F3 | `connect()` 在 `_connect()` 末尾立即 resolve，早于 WebSocket `open` | client.mjs `_connect()` | 设计 `connect()` 后再 `waitForStreamOpen`，正确 |
| F4 | `registerCallbackListener` 把 topic 加入 `config.subscriptions`，订阅在 `getEndpoint()` 时一次性上报 | client.mjs | 设计在 `connect()` 前注册；重连复用同一 client/listener |
| F5 | `onCallback()` 只是 `emit`，SDK 不自动 ACK；`socketCallBackResponse` 才发送 ACK | client.mjs | 设计先 ACK 再 parse/过滤/core |
| F6 | `TOPIC_ROBOT='/v1.0/im/bot/messages/get'`；主入口重新导出 `DWClient`/`TOPIC_ROBOT` | [constants.mjs](https://unpkg.com/dingtalk-stream@2.1.4/dist/constants.mjs)、[index.mjs](https://unpkg.com/dingtalk-stream@2.1.4/dist/index.mjs) | 集成项 `import('dingtalk-stream')` 可拿到二者；`debug:false` 显式传入 |
| F7 | `repliedMsg.content` 存在 JSON 字符串形态 | 参考 `dingtalk-bridge.mjs:187-207`、`:234-316`；参考测试 `context-enhancement-bridges.test.mjs:265` | 设计 5.4 已归一化 JSON 字符串；fixture 覆盖 |
| F8 | `sessionWebhook` 也需 access token；URL 为 HTTPS/`dingtalk.com` 域/443/无凭据；参考分段 4000 | `dingtalk-api.mjs:120-146`、`:441-469`、`:1057-1078`、`:148-164` | 设计 6.2/6.3/6.4 一致；`apiBaseUrl` 增加钉钉域限制 |
| F9 | 参考实现 `autoReconnect:false`，但有连接状态和 `reconnectBot()` 手动重连 | `dingtalk-runtime.mjs:97-110`、`dingtalk-controller.mjs:392-410` | dsh-imi 没有手动入口，设计用后台循环补齐，合理 |

## 2. B1–B3 闭环核对

### B1. 断线重连：已闭环（正常断线场景）

**设计位置**：design.md:23-24、`:247-252`、`:313-441`、`:426-441`。

已具备：

1. `autoReconnect:false`，SDK 的 close handler 不再自行 `setTimeout(connect)`；
   初始连接与运行期断线都由 `connectionLoop` 负责。
2. `streamIsOpen` 改为优先看 `client.connected`：`connected===false` 直接 false，
   这样 `SYSTEM disconnect`（socket 仍 OPEN）也能被发现；只有 `connected` 未知时才回退
   `socket.readyState===1`。
3. close / `SYSTEM disconnect` / keepAlive `terminate()` / 服务端重启统一表现为
   `streamIsOpen(client)===false`；循环每 `recoveryPollMs`（5s）发现，先 best-effort
   `disconnect()` 清理陈旧 socket，再重连。
4. 同一 client 上通过 `connectPending` 保证最多一个在途 `connect()`；超时/abort 后
   `attemptAbandoned` 标记该次尝试，迟到 settle 只做一次 `disconnect()` 清理，不进入业务、
   不重新进入循环；清理完成后才清空 `connectPending`，避免旧 attempt 关闭新 socket。
5. `stop` 同步置 `stopped`、abort 循环、settle 队列、清输出点、`disconnect()`，并最多
   等待 loop 退出 `stopWaitMs`；stop 后回调入口直接返回，不 ACK/不调 core。
6. 初始连接失败按 1/3/5/10/30s 退避，成功后重置；认证 401/403 记 error 后停止重试。
7. 测试计划覆盖：start 不等网络、connect 首次失败后成功、stop 取消退避、运行期
   `connected=false` 后恢复、connect 超时+迟到 resolve、无 unhandled rejection。

**残余**：N1（SDK 悬挂 connect 会暂停重试）、N2（认证失败停止重试与合同 §2 的张力）、
N3（`trackConnect`/`attemptAbandoned` 的实现约定需写细）。这些不改变“正常断线可恢复”
的闭环结论。

### B2. `start` 立即返回：已闭环

**设计位置**：design.md:25-26、`:266-311`、`:899-900`（R11）。

`runtime.start()` 只做：

- factory 调用/动态 import（无网络 I/O）；
- client 形状校验与 `registerCallbackListener`；
- `started=true`、`ready=false`、启动后台 `connectionLoop`，不 await。

连接/网络/ready 超时一律后台重试，不抛给 `index`；`index.start` 的 `await next.start()`
只用于捕获配置/依赖/listener 注册错误。`start` 不再同步等 15s，也不会因启动时网络不可用
导致插件加载失败。测试计划明确覆盖“fake `connect()` 挂起时 `start` 仍立即 resolve”。

### B3. `repliedMsg.content` JSON 归一化：已闭环

**设计位置**：design.md:528-584。

`normalizeRepliedContent`：

- 对象直接使用；
- 字符串 trim 后若以 `{`/`[` 开头，尝试 `JSON.parse`；解析为普通对象则使用；
- 否则按普通字符串处理（包成 `{text: value}`）。

取文本顺序为 `content.text` → `content.richText` 文本条目 → `content.summary/title`；
`msgType/msgtype` 不再作为硬门禁。fixture 覆盖对象、JSON 字符串、JSON richText、普通
字符串、坏 JSON、summary、纯附件、`isReplyMsg` 缺失/false；其中 JSON 字符串 fixture 明确
断言不出现 JSON 语法。第1轮 B3 已闭环。

### ACK 顺序与 4000 分段：已确认

- **ACK**：design 5.1/5.7（`:445-468`、`:614-631`）仍是 `started/stopped` 检查后立即
  `socketCallBackResponse(headers.messageId, {success:true})`，然后 parse/过滤/core；
  ACK 失败只 warn，坏 JSON 也先 ACK。测试计划 `runtime-inbound.test.mjs` 明确记录
  `ack → parse/core` 顺序（`:801`）。
- **4000**：design 6.4（`:704-714`）仍是硬编码 4000 UTF-16、无损、不拆代理对/CRLF、
  保 footer 尾行；`segment.test.mjs` 覆盖边界（`:797`）。

## 3. 逐项检查（第2轮）

| # | 检查项 | 结论 | 说明 |
|---|---|---|---|
| 1 | 合同三导出 / index 只导出三函数 | ✅ | design 3.1/3.2/12；常量在各自模块 |
| 2 | `context?.logger` 先校验、固定文案 | ✅ | 固定错误；log wrapper 已补（N9 第1轮） |
| 3 | 配置/凭据 fail-fast | ✅ | 缺 env、非法 allowedUsers/超时/URL/outboundQuote 直接抛；错误只含变量名 |
| 4 | `start` 不阻塞 apply、网络失败后台重试 | ✅ | B2 闭环；start 无网络 I/O；循环负责连接 |
| 5 | `stop` 幂等、停投递、返回后不 core | ✅ | stopped 同步置位、abort 循环、settle 队列、disconnect、2s 等待 |
| 6 | `send` 并发安全/FIFO/分段连续 | ✅ | 单消费者队列；同一逻辑消息分段连续 |
| 7 | `send` 有限返回/失败 false/不抛 | ✅ | deadline + abort + settle；无自动重试 |
| 8 | 只文本/不越界 | ✅ | 无媒体/卡片/主动 API/DSH 语义；richText 限制见 N7 |
| 9 | SDK 懒加载/可注入 | ✅ | `stream.mjs` 唯一动态 import；无顶层 SDK import |
| 10 | SDK 注册/连接生命周期 | ✅ | register 在 connect 前；listener 跨重连保留；debug:false |
| 11 | ACK 先于处理 | ✅ | design 5.1/5.7；测试记录 `ack → parse/core` |
| 12 | 断线重连 / keepAlive | ✅ | B1 闭环；循环恢复；N1/N2 为残余边界 |
| 13 | 入站私聊/群 `isInAtList` | ✅（真机风险） | 私聊全收；群只认 `=== true`；@all/字段缺失未真机确认 |
| 14 | 剔除 `@bot` | ⚠️ 已知偏差 | 只删开头一个 token；合同 §3“所有出现”偏差，需 README/protocol（N5） |
| 15 | 引用拼装 | ✅ | B3 闭环；`> ` 行、CRLF/截断/代理对；fixture 覆盖 |
| 16 | `allowedUsers`/自己/系统/空/去重 | ✅ | `senderStaffId ?? senderId`；LRU 1000；被拒不动输出点 |
| 17 | 输出点 | ✅ | core 前更新；发送不移动；stop 清空；不持久化 |
| 18 | `sessionWebhook` 校验/发送 | ✅ | HTTPS/钉钉域/443/无凭据/去 hash/redirect error；不打印完整 URL |
| 19 | access token 缓存/401 | ✅ | `expireIn-60`、单槽、401/403 清缓存；无 in-flight 合并 |
| 20 | 4000 无损分段 | ✅ | 与 telegram 算法一致；测试覆盖代理对/CRLF/footer |
| 21 | webhook 过期 | ✅ | 入站/发送前/分段中；数字字符串归一化；不刷新、不主动 API |
| 22 | deadline/超时 | ✅ | 逻辑消息总预算 + 每段剩余 + abort；stop settle false |
| 23 | 错误与安全 | ✅ | 无 secret/token/完整 URL；providerCode 白名单；debug:false；日志包裹 |
| 24 | 测试离线 | ✅ | fake stream/fetch/clock；不 import SDK；不绑 core；补 N4 用例 |
| 25 | lead 集成项 | ✅ | `dingtalk-stream@2.1.4`、`src/backends.mjs`、README/docs；无需 exports/files |
| 26 | 是否过度设计 | ✅ | 7 模块合理；连接循环一层；无 state/supervisor；详见第5节 |
| 27 | 文档产物 | ✅（实现阶段） | design 13.1 已列 README/protocol 清单（N10） |

## 4. 连接循环复杂度与竞态评审

**复杂度结论：可以接受，没有过度设计。** 循环只有一层 `while + 退避表`；没有 supervisor、
状态机、监控面板、持久化。`connectPending` / `attemptAbandoned` / `trackConnect` 是 SDK
`connect()` 不可取消这一事实带来的必要复杂度，不是无意义的抽象。

**正常路径逐项核对**：

| 场景 | 设计处理 | 结论 |
|---|---|---|
| `connect()` 早于 open resolve | `waitForStreamOpen` 轮询 `streamIsOpen` | ✅ |
| socket close / keepAlive terminate | `connected=false`；循环 5s 内发现，清理后重连 | ✅ |
| `SYSTEM disconnect`（socket 仍 OPEN） | `streamIsOpen` 优先 `connected===false`；先 `disconnect()` 再重连 | ✅ |
| 同一 client 并发 connect | `connectPending` 阻止第二个 connect | ✅ |
| connect 超时 / 迟到 resolve | `attemptAbandoned`；迟到 settle 只 `disconnect()`，不进入业务 | ✅ |
| stop 时 connect 在途 | abort 循环；stop `disconnect()`；迟到 settle 只清理 | ✅ |
| stop 与退避 sleep | abortable sleep；循环退出；最多等 2s | ✅ |
| start/stop 竞态 | `stopped` 同步置位；start 启动 loop 前检查 stopped | ✅ |
| 认证 401/403 | 记 error 后停止重试 | ⚠️ N2（与合同 §2 的张力） |
| SDK `connect()` 永久悬挂 | `connectPending` 保持到真正 settle；循环不发起新尝试 | ⚠️ N1（需文档/后续处理） |
| abortable sleep 在 catch 内 reject | `loopPromise.catch` 兜底；stop 等待需 catch | ⚠️ N3（实现约定） |
| `connected=true` 但 `registered=false` | 不门禁；socket open 即视为可用 | ⚠️ N9（SDK 半注册态） |

没有发现“旧 attempt 关闭新 socket”的正常路径竞态：设计明确规定清理完成后才清空
`connectPending`，且同一 client 最多一个在途 connect。实现时必须严格按此顺序，否则会
引入真正的竞态（N3）。

## 5. Non-blocking issues

### N1. SDK `connect()` 悬挂时，循环会暂停重试

design 4.3 约定 3/4（`:356-364`）明确：超时不算 settle，`connectPending` 保持到 SDK 调用
真正 resolve/reject；这段时间循环只做周期检查。这避免了并发 socket，但带来一个边界：

- `connectTimeoutMs` 只约束循环的等待，不取消 SDK 内部 `getEndpoint()` 的 axios 请求；
- 如果网络黑洞/对端不响应导致 `getEndpoint()` 长时间不 settle，循环不会发起新尝试，
  bot 在 OS/TCP 超时前一直离线；stop 仍能返回（abort + 迟到清理）。
- 这不是正常路径竞态，也不阻塞实现；但 README/R6 应写明“单次尝试超时后仍需等待 SDK
  调用 settle 才能重试”。如果 lead 要求“超时即恢复”，需要在超时后丢弃旧 client 并重建
  （重新注册 listener），属于后续增强。

### N2. 认证 401/403 停止重试，与合同 §2 的字面要求有张力

design 4.3 #9（`:376-378`）与 R12（`:900`）选择：认证错误记 error 后 break，不再重试。
合同 §2 写“认证失败重试”。设计的理由（凭据错误非瞬态、无限重试刷日志、用户改 env 后
重启）成立，但 401/403 也可能来自网关/代理/权限临时变化。建议二选一：

- 有限次重试（例如 3 次、30s 间隔）后再停止；或
- 保持当前策略，但 README/protocol 明确“认证错误需修复后重启进程”，并在 review 记录
  这是对合同 §2 的有意偏差，请 lead 确认。

### N3. `trackConnect` / `attemptAbandoned` / abortable sleep 的实现约定要写细

这是连接循环最容易被实现错的部分，建议在 design 4.3 补一段精确约定：

1. `trackConnect(task)` 只挂一次 settle 处理；`attemptAbandoned` 在该次尝试被判定
   超时/abort 时置位；settle 时若 abandoned，执行一次 best-effort `disconnect()`；
2. 清理完成后才清空 `connectPending`，且只能清空“当前 attempt”的 pending；
3. `loopPromise.catch` 兜底所有 rejection；`stop` 等待 loop 时也必须 catch，不能让
   loop 的 rejection 冒泡到 core；
4. catch 块里的 `await sleep(delay, signal)` 在 stop 时可能 reject；确保它不会变成
   未处理 rejection（可让 sleep 在 abort 时 resolve，或把该 await 再包一层 catch）；
5. `withDeadline` 的 timer/signal listener 在 settle 后移除，timer `unref`。

### N4. 连接循环测试补强

design 8.2 已覆盖大部分；建议再明确：

- `connect()` 永久悬挂（fake 返回 never-settle promise）+ `stop`：循环退出、stop 不抛、
  不产生未处理 rejection；
- `connect()` 超时后迟到 resolve：只 `disconnect()` 一次，不进入业务，不覆盖新 socket；
- `SYSTEM disconnect`（`connected=false` + `readyState=1`）触发重连；
- 401/403 停止重试且 `start` 已经 resolve；
- 退避 sleep 被 stop 中断；
- `streamIsOpen` 的 `connected=true` / `connected=false`+`readyState=1` / `connected` 缺失
  三种情况；
- `connected=true, registered=false` 的行为按“不作为门禁”断言；
- `process.on('unhandledRejection')` 守卫测试结束要移除监听，避免污染其他测试。

### N5. 群聊 `@bot` 只删开头一个 token，与合同“所有出现”有偏差

design 5.3/R2 已记录理由（无稳定机器人显示名）。要求 README/protocol 写清“只处理开头
一个 mention token；正文后置的 `@bot` 可能保留”；真机采样后如需增强，再考虑 `botName`
或 `atUsers`，不要现在做全局 `replace`。

### N6. `isReplyMsg` 严格 `=== true`

design 5.4 保留严格门禁（`:570-571`）。如果真机只给 `repliedMsg` 但缺 `isReplyMsg`，
引用会丢；参考实现也严格，所以首版可保留。README/真机采样时确认，测试补一条“缺失按
无引用处理”。

### N7. `richText` 入站文本被整体丢弃

design 1.2/5.2 只接受 `msgtype === 'text'`，`richText` 即使含文本也忽略。这符合任务书
“首版不做富文本”的范围，但与合同 §3“文字 + 附件只送文字”存在解释空间。建议 README
明示限制；如果真机常见“文字+图片”，后续可只提取 richText 文本条目、不下载媒体。

### N8. B3 的“合法 JSON 对象但无可用文本”会丢引用

`normalizeRepliedContent` 把 `JSON.parse` 成功的对象直接使用；如果对象里没有
`text`/`richText`/`summary`/`title`（例如被引用的正文本身就是字面量 `{"foo":"bar"}`），
引用会被省略。极端情况，可作为后续增强：解析成功但没有已知字段时回退到原始字符串。
不影响 B3 闭环。

### N9. `connected=true, registered=false` 不门禁

design 5.2/4.3 只以 `streamIsOpen` 判定可用；SDK 的 `registered` 不在门禁内。若服务端
未发 REGISTERED，socket 可能 open 但收不到回调，循环也不会重连。参考实现同样不作为
门禁；建议 README/真机验证记录该半注册态，必要时在日志中提示 `registered=false`。
非阻塞。

### N10. README/protocol 与真机风险

design 13.1（`:938-949`）已列清单，实现阶段需落实：webhook TTL/无主动 API、
allowedUsers 字段、@all/`isInAtList` 缺失、`@bot` 启发式偏差、4000 字节上限未确认、
richText/媒体限制、连接/重连行为（start 立即返回、1/3/5/10/30s 退避、认证错误停止）、
单进程单 bot、内存去重、无出站引用，以及 `node --test ...`。真机矩阵至少覆盖：
私聊/群 @、引用（含 JSON 字符串）、超长分段、断网恢复、401/403、stop。

## 6. 第1轮 non-blocking 的处置

| 第1轮 | 状态 | 本轮设计位置 |
|---|---|---|
| N4 `apiBaseUrl` 信任面 | ✅ 已收紧 | design 75、115-118、645-646：只允许钉钉域 HTTPS |
| N5 `outboundQuote:last-input` | ✅ 已拒绝 | design 79-80、119-121 |
| N6 `sessionWebhookExpiredTime` 类型 | ✅ 已处理 | design 484、508-510：number/数字字符串/null |
| N7 timer/unref/abort | ✅ 已写 | design 350-369、407 |
| N8 测试补充 | ✅ 大部分 | design 794-803；残余见本轮 N4 |
| N9 logger 包裹 | ✅ 已写 | design 755-758 |
| N10 `debug:false` | ✅ 已写 | design 289-290 |
| N11 providerCode/错误净化 | ✅ 已写 | design 764-767 |
| N12 config 返回形状 | ✅ 已写 | design 123-130 |
| N13 README/protocol | ✅ 已列 | design 938-949；实现阶段落实 |
| N1 `isReplyMsg` 严格 | ⚠️ 保留 | 见本轮 N6 |
| N2 `@bot` 启发式 | ⚠️ 保留 | 见本轮 N5 |
| N3 richText 入站 | ⚠️ 保留 | 见本轮 N7 |

## 7. 是否过度设计与集成核对

**不过度设计**：

- 7 个模块职责清晰；没有 state/login/quote/card 额外分层；`segment.mjs` 独立是为了无损
  分段可纯函数单测，不是抽象层。
- 没有持久化、没有发送重试、没有主动 API、没有多 bot、没有状态面板；连接恢复只有一层
  循环，退避表是硬编码常量，不是可配置框架。
- `connectPending`/`attemptAbandoned` 是 SDK `connect()` 不可取消带来的必要状态；建议
  按 N3 写细，但不需要再引入 supervisor/状态机。

**集成项**（design 9）：

1. `package.json` 增加 `"dingtalk-stream": "2.1.4"`；SDK 自带 axios/ws/debug 传递依赖。
2. `src/backends.mjs` 增加 `dingtalk: new URL('../backends/dingtalk/src/index.mjs', import.meta.url)`。
3. `files` 的 `backends/*/src` 通配、`npm test` 的 `backends/*/tests/*.test.mjs` 通配均
   已覆盖，无需改 exports/files。
4. 根 README/docs README 的 backend 列表、凭据和文档链接按 design 9 更新。
5. 不需要改 `cordis.patch.yml`；profile 由用户添加 `backend: dingtalk`。

## 8. 最终结论

**APPROVED**。第1轮 B1/B2/B3 已闭环；ACK 先于处理、4000 无损分段也确认无回归。连接
循环是一层 `while + 退避`，复杂度可接受，正常 close/`SYSTEM disconnect`/keepAlive/
stop/迟到 settle 路径没有需要阻塞实现的竞态。

剩余 N1–N10 均为 non-blocking：

- 实现前建议先按 N3/N4 把 `trackConnect`/`attemptAbandoned`/abortable sleep 的约定和
  测试写细，这是最容易被实现错的点；
- N1（悬挂 connect）与 N2（认证失败停止重试）建议 lead 明确取舍并写入 README/R6；
- N5/N6/N7/N8/N9/N10 主要是文档、真机验证和后续增强。

可以进入编码阶段；编码完成后按 `docs/code-review.md` 再核对实现与本文的一致性。
