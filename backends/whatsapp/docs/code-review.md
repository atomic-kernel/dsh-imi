# WhatsApp backend 代码评审（第 2 轮复审）

> 评审对象：`backends/whatsapp/src/*.mjs`、`login/login.mjs`、
> `tests/*.test.mjs`、`docs/README.md`、`docs/protocol.md`、
> 最终 `docs/design.md` / `docs/design-review.md`。
>
> 评审依据：`/tmp/imi-backend-brief.md`、`docs/design/backend-contract.md`、
> `docs/design/architecture.md`、`backends/telegram/src/`、`backends/wechat/src/`。
>
> 评审时间：2026-12-09。
>
> **结论：APPROVED。** B1/B2 已修复并有测试；76/76 WhatsApp 测试通过；
> `node --check` 全部通过。没有剩余 blocking；只有若干非阻塞测试/边界项。

## 0. 结论摘要

| 项 | 结论 |
|---|---|
| Verdict | **APPROVED** |
| `node --check` | **17/17 通过**（src 6 + login 1 + tests 10，含 helpers） |
| `node --test backends/whatsapp/tests/*.test.mjs` | **76 tests / 76 pass / 0 fail**，约 174ms，无网络、无 SDK |
| B1 reconnect 失败后继续重试 | **PASS**：`scheduleReconnect` 对 `starting`/`connecting` 都记 pending；reconnect finally flush；B1 测试“第二次失败→第三次成功” |
| B2 generic `START_FAILED` 非 fatal | **PASS**：generic 失败 `fatal:false`；auth/SDK/invalid socket `fatal:true`；session/runtime 测试 |
| NB1–NB6 / NB12 | **PASS**（见 §4） |
| NB8 root README | **PASS**：不再在通用安装块无条件安装 Baileys，改为 WhatsApp 文档链接 |
| B3 / R1–R9 | **PASS**（见 §5） |
| 新竞态 | pending 重复、stop 后 flush、ready 状态均已检查；无 blocking |
| 剩余 blocking | **无** |
| 剩余非阻塞 | 测试盲区、login 整体 timeout 边界、outbound TTL 测试、根文件归属确认 |

## 1. 测试结果

### 1.1 `node --check`

```text
for f in backends/whatsapp/src/*.mjs backends/whatsapp/login/*.mjs backends/whatsapp/tests/*.mjs
  node --check "$f"
```

- 覆盖 src 6 个、login 1 个、tests 10 个（9 个 `*.test.mjs` + `helpers.mjs`）。
- 全部通过。

### 1.2 `node --test backends/whatsapp/tests/*.test.mjs`

```text
ℹ tests 76
ℹ pass 76
ℹ fail 0
ℹ duration_ms 174.2739
```

- B1 测试（`runtime-lifecycle.test.mjs:153-187`）验证：
  - 第一次 session open；
  - 非 fatal close 后第一次 reconnect；
  - 第二个 session `start()` 抛 `{ code:'START_FAILED', fatal:false }`；
  - 仍产生下一次 reconnect timer；
  - 第三个 session start 成功、open、`send` 成功。
- B2 测试（`session.test.mjs:240-296`）验证：
  - `makeSocket` 抛 `EIO` → `START_FAILED` + `fatal:false`；
  - invalid socket → `START_FAILED` + `fatal:true`；
  - invalid auth state/auth loader → `AUTH_INVALID` + `fatal:true`。
- NB1 测试（`runtime-lifecycle.test.mjs:189-216`）：start 先 open 再失败后
  `ready=false`、无 current session、send false。
- NB3 测试（`session.test.mjs:298-316`）：socket.user 无 id 时回退 creds.me。
- NB5 测试（`segment.test.mjs:50-56`）：max=1 拒绝；max=2 保留代理对/CRLF。
- login 新增测试：QR renderer 失败、515 重启一次、abort；`login.test.mjs`。

### 1.3 附加检查（非 WhatsApp 套件）

- `node --test tests/foundation-backends.test.mjs` 在本机仍失败于 QQ 的
  `@tencent-connect/qqbot-nodejs` 缺失（当前环境无 `node_modules`）。
  这不是 WhatsApp 回归；该测试同时覆盖所有新 backend，无依赖环境不能完整跑。
- 不计入 WhatsApp 测试结果。

## 2. B1 复审：PASS

### 2.1 当前实现

`runtime.mjs:227-246`：

```js
function scheduleReconnect() {
  if (stopped || terminal) return
  if (starting || connecting) {
    pendingReconnect = true
    return
  }
  if (reconnectTimer || currentSession) return
  ...
}
```

`runtime.mjs:248-285`：

- `reconnect` 开头置 `connecting=true`；
- catch 中非 fatal 失败会 `scheduleReconnect()`；此时 `connecting` 仍 true，
  但该调用只设置 pending；
- finally：

```js
connecting = false
if (pendingReconnect) {
  if (!stopped && !terminal && !currentSession && !reconnectTimer) {
    pendingReconnect = false
    scheduleReconnect()
  } else if (stopped || terminal || currentSession || reconnectTimer) {
    pendingReconnect = false
  }
}
```

因此“second start fails → pending → finally flush → third attempt”成立。
B1 测试通过。

### 2.2 新竞态检查

| 场景 | 结论 |
|---|---|
| `scheduleReconnect` 在 connecting 时被多次调用 | pending 是布尔，重复调用不会叠加多个 timer；finally 只 flush 一次 |
|  reconnect 成功且 currentSession 已存在 | finally 清 pending，不额外调度 |
|  reconnect 成功但 close 已清掉 currentSession | finally 在无 currentSession/reconnectTimer 时 flush，补一次重连 |
|  stop 在 pending 设置后、finally 前 | stop 清 `pendingReconnect`/timer；finally 不会再调度 |
|  stop 在 finally 已 schedule 后 | stop 清 timer；R8 测试覆盖 damage close 场景 |
|  reconnect fatal | 置 terminal、fail、clear；finally 清 pending，不再调度 |
|  error 非 fatal | catch 清 ready/account，finally flush；下轮可重试 |
|  connectSession 先 open 再失败 | `connectSession` catch 清 ready/account/current；NB1 测试覆盖 |
| 旧 close/damage 的 close finally 稍后调 schedule | 若已有 timer 则返回；若 connecting 则 pending；finally flush；不会双 timer |

**结论：B1 闭环，无新 blocking。**

## 3. B2 复审：PASS

### 3.1 当前实现

`session.mjs:169-188` 的 `normalizeStartError`：

- `AUTH_MISSING`/`AUTH_INVALID`：原样返回（fatal true）。
- `SDK_MISSING` / `ERR_MODULE_NOT_FOUND`：SDK_MISSING（fatal true）。
- `START_FAILED`：原样返回（保留调用方设置的 fatal）。
- `ENOENT`/`EACCES`/`EPERM`：AUTH_INVALID（fatal true）。
- 其他 generic 启动失败：`START_FAILED` + **`fatal:false`**。

`session.mjs` 内部显式 fatal 的路径：

- invalid Baileys socket → `START_FAILED` + `fatal:true`（`:419-420`）；
- auth loader/state 失败 → `AUTH_INVALID` + `fatal:true`（`:402-414`）；
- SDK 缺失 → fatal true。

因此：

- 初始 start 仍直接抛错、插件加载失败（runtime.start 无条件抛）；
- reconnect 遇到 generic transient `START_FAILED` 时进入 runtime 非 fatal 分支；
- 遇到 auth/SDK/invalid socket 时 terminal。

### 3.2 测试

- `session.test.mjs:240-296` 覆盖 generic/invalid socket/auth 的 fatal 标志；
- `runtime-lifecycle.test.mjs:153-187` 用非 fatal 第二次失败验证 runtime 重试可达；
- `runtime-lifecycle.test.mjs:189-216` 覆盖 start 先 open 再失败后的 ready/current 状态。

**结论：B2 闭环，无新 blocking。**

## 4. NB1–NB6 / NB12 / NB8

| ID | 状态 | 证据 |
|---|---|---|
| NB1 ready/currentSession 残留 | **PASS** | `connectSession` catch 置 `ready=false/account=null`（`runtime.mjs:381-389`）；`runtime.start` catch 同上（`:565-574`）；`send` 加 `!currentSession`（`:494`）；测试 `runtime-lifecycle.test.mjs:189-216` |
| NB2 send 不检查 currentSession | **PASS** | `runtime.mjs:494` 已加 `!currentSession`；B1/NB1 测试中 `send` 返回 false |
| NB3 socket.user 无 id 回退 | **PASS** | `session.mjs:318-320` 使用 `socket?.user?.id ? socket.user : state?.creds?.me`；测试 `session.test.mjs:298-316` |
| NB4 login end/515/render | **PASS** | `login.mjs:66-90` 有界 end；`:236-245` 2s 超时；`:258-278` finish await end；`:312-315` render Promise；`:344-354` 515 catch；测试 QR renderer/515/abort |
| NB5 segment max=1 边界 | **PASS** | `segment.mjs:16-18` 要求 max>=2；测试 `segment.test.mjs:50-56` |
| NB6 pumpLoop 死代码 | **PASS** | `runtime.mjs:452-481` 已删除 `ok`/空分支 |
| NB12 login 重复成功输出 | **PASS** | `login.mjs:405-425` main 只 await runLogin/错误处理，不再重复打印成功 |
| NB8 root README C 方案 | **PASS** | `README.md:232-233` 改为“不随默认安装、按 WhatsApp 文档手动安装”；通用安装块无 Baileys 命令 |

剩余与 NB4 相关的细节：`runLogin` 的整体 timer 仍是在 auth/SDK 准备完成之后才
设置（`login.mjs:190/375-379`），因此“整体超时”不完全覆盖 SDK/auth 加载阶段。
这是非阻塞边界（SDK/auth 本地步骤通常很快；且登录脚本有进程信号退出）；若要求
绝对整体超时，可在 loadSdk/harden 前启动 timer。见 §7。

## 5. B3 / R1–R9

| 项 | 代码 | 测试 | 结论 |
|---|---|---|---|
| B3 wasCurrent → damage → settle | `runtime.mjs:393-402` | `runtime-send.test.mjs:69-94` | PASS |
| 当前项 damage 关闭/fail 队列 | `runtime.mjs:404-415` | 同上 | PASS |
| 排队项只 settle，不 close | `runtime.mjs:393-402` | `:96-123` | PASS |
| double damage 幂等 | `runtime.mjs:227-246,404-415` | `:125-142` | PASS |
| R1 onOpen/onMessage/onClose 身份 | `runtime.mjs:352-375` | `runtime-lifecycle.test.mjs:61-90` | PASS |
| R2 damage 幂等 | `runtime.mjs:404-415` | `runtime-send.test.mjs:125-142` | PASS |
| R3 成功先 clear timer | `runtime.mjs:460-468` | `:144-158` | PASS |
| R4 stop cancel | `runtime.mjs:529-548` | `:160-169` | PASS |
| R5 fatal failPending | `runtime.mjs:309-322` | `runtime-lifecycle.test.mjs:42-59` | PASS |
| R6 close 抛错仍 backoff | `runtime.mjs:203-218,331` | `runtime-lifecycle.test.mjs:92-109` | PASS |
| R7 旧 pump generation | `runtime.mjs:452-481` | `runtime-send.test.mjs:171-192` | PASS |
| R8 stop during damage close | `runtime.mjs:229-232,277-282,404-415` | `runtime-lifecycle.test.mjs:111-134` | PASS |
| R9 fatal 先置状态再 fail | `runtime.mjs:309-322`（ready/terminal 在 fail 前） | `:42-59` | PASS |

B3 主链路没有回归；`runtime-send` 的当前项/排队项/double-damage/旧 pump 四项测试
仍全部通过。

## 6. 新竞态 / 过度复杂

- **pending 重复**：`pendingReconnect` 是布尔；multiple schedule 只置位一次；
  `reconnect` finally 只在无 currentSession/timer 时 flush；不会叠多个 timer。
- **stop 后 flush**：stop 同步清 `pendingReconnect` 和 timer；reconnect finally 再检查
  `stopped/terminal`；R8 还覆盖 damage close 期间 stop。
- **ready 状态**：reconnect/connectSession/start 的 catch 都清 `ready=false`；
  `send` 还检查 `currentSession`；NB1 有 open-then-fail 测试。
- **over-complexity**：B1 的 pending/flush 是 6 行状态机，没有引入队列/重试库；
  B2 只改 fatal 分类；没有新的层次。**没有过度设计。**
- **非阻塞观察**：
  - `reconnect` 成功后仍会 `log('info','reconnected')`，即使 close 已在 start 期间
    发生、ready 仍 false；随后 pending 会补 timer。这是日志措辞问题，可改为
    “reconnect attempt finished”。
  - `start` 的 finally 在 `terminal`/`stopped` 时不清理 `pendingReconnect`；
    terminal 后不会重连，stop 会清理；状态残留无功能影响。
  - `handleOpen` 账号无效时没有把 `account` 置 null；ready=false/terminal 阻止使用，
    无功能影响。
  - `runLogin` 的整体 timer 不覆盖 auth/SDK 准备阶段（见 §4）。

## 7. 剩余非阻塞项

| ID | 项 | 建议 |
|---|---|---|
| NB7a | 测试未覆盖 close-during-connecting（只在第二次 start 失败路径覆盖 pending flush） | 加“第二 session start 期间触发非 fatal close”测试，断言最终仍有 timer/第三次成功 |
| NB7b | 测试未覆盖 account invalid（`handleOpen` 返回 null） | 加 fake onOpen 无效 user，断言 ready=false/terminal、send false、close |
| NB7c | 群 runtime/`participantAlt` 白名单没有 runtime 端到端测试 | inbound 已有部分；补 group participantAlt + allowlist 测试 |
| NB11 | outbound TTL/容量（256/5min）无测试 | 用注入 clock 测 TTL/容量淘汰 |
| NB4b | `runLogin` 整体 timeout 不覆盖 auth/SDK 准备 | 若“整体超时”是硬要求，timer 前移；当前可作为非阻塞 |
| NB4c | login SIGTERM 未自动化；abort 有测试 | 可补 `main`/signal 集成测试；不影响 backend |
| NBkeys | `wrapAuthStateHarden` 只断言 `keys.writes >= 0`，未实际调用 `state.keys.set` | 补“keys.set 后 harden 被调用”测试 |
| NB10 | root foundation 测试在无 QQ SDK 环境失败 | 有依赖环境再跑；与 WhatsApp 无关 |
| NB9 | 根文件仍有 lead 集成改动（README/docs/package/src/backends/foundation test）；`package.json` 无 Baileys | 请 lead 确认归属；不影响 WhatsApp 代码 |
| NB13 | `reconnect` 日志 `reconnected` 在 ready=false 时略误导 | 改成 attempt finished/partial；非功能 |

## 8. 依赖 / 文档 / 根文件

- **方案 C**：`package.json` 没有 Baileys 的 `dependencies`/`optionalDependencies`；
  `backends/whatsapp/docs/README.md:24-48` 明确手动安装、`--no-save`、
  `libsignal` GPL-3.0、native `sharp`/`whatsapp-rust-bridge`、install script。
- **NB8 已修复**：`README.md:232-233` 不再在通用源码安装块执行 Baileys 命令，
  改为“不随默认安装、按 WhatsApp 文档手动安装”；符合 C 的默认安装隔离。
- **GPL/native**：设计/README 均写明 optional 不能消除 GPL/native；`package.json`
  也没有 optional 依赖。发布方仍需接受 `libsignal` GPL-3.0。
- **文档与代码**：backend README/protocol 与 76 项测试、代码行为一致；
  root README 的 C 方案表述已修正。
- **根文件**：`git status` 仍显示 README/docs/package/src/backends/foundation test
  改动；内容像 lead 对所有新 backend 的集成，`package.json` 只新增 wecom/dingtalk
  SDK、无 Baileys。若实现子 agent 按约定不应改根文件，请 lead 确认；不影响 WhatsApp
  代码本身。

## 9. 验收清单

- [x] B1：`scheduleReconnect` 对 starting/connecting 记 pending；reconnect finally flush；
      “第二次失败→第三次成功”测试通过。
- [x] B2：generic transient `START_FAILED` fatal=false；auth/SDK/invalid socket fatal=true；
      runtime 非 fatal 重连可达。
- [x] NB1/NB2：ready/currentSession 清理；send 检查 currentSession。
- [x] NB3：session open 回退 creds.me；测试。
- [x] NB4：login end 有界/finish await/515 catch/render Promise；测试。
- [x] NB5：segment max>=2；测试。
- [x] NB6/NB12：死代码删除、login 重复成功输出删除。
- [x] NB8：root README 不再默认安装 Baileys。
- [x] B3/R1–R9：主链路测试仍全部通过。
- [ ] NB7a/NB7b：close-during-connecting、account invalid 测试（非阻塞）。
- [ ] NB11：outbound TTL 测试（非阻塞）。
- [ ] NB4b：login 整体 timeout 是否前移（非阻塞）。
- [ ] NB9/NB10：根文件归属/无依赖环境 foundation 测试（环境/流程）。

## 10. 证据索引

| 文件:行 | 内容 |
|---|---|
| `src/runtime.mjs:227-246` | scheduleReconnect；starting/connecting pending |
| `src/runtime.mjs:248-285` | reconnect catch/finally flush |
| `src/runtime.mjs:309-322` | fatal close / R5 |
| `src/runtime.mjs:352-375` | session generation/session 身份守卫 |
| `src/runtime.mjs:393-415` | B3 onItemDeadline/damage |
| `src/runtime.mjs:452-481` | pump generation/R3/R7 |
| `src/runtime.mjs:493-548` | send/stop |
| `src/runtime.mjs:550-582` | start 立即返回/失败清理 |
| `src/session.mjs:169-188` | generic START_FAILED fatal=false；auth/SDK/invalid fatal |
| `src/session.mjs:318-320` | socket.user/creds.me 回退 |
| `src/segment.mjs:16-18` | max>=2 |
| `login/login.mjs:66-90,236-245,258-278` | login end 有界/finish await |
| `login/login.mjs:312-354` | render Promise/515 catch |
| `tests/runtime-lifecycle.test.mjs:153-216` | B1/NB1 重试/ready 测试 |
| `tests/session.test.mjs:240-316` | B2/NB3 测试 |
| `tests/segment.test.mjs:50-56` | NB5 |
| `tests/login.test.mjs` | QR renderer/515/abort 测试 |
| `README.md:232-233` | NB8 C 方案链接 |
| `backends/whatsapp/docs/README.md:24-48` | C/GPL/native 文档 |
| `package.json` | 无 Baileys；符合 C |
| `git status` | 根文件 lead 集成改动（NB9） |

---

**最终意见：APPROVED（代码层面）。** B1/B2 已闭环，NB1–NB6/NB12/NB8 已吸收；
76/76 WhatsApp 测试和 17/17 `node --check` 通过；B3/R1–R9 无回归。
剩余只有非阻塞测试/边界/流程项，不阻塞交付。
