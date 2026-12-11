# Slack backend 方案评审（design-review，v2）

> 评审对象：`backends/slack/docs/design.md`（1360 行，B1/B2/N1/N2/N5/N6/N7/N9 修订后）
> 上一轮：[design-review.md](design-review.md) v1（CHANGES_REQUIRED，2 blocking）
> 输入：`analysis.md`、[backend-contract.md](../../../docs/design/backend-contract.md)、
> `backends/telegram/src/*`、`xmanrui/dsh-im` 的 `src/channels/slack/*`（只读核对）、
> Slack 官方文档（Socket Mode / Events API / `chat.postMessage` / `auth.test` / `message.im` / `app_mention`）。
> 范围：复审修订后的设计；只更新本文档，不改 `design.md`、不改代码。
> 结论：**APPROVED**（0 blocking；4 non-blocking；B1/B2 均已闭环）。

## 0. 结论速览

- **verdict：APPROVED。**
- **B1 已闭环**：`start` 只做 logger/配置/凭据形状校验并启动后台连接循环后立即返回；
  网络/超时/5xx/429 后台按 `1/3/5/10/30s` 重试；`invalid_auth`/`token_revoked`/缺 scope/
  Socket Mode 未开启等鉴权失败记录 error 后停止重试、不抛 `start`；`ready=false`、
  `send` 无输出点 false、`stop` 取消连接循环均有明确设计与测试。
- **B2 已闭环**：DM 只 HTML 解码 + trim，保留 `<@BOTID>` / `<@BOTID|name>`；
  只有群聊 `app_mention` 才剔除 bot mention；DM 只发 `<@BOTID>` 仍进 core。
- **blocking（0）**：无。
- **non-blocking（4，复审时状态）**：scope 预检未做（N3）、永久性错误仍按临时错误重试
  （N10）、`link_disabled` 只从 disconnect packet 识别（N11）、鉴权失败不再让插件加载失败的
  用户可见性（N13，lead 已定策略，需 README 落实）。详见 §4。
- **实现阶段更新（code-review 后）**：N3、N10 已由代码实现并补测试；N13 已在 README
  落实；N11 已增加 close reason 检查，但其它异常 4xxx close 仍无重试上限。下文 §4 保留
  复审时的原始状态作为历史记录。
- **总体判断**：修订没有破坏原方案；三导出/logger、FIFO 顺序、有限返回、4000 分段、
  `mrkdwn:false`、429、输出点、stop、安全、离线测试、集成和“不过度设计”仍然通过。
  修订引入的状态机（start 立即返回 + 后台连接循环）自洽，没有合同级新问题。

## 1. 复审范围与方法

- 对照 v1 的两个 blocking 逐项核验修订落点：`design.md` §4.2、§5.1–§5.7、§6.2–§6.3、
  §6.7、§9.3、§11.1、§12.1。
- 复核修订是否引入新问题，重点检查：
  - `start` 立即返回后 `ready=false` 的语义；
  - `send` 在无输出点时是否仍返回 false；
  - `stop` 是否能取消进行中的连接循环与退避；
  - `index.mjs` 先赋值 runtime 再 `await start` 的 stop/start 竞态；
  - 后台循环的 auth 失败分类、网络退避、身份缓存、`link_disabled`、未处理 rejection；
  - B2 后 DM/群聊清洗差异、空正文、`thread_broadcast`、测试覆盖。
- 本轮没有运行实现代码（代码尚未新增）；只做设计/合同/测试口径核对。环境事实沿用上一轮：
  Node `v24.22.2`，`fetch`/`WebSocket` 原生可用，无 `node_modules`，`package.json` 已声明
  `engines.node >= 22`、`files` 含 `backends/*/src`。

## 2. B1/B2 闭环确认

### 2.1 B1：start 立即返回 + 后台连接循环

**设计落点**

- `design.md` §4.2 第 6–7 步：先 `runtime = next`，再 `await next.start()`；
  `start` 抛错只应是编程/生命周期错误；网络/鉴权失败在后台不在 `start` 抛；
  若 stop 已接管（`runtime` 不再指向 `next`），清理后不再抛，避免 stop 竞态。
- §5.1：`runtime.start()` 只设置 `started=true`、`stopped=false`、`ready=false`，
  创建 `connectionController`，启动 `runConnectionLoop()`（`void`），记
  `starting Socket Mode`，**立即返回**，不 await `auth.test` / `apps.connections.open` / `hello`。
- §5.1 第 6 步：循环依次 auth → open → hello；网络/超时/5xx/429/非 JSON → warn + 退避重试；
  鉴权失败（`invalid_auth`、`not_authed`、`token_revoked`、`account_inactive`、
  `invalid_token`、`token_expired`、`missing_scope`、`not_allowed_token_type`、HTTP 401/403）
  → error + `ready=false` + 停止循环，不抛 `start`。
- §5.4：同一循环负责启动连接和断线重连；身份缓存后重试不重复 `auth.test`；
  `link_disabled` 停止循环；`stop` abort `connectionController`。
- §5.5：`stop` 置 `stopped=true`、`started=false`、`ready=false`，abort 连接循环
  （含在途 auth/open/hello/退避 sleep），关 socket，清 hello/连接 timer、队列、deadline timer；
  若 stop 发生在 start 尚未返回/首次连接尚未 ready 时，`index.mjs` 已先赋值 runtime，可取消；
  `runtime.start` 在第一次网络 await 前创建 controller（§5.5 末段）。
- §5.7 失败矩阵、§9.3 `runtime-lifecycle.test.mjs`、§11.1 的 B1 口径均已同步。

**逐项核验**

| 要求 | 状态 | 说明 |
|---|---|---|
| `start` 不 await auth/open/hello | **PASS** | §5.1 第 5.2/5.3 步明确 `void runConnectionLoop()` 后立即返回 |
| 网络/超时/5xx/429 后台重试 | **PASS** | §5.1 第 6.1/6.2/6.3 步 + §5.4 退避序列 |
| 鉴权失败停止重试且不抛 | **PASS** | §5.1 第 6.1/6.2 步 + §5.7 + §11.1 |
| `ready=false` 初值、hello 后 true | **PASS** | §5.1 第 5.1 步、§5.2 |
| `send` 无输出点返回 false | **PASS** | §7.2；无输出点是独立判定，不依赖 ready |
| `stop` 取消连接循环/退避/在途请求 | **PASS** | §5.5 第 3 步、§5.4 末段；hello 超时用注入 timer |
| stop/start 竞态 | **PASS** | §4.2 第 6–7 步；先赋值 runtime，stop 可取消；start 返回后不再赋值 |
| 无未处理 rejection | **PASS** | §5.1 第 8 步“循环内部任何异常自行 catch + 日志” |
| 测试覆盖 | **PASS** | §9.3：start 立即 resolve、auth/open/hello 挂起不 reject、网络退避、鉴权停止、stop 取消、hello 后 ready |

**结论：B1 已闭环。** 采用 lead 明确的口径：**鉴权失败记录 error 后停止重试、不抛给插件加载**；
本地配置/凭据形状错误仍抛。这与 v1 建议的“invalid_auth 也抛”不同，但属于 lead 已批准的
最终策略，设计 §11.1 已显式记录该差异；不再作为 blocking。需要 README/§12.1 #13/#14
向用户说明“插件能加载 ≠ bot 已上线，鉴权/Socket Mode 失败看 error 日志”，见 N13。

### 2.2 B2：DM 保留 mention，只有群 app_mention 剔除

**设计落点**

- §6.2 第 6 步：正文清洗区分 `direct`；DM 只 HTML 解码 + trim，`app_mention` 解码 + 剔除 + trim。
- §6.3：明确 `direct === true`（DM）**不剔除** bot mention；`direct === false`（`app_mention`）
  才用 `/<@BOTID(?:\|[^>]*)?>/gi` 剔除所有出现；其他用户 `<@U…>` 保留。
- §6.7 示例表：DM `<@BOTID> hi` → 原样；DM `<@BOTID>` → 非空、进 core；
  `app_mention` `<@BOTID> hi` → `hi`；`app_mention` `<@BOTID>` → 丢弃；
  `thread_broadcast` 按真实用户文本接受。
- §9.3：`inbound.test.mjs` / `runtime-inbound.test.mjs` 增加 DM 保留、DM 只 mention 仍一次
  `sendInput`、群聊剔除、`thread_broadcast` 等用例。
- §11 #13 + §10.3：DM 不剔 mention 的理由和文档要求已记录。

**逐项核验**

| 要求 | 状态 | 说明 |
|---|---|---|
| DM 不做 mention 剔除 | **PASS** | §6.3 第 3 步 |
| 群 `app_mention` 剔除所有 bot mention | **PASS** | §6.3 第 4 步 |
| DM 只发 `<@BOTID>` 仍进 core | **PASS** | §6.3 示例、§6.7 表、§9.3 测试 |
| 其他用户 mention 保留 | **PASS** | §6.3 第 4 步 |
| HTML 实体顺序不双重解码 | **PASS** | §6.3 第 2 步；`&lt;`/`&gt;` 先、`&amp;` 后 |
| 空正文/纯附件丢弃 | **PASS** | §6.2 第 6 步、§6.3 第 5 步 |
| `thread_broadcast` 真实文本 | **PASS** | §6.2 第 3 步、§6.7、§9.3（N1） |
| 测试覆盖 | **PASS** | §9.3/§9.4；B2 专项断言 |

**结论：B2 已闭环。**

## 3. 修订引入的新问题与逐项检查

### 3.1 `start` 立即返回 / `ready=false` / `send` / `stop`

- **`ready=false` 语义 PASS**：`start` 返回时 `ready` 可能仍为 false；`hello` 前不处理业务帧，
  不更新输出点；`ready` 不用于 gate `send`，`send` 只看 `output`。因此不会出现“start 已返回、
  ready=false，但 send 仍尝试发到不存在的目标”的情况（§5.1 第 7 步、§5.2、§7.2）。
- **`send` 无输出点 false PASS**：§7.2 仍把 `output === null` 作为立即 false 条件；
  `ready` 与发送解耦，socket 断开期间只要已有输出点，仍可走 Web API（§5.4 末段）。
- **`stop` 取消循环 PASS**：§5.5 先置 stopped，再 abort controller，取消 auth/open/hello/退避；
  清 socket、timer、队列；§5.5 末段专门覆盖“stop 发生在 start 尚未返回/首次连接尚未 ready”。
  §9.3 有“start 未完成时 stop 取消连接、不重试、不调 core”测试。
- **`index.mjs` 先赋值 runtime PASS**：§4.2 第 6 步先 `runtime = next` 再 await start；
  stop 可取消进行中的 start；start 返回后不会重新赋值；若 stop 已接管，start 清理后不再抛错，
  避免竞态把已取消的错误冒给插件加载。
- **潜在实现边界（不 blocking）**：循环在 `createWebSocket(url)` 返回后、挂监听前应再检查
  `stopped`，若 stop 已发生则关闭该 socket；否则极窄窗口内可能出现 stop 后才创建的 socket。
  设计 §5.4 已要求“循环检查 stopped 后退出，不再打开 socket”，实现时按此加一次 check + 测试即可。
- **结论 PASS**；没有引入合同级新问题。

### 3.2 后台连接循环 / 鉴权 / 重连

- **PASS**：auth → open → hello 顺序明确；网络/超时/5xx/429 退避；鉴权失败停止；
  身份缓存后不重复 auth；`disconnect` 非 `link_disabled` 重连、`link_disabled` 停止；
  `hello` 成功重置 `connectionAttempt`；同一循环负责启动和运行期重连（§5.1、§5.4）。
- **PASS**：`stop` 与循环共用 `connectionController`；`sleep` 可 abort；hello 超时/send deadline
  用注入 `setTimer`/`clearTimer`；循环内部 catch，不产生未处理 rejection（§5.1 第 8 步、§5.5）。
- **PASS**：单连接、不重放/补拉；断线期间已 ack 事件丢失、未 ack 由 Slack 重试 + LRU 去重；
  与合同和首版定位一致。
- **新发现（non-blocking，N10）**：`auth.test` 返回 `ok:true` 但缺 `team_id`/`user_id`/`bot_id`
  被归到“其它错误”重试；`apps.connections.open` 返回非 `wss:` URL 也按临时失败重试。
  这两类通常是永久性配置/API 问题，不应无限退避；建议 error + 停止循环（或至少有限次数）。
- **新发现（non-blocking，N11）**：`link_disabled` 只在收到 `disconnect` packet 时识别；
  若 Socket Mode 被关闭但 Slack 直接 close、没有 packet，循环会按普通断线无限重连。
  建议对 `link_disabled` 之外的异常 close 也加 error 日志/重试上限，或真机核对 close 行为。

### 3.3 入站（B2 后）

- **PASS**：DM/app_mention 判定、字段校验、bot/self/system 过滤、`allowedUsers`、
  空正文/纯附件、输出点先于 core、一次用户气泡一次 core 均保持不变（§6.2、§6.5、§6.6）。
- **PASS**：DM/群聊清洗差异已落实；DM 保留 mention；群聊只剔 bot；其他用户 mention 保留；
  HTML 实体顺序正确；`thread_broadcast` 放行（§6.2、§6.3、§6.7）。
- **PASS**：`event_id` 去重仍在 ack 后、normalize 前；过滤事件也标记 seen；区间 1000（§6.4）。
- **PASS**：`me_message` 首版仍忽略；`message_changed`/`deleted`/`channel_join`/bot 等继续丢弃；
  设计已明确（§6.2 第 3 步）。
- 未发现修订引入的重复投递：不订阅 `message.channels/groups`，`thread_broadcast` 只来自
  `app_mention`/`message.im` 的单次事件；`event_id` 去重兜底。
- **结论 PASS**。

### 3.4 出站（含 N2 复核）

- **PASS**：FIFO 单消费者、同步入队、输出点快照、逻辑消息分段连续（§7.1、§7.2）。
- **PASS**：4000 UTF-16 无损分段；footer 放得下时整体保留；`join === prepared`；所有 chunk
  同一 `threadTs`（§7.5）。
- **PASS**：`mrkdwn:false`、`unfurl_links:false`、`unfurl_media:false`、`link_names:false`、
  可选 `thread_ts`；无 blocks/attachments/streaming（§7.4）。
- **PASS（N2 已修）**：`api.mjs` 先看 HTTP 429，再解析 body；429 非 JSON/空 body 也按
  `retry-after` 头构造 `RATE_LIMITED`；死线内最多重试一次（§4.4、§7.6）。
- **PASS（N9 已修）**：send deadline 使用注入 `setTimer`/`clearTimer`，settle/stop 清理 timer，
  避免悬挂（§4.5、§7.3、§9.3）。
- **PASS**：失败/超时/429 用尽返回 false，不再发后续 chunk，不向 core 抛错；stop 清队列、
  未完成 send false（§7.6、§7.7）。
- **结论 PASS**。

### 3.5 错误与安全 / 测试 / 集成 / 过度设计

- **错误与安全 PASS**：token 只读 env；不打印、不落盘；错误只含 env 名/方法/status/provider code；
  WSS URL 秘密；`apiBaseUrl` HTTPS、无凭据、`redirect:'error'`；logger 失败被吞（§3.2、§8.1–§8.4）。
- **安全策略变化说明（N13）**：鉴权失败不再抛插件加载失败，改为日志 error + 停止重试；
  这是 lead 批准的口径，设计 §11.1/§12.1 #13/#14 已记录“只能看日志、修好 token/scope/app 后重启”。
  README 必须把这一点写清楚（§10.3 已列“鉴权失败停止重试”）。
- **测试 PASS**：全部离线；fake fetch/API/WebSocket/clock/timer；`index.test` 只测联网前失败；
  B1/B2 测试已同步（§9.1–§9.4、§9.5）。
- **集成 PASS**：`src/backends.mjs` 注册、README/docs 更新由 lead 做；无新增依赖；
  Node ≥22 已满足；`files` 通配覆盖；没有改根文件（§10.1、§10.2）。
- **不过度设计 PASS**：模块仍为 index/config/api/runtime/inbound/segment；无 state/queue/socket
  额外分层、无持久化、无多连接、无 SDK、无流式/BlockKit；后台连接循环是合同要求的必要状态机，
  没有额外抽象（§4.1、§2.5）。
- **结论 PASS**。

## 4. Blocking / Non-blocking

### 4.1 Blocking（0）

无。B1、B2 均已闭环，修订未引入合同级新问题。

### 4.2 Remaining non-blocking（4，复审时状态）

1. **N3（已实现）：缺少 scope 预检，可能“插件加载成功但 bot 静默”。**
   `auth.test` 不要求 scope；若 bot 缺 `im:history` / `app_mentions:read` / `chat:write`，
   `start` 仍成功，DM/频道事件可能收不到或发送失败，用户只能从后续日志/无响应推断。
   建议：从 `auth.test` 响应头 `x-oauth-scopes`（参考实现 `slack-api.mjs:112-115,552-556` 有读取）
   检查并在缺 `chat:write` 时 warn，缺 `im:history`/`app_mentions:read` 时 warn/error；
   至少 README 的 scopes 清单要可逐项核对。位置：`api.mjs`/`runtime.mjs`、§8.2/§10.3。
2. **N10（已实现）：永久性错误被当作临时错误无限重试。**
   `auth.test` `ok:true` 但缺 `team_id`/`user_id`/`bot_id`（例如误用 user token）被归到
   “其它错误”并每 30s 重试；`apps.connections.open` 返回非 `wss:` URL 也按临时失败重试。
   建议：这两类归为致命配置/协议错误，error + 停止连接循环（或最多 N 次），并加测试。
   位置：`runtime.mjs` §5.1 第 6.1/6.2 步、§5.4。
3. **N11（部分实现）：`link_disabled` 只从 `disconnect` packet 识别。**
   若 Socket Mode 关闭/权限撤销时 Slack 直接 close 而没有 `disconnect`，循环会按普通断线
   无限重连。建议在 close 路径对 `link_disabled` 之外的 4xxx/权限相关 close 增加 error 日志
   或重试上限；真机验证关闭 Socket Mode 的实际 close 行为。位置：§5.3/§5.4。
4. **N13（已落实 README）：鉴权失败不再让插件加载失败，日志是唯一线索。**
   这是 lead 已批准的策略（B1 口径），不是缺陷；但 README/§12.1 #13/#14 必须明确：
   invalid token/缺 scope/Socket Mode 未开启时插件仍会加载，bot 不响应，需看 error 日志后
   修 token/scope/app 并重启。落点：`README.md` 行为/限制、§10.3。

### 4.3 已接受/已闭环的项（不再计为 remaining）

- **N1**：`thread_broadcast` 已作为真实用户文本放行；`me_message` 首版仍忽略，设计明确（§6.2、§11.1）。
- **N2**：429 非 JSON / `Retry-After` 已改为先看 HTTP status；测试覆盖（§4.4、§9.3）。
- **N4**：不做引用/`outboundQuote` 已在 §3.4/§11 #6 明确，README 要求写入（§10.3）。
- **N5**：`allowedUsers` 统一为 Slack member ID 的措辞已落到 §3.1/§10.3。
- **N6**：stop/start 竞态已通过先赋值 runtime + §5.5 处理；§9.3 有测试。
- **N7**：`link_disabled` 停止重试已实现（§5.3/§5.4）；N11 只针对“没有 packet 的 close”这一边缘。
- **N9**：`setTimer`/`clearTimer` 注入、deadline/hello 超时/stop 清理已落到 §4.5/§5.5/§7.3/§9。
- **N8**：`api_app_id`/`team_id` 不校验仍作为单 bot 明确取舍（§11 #5、§12.1 #11），非阻塞。

## 5. 评审结论

- **APPROVED。** 修订后的设计满足 v1 的两个 blocking：B1 的“start 立即返回 + 后台连接循环 +
  鉴权失败停止但不抛”和 B2 的“DM 保留 mention、只有群 app_mention 剔除”均已闭环，且
  `ready=false`、`send` 无输出点 false、`stop` 取消循环这三个关键点有明确一致的设计与测试口径。
- 剩余 4 个 non-blocking 属于实现加固/文档/真机核对，不需要再改方案；实现阶段已处理
  N3/N10/N13，N11 仍保留“其它异常 4xxx close 无重试上限”的边缘（close reason
  `link_disabled` 已检查）。
- 之前通过的三导出/logger、FIFO/有限返回、4000 分段、`mrkdwn:false`、429、输出点、安全、
  离线测试、集成和“不过度设计”均保持通过。

## 6. 证据索引

### 本仓库（修订后行号）

| 位置 | 用途 |
|---|---|
| `backends/slack/docs/design.md:22-40` | 结论速览，start 后台连接/鉴权停止口径 |
| `backends/slack/docs/design.md:137-160` | 合同映射表，B1/B2 口径 |
| `backends/slack/docs/design.md:291-323` | `index.mjs` 装配、runtime 先赋值、start/stop 竞态 |
| `backends/slack/docs/design.md:357-411` | `api.mjs`，含 429 先看 status（N2） |
| `backends/slack/docs/design.md:412-462` | `runtime.mjs` 注入 setTimer/clearTimer 与状态 |
| `backends/slack/docs/design.md:540-589` | `start` 与后台连接循环（B1） |
| `backends/slack/docs/design.md:591-601` | hello/ready |
| `backends/slack/docs/design.md:603-629` | Socket 帧/ack/disconnect/link_disabled |
| `backends/slack/docs/design.md:630-656` | 连接循环与重连（B1/N11） |
| `backends/slack/docs/design.md:657-679` | stop（含 stop 在 start 未完成时） |
| `backends/slack/docs/design.md:680-691` | 生命周期不变量 |
| `backends/slack/docs/design.md:692-714` | 失败矩阵（B1） |
| `backends/slack/docs/design.md:727-766` | 入站过滤（B2/N1） |
| `backends/slack/docs/design.md:767-804` | 正文清洗（B2） |
| `backends/slack/docs/design.md:846-866` | 典型事件判定（DM 保留/群剔除/thread_broadcast） |
| `backends/slack/docs/design.md:880-904` | `send` 入口/deadline（输出点 false） |
| `backends/slack/docs/design.md:948-971` | 429 重试（N2） |
| `backends/slack/docs/design.md:1090-1122` | 测试计划（B1/B2/N2/N9） |
| `backends/slack/docs/design.md:1171-1200` | README/protocol 文档要求（N3/N4/N5/N13） |
| `backends/slack/docs/design.md:1201-1237` | 取舍与 non-blocking 吸收（B1/B2/N1/N2/N5/N6/N7/N9） |
| `backends/slack/docs/design.md:1240-1270` | 风险（N11/N13） |
| `docs/design/backend-contract.md:31-44` | `start` 合同 |
| `docs/design/backend-contract.md:46-67` | `stop`/`send` 合同 |
| `docs/design/backend-contract.md:117-135` | 入站过滤（B2） |
| `docs/design/backend-contract.md:160-208` | 输出点/发送/失败合同 |
| `docs/design/backend-contract.md:270-276` | 日志/错误合同 |
| `backends/telegram/src/index.mjs:15-52` | 三导出/logger/stop 幂等模板 |
| `backends/telegram/src/runtime.mjs:160-186` | 输出点先于 core |
| `backends/telegram/src/runtime.mjs:334-400` | FIFO/stop 清队列 |
| `backends/telegram/src/runtime.mjs:460-490` | `send` 入队/deadline |
| `backends/telegram/src/segment.mjs:12-47` | 无损分段算法 |
| `backends/telegram/src/inbound.mjs:175-214` | 纯函数过滤形态 |
| `src/backends.mjs` | 需要 lead 注册 `slack` |
| `package.json` | `engines.node >= 22`、`files` 通配、无 Slack SDK 依赖 |

### dsh-im 参考实现（只读）

| 位置 | 用途 |
|---|---|
| `src/channels/slack/slack-api.mjs:196-204` | `xoxb-`/`xapp-` 形状校验 |
| `src/channels/slack/slack-api.mjs:236-246` | `auth.test` / `apps.connections.open` |
| `src/channels/slack/slack-api.mjs:285-307` | `chat.postMessage` 字段 |
| `src/channels/slack/slack-api.mjs:521-575` | 429/`Retry-After`/`ok !== true` |
| `src/channels/slack/slack-api.mjs:578-612` | 凭据检查：auth + open + wss |
| `src/channels/slack/slack-api.mjs:112-115,552-556` | `x-oauth-scopes` 读取（N3 参考） |
| `src/channels/slack/slack-runtime.mjs:10` | 重连退避 `[1,3,5,10,30]s` |
| `src/channels/slack/slack-runtime.mjs:17-38` | WebSocket 监听封装、WSS 校验 |
| `src/channels/slack/slack-runtime.mjs:40-53` | HTML 解码（参考实现顺序）与 mention 剔除 |
| `src/channels/slack/slack-runtime.mjs:163-210` | 归一化/过滤/thread |
| `src/channels/slack/slack-runtime.mjs:661-762` | open/hello/ack/disconnect |
| `src/channels/slack/slack-runtime.mjs:764-804` | 重连调度/stop |
| `test/channels/slack/slack.test.mjs:1239-1359` | Socket Mode 测试形态 |

### 官方文档（评审时核对）

- Socket Mode：<https://docs.slack.dev/apis/events-api/using-socket-mode/>
- Events API：<https://docs.slack.dev/apis/events-api/>
- `chat.postMessage`：<https://docs.slack.dev/reference/methods/chat.postMessage/>
- `apps.connections.open`：<https://docs.slack.dev/reference/methods/apps.connections.open/>
- `auth.test`：<https://docs.slack.dev/reference/methods/auth.test/>
- `message.im`：<https://docs.slack.dev/reference/events/message.im/>
- `app_mention`：<https://docs.slack.dev/reference/events/app_mention/>
