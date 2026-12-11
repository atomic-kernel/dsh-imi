# WhatsApp backend 方案评审（design review，第 3 轮复审）

> 复审对象：`backends/whatsapp/docs/design.md`（**1350 行**，已按上一轮 B3 与 R1–R7 修订，
> 并采纳依赖方案 C）。
>
> 复审依据：`/tmp/imi-backend-brief.md`、`docs/design/backend-contract.md`、
> `docs/design/architecture.md`、`backends/telegram/src/`、`backends/wechat/src/`、
> 只读参考实现 `xmanrui/dsh-im` 的 `src/channels/whatsapp/`。
>
> 复审时间：2026-12-09。当前仓库仍没有 `backends/whatsapp/src/` 与 `tests/`，
> 本文是设计复审；设计测试计划已闭环，但实际测试要等实现后运行。
>
> **结论：APPROVED（设计层面）。** B1/B2/B3 均已闭环；R1–R7 已落地到设计与测试计划；
> 依赖方案 C 已写入设计。没有剩余 blocking。以下非阻塞项建议随实现/README 处理。

## 0. 复审摘要

| 项 | 结论 |
|---|---|
| Verdict | **APPROVED** |
| B1 `start` 等待 open | **CLOSED**：`start` 建 socket/挂监听后立即返回；无 `connectTimeoutMs`/`ready` Promise；401/405/440/QR 后台 fatal；网络失败后台退避 |
| B2 `allowedUsers` 歧义 | **CLOSED**：`allowlist` 必须非空，`self-only`/`open` 必须为空；配置期报错；群覆盖有 warn/README |
| B3 发送超时顺序 | **CLOSED**：`wasCurrent` 先捕获 → `damageConnection` 先于 settle → 排队项只 settle 不 close；`generation`/cancel/double-damage/旧 pump 测试已在设计测试计划中 |
| R1–R7 | **全部 LANDED**：见 §5 逐项核对 |
| 依赖 | **方案 C 已采纳**：Baileys 不写入 `dependencies`/`optionalDependencies`；README 手动安装；GPL/native 文档化 |
| 新竞态 | 主链路无 blocking；剩余 R8/R9 为非阻塞实现细节（reconnect timer 的 stop 竞态、fatal 顺序） |
| 过度设计 | 没有；`start` 简化，B3 的 generation/cancel 是必要状态机 |

一句话：设计层面可以进入实现。上一轮唯一的 B3 条件矛盾已经修正，R1–R7 也都写进了
设计与测试计划；剩下的都是实现/文档层面的细节。

## 1. 复审范围与事实核对

### 1.1 本轮设计的变化（已核对）

| # | 变化 | 核对结果 | 证据 |
|---|---|---|---|
| C1 | B3 顺序改成 `wasCurrent` → damage → settle | 成立；先捕获、先 damage、后 settle，queued 只 settle | `design.md:832-850,933-952` |
| C2 | B3 测试补齐当前项/排队项/double-damage/旧 pump | 成立；FakeScheduler + `debugState()` 支持确定性测试 | `design.md:1078-1080,1102` |
| C3 | R1：`onOpen`/`onMessage`/`onClose` 全部 generation/session 身份守卫 | 成立 | `design.md:475-484,506-507,871-876` |
| C4 | R2：`damageConnection` 幂等，只 close/递增/调度一次 | 成立 | `design.md:843-844,947-952,1102` |
| C5 | R3：成功后先 clear timer 再 settle(true) | 成立 | `design.md:883-885,1102` |
| C6 | R4：stop 显式 reject cancel + settle | 成立 | `design.md:549-550,886-887,1102` |
| C7 | R5：fatal 先 failPendingSends | 成立；但顺序上建议再明确先置 terminal（见 R9/NB2） | `design.md:508-510,1100` |
| C8 | R6：close 抛错/超时仍调度 backoff | 成立 | `design.md:535-536,841-842,1100` |
| C9 | R7：pump generation，旧 pump 不覆盖新 pump | 成立 | `design.md:871-882,1102` |
| C10 | 依赖方案 C：不写 package.json，README 手动装 | 成立；`start` 缺 SDK 错误含精确安装命令 | `design.md:32,975,1155-1189,1209-1213` |
| C11 | README 要求 GPL/native/install script 风险 | 成立 | `design.md:1171-1189,1209-1213` |
| C12 | lead 只注册 backend，不改依赖段 | 成立 | `design.md:1145-1156` |

### 1.2 仍然成立的外部事实

| # | 事实 | 证据 |
|---|---|---|
| F1 | 合同要求 `start` 返回只保证“已开始”，网络错误后台重试、不阻塞 apply | `backend-contract.md:42,44,275` |
| F2 | 核心 apply await start；核心 start 失败不会调用 backend.stop | `src/lifecycle.mjs:154-165,207-219`；`src/index.mjs:73-91` |
| F3 | 合同要求物理气泡顺序 == `send` 调用顺序；`send` 必须有限时间返回 | `backend-contract.md:59-67` |
| F4 | 合同允许失败 false/部分送达；核心不重放 | `backend-contract.md:190-200` |
| F5 | Baileys `sendMessage` 没有 abort/cancel | `dsh-im/.../whatsapp-runtime.mjs:527-550` |
| F6 | Baileys `7.0.0-rc14`；lock `hasInstallScript`；`libsignal@6.0.0` GPL-3.0；`sharp` required peer | `dsh-im/package.json:130`；`package-lock.json:1477-1515,2426-2431,3122-3129` |
| F7 | `qrcode-terminal@0.12.0` 已在 dependencies；`files` 含 `backends/*/src`、`backends/*/login` | `dsh-imi/package.json` |
| F8 | 参考实现群 `fromMe` 可参与 mention；本设计全丢弃，已文档化 | `whatsapp-runtime.mjs:327-345`；`design.md:666-669` |
| F9 | 参考 private-allowlist 只管私聊；本设计 allowlist 覆盖群，已 warn/文档 | `whatsapp-runtime.mjs:371-385`；`design.md:134-139` |

## 2. B1 复审：CLOSED

- `start` 只做本地工作：auth 检查、收紧权限、懒加载、`makeWASocket`、挂监听，
  然后返回（`design.md:408-432`）。
- `ready` 初始 false；`open` 回调在后台置 true（`design.md:472-488`）。
- 无 `connectTimeoutMs`、无 `ready` Promise、无 `waitForReady`
  （`design.md:90-91,487-488`）。
- 401/405/440/QR 后台 fatal，不重连；网络非 fatal 走 1s→30s 退避
  （`design.md:490-541`）。
- auth 缺失仍 import 前 fail-fast（`design.md:422-424`）。
- 启动失败由 runtime 清理 + index catch `stop`；core 不会调用 stop，设计已写死
  （`design.md:433-444`；`src/lifecycle.mjs:154-165`）。
- **结论：CLOSED，无剩余 blocking。**

## 3. B2 复审：CLOSED

- 合法状态只有三种：
  - `self-only` + 空 `allowedUsers`：仅 self-chat；
  - `allowlist` + 非空 `allowedUsers`：白名单私聊/群成员，群仍必须 @；
  - `open` + 空 `allowedUsers`：显式全开放。
- 配置期硬错误（`design.md:115-127`）：
  - `allowlist` 空 → 错误；
  - `self-only`/`open` 非空 → 错误。
- 错误不回显号码/JID；`authDir` 路径例外已说明（`design.md:127,1004`）。
- `allowlist` 覆盖群有启动 warn/README 要求；群里审批需每次真正 `@bot`
  （`design.md:134-139,955-957,972-986`）。
- `@c.us` 作为 PN 别名接受；`@hosted` 不支持并文档化（`design.md:152-155`）。
- **结论：CLOSED。** `allowlist` 覆盖群是显式、可审计、fail-closed 的产品语义；
  lead 仍需确认该语义（见 NB5），但不是设计阻塞。

## 4. B3 复审：CLOSED

### 4.1 新顺序

`design.md:832-850`：

1. **先捕获** `wasCurrent = item === currentItem && !item.settled`；
2. 若 `wasCurrent`，**在 settle 之前**同步 `damageConnection`：
   - `ready=false`；
   - `failPendingSends()`：当前 + 队列 false/cancel；
   - `generation++`；
   - 保存并清空 `currentSession`；
   - 异步 close，close 成功/失败 finally 都 `scheduleReconnect`（R6）；
   - 幂等：currentSession 已空/stopped/terminal/generation 不匹配直接返回；
3. 之后对 item `timedOut=true`、settle(false)、reject cancel；当前项幂等，
   排队项只 settle/cancel、**不 close**。

`design.md:933-952` 再次确认“先 damage，再 settle，顺序不能反”。上一轮的
`settle → !settled` 矛盾已消除。

### 4.2 排队项

- queued 项 timer 到点：`wasCurrent=false` → 不 damage；只 settle/cancel；
  pump 稍后跳过（`design.md:845-848,938-940`）。
- 当前项继续发送；当前项成功后 pump 跳过已 settle 的 queued 项；后续项继续。
- **不会因为一个排队项超时关闭健康连接。**

### 4.3 Double-damage / 旧 pump / 测试

- `damageConnection` 幂等：只有 currentSession 存在且未 stopped/terminal 时执行第一次；
  首次先清 currentSession，重复调用直接返回；只 close 一次、generation 只加一次、
  只调度一个 reconnect timer（`design.md:843-844,947-952`）。
- 旧 pump：捕获 `pumpGeneration`；generation 变后退出；`finally` 只在
  `pumpGeneration === generation` 时清 `pumping`/启动下一轮
  （`design.md:871-882`）。
- 测试计划明确覆盖（`design.md:1102`）：
  - 当前项超时：A false、`session.close`、queue 全 false、generation 只加一次、
    B 不在旧 socket 发送、重连后新消息走新 session；
  - 排队项超时：B false、**不 close**、A 继续、pump 跳过 B；
  - double-damage：只 close 一次、generation 只加一次、只一个 reconnect timer；
  - 旧 pump 迟到：旧 `sendText` resolve 后不再发新段、不覆盖新 pump；
  - R3/R4：成功后 timer 不再 damage、stop 显式 cancel。
- `FakeScheduler` + `debugState()` 提供确定性，不依赖真实时间
  （`design.md:1078-1080`）。

### 4.4 跨重连的迟到到达

设计明确：A 可能部分/迟到送达，且重连后新 session 上的消息不再保证与 A 的先后
（`design.md:953-956`）。这是 Baileys 无 cancel 的失败路径 UB，合同允许 false/部分
送达；**同一旧 socket 上不会让成功消息插到 A 前面**，这是能保证的边界。可接受。

**结论：B3 CLOSED。** 无剩余 blocking。

## 5. R1–R7 落地核对

| ID | 设计要求 | 设计位置 | 测试 | 结论 |
|---|---|---|---|---|
| R1 | `onOpen`/`onMessage`/`onClose` 身份守卫 | `design.md:475-484,506-507,871-876` | `runtime-lifecycle` 旧 session open/message/close 被丢弃（`:1100`） | **LANDED** |
| R2 | `damageConnection` 幂等 | `design.md:843-844,947-952` | double-damage 只 close 一次/一个 timer（`:1102`） | **LANDED** |
| R3 | 成功后先 clear timer 再 settle | `design.md:883-885` | 推进 timer 不再 damage（`:1102`） | **LANDED** |
| R4 | stop 显式 reject cancel | `design.md:549-550,886-887` | stop cancel 在途 send（`:1102`） | **LANDED** |
| R5 | fatal 立即 failPending | `design.md:508-510` | fatal 在途/排队同步 false（`:1100`） | **LANDED**（顺序细节见 R9/NB2） |
| R6 | close 抛错仍 backoff | `design.md:535-536,841-842` | close 抛错仍安排 backoff（`:1100`） | **LANDED** |
| R7 | 旧 pump 不覆盖新 pump | `design.md:871-882` | 旧 pump 迟到测试（`:1102`） | **LANDED** |

### 5.1 新增非阻塞竞态

| ID | 风险 | 建议 |
|---|---|---|
| R8 | `damageConnection` 的 `close` 是异步的，`finally scheduleReconnect()` 可能发生在 `stop` 之后（或新 session 已建立之后）；`stop` 清 timer 只能清已经存在的 timer | `scheduleReconnect` 必须检查 `stopped`/`terminal`/`currentSession`/generation，且不要覆盖已有 timer；补测试“damage close 未完成时 stop，close finally 后不得再调度/建连” |
| R9 | fatal 的顺序写的是“先 failPendingSends，再关闭/记日志”；如果 `ready/terminal` 在这之后才置，理论上 core 收到 false 后同步/微任务调 `send` 的失败气泡可能看到 ready=true | 明确 fatal 第一步就置 `ready=false`/`terminal=true`，再 `failPendingSends`；或者至少保证同一同步块内完成，并补测试 fatal 后 `send` 立即 false |

两者都不改变 B3 的实现；建议在实现时直接按 R8/R9 写，避免留下窗口。

## 6. 依赖方案 C：已采纳

### 6.1 设计现在怎么做

`design.md:1158-1189`：

- `@whiskeysockets/baileys@7.0.0-rc14` **不写入** `dependencies`/`optionalDependencies`；
- README 手动安装：
  `npm install @whiskeysockets/baileys@7.0.0-rc14`；
- `start` 缺 SDK 错误含精确安装命令（`design.md:975,1169-1170`）；
- GPL-3.0 `libsignal`、native `sharp`/`whatsapp-rust-bridge`、install script、
  rc 版本风险全部写入 README（`design.md:1171-1189,1209-1213`）；
- lead 只注册 backend，不改 `package.json` 依赖段（`design.md:1145-1156`）。

### 6.2 结论

- **方案 C 已闭环**：默认 `npm install` 不再拉入 Baileys 的 GPL/native/install script；
  只有明确安装的用户承担风险。
- **optional 不消除 GPL/native**：设计已明确写“optional 只隔离安装失败、不减少体积/
  native、不消除 GPL”；这符合复审建议。
- **C 不等于许可自动合规**：用户运行 WhatsApp backend 仍会链接 GPL 代码；发布方仍需
  接受/记录 `libsignal` GPL-3.0 结论；设计已写（`design.md:1188-1189`）。

### 6.3 非阻塞文档修正

- **安装命令加 `--no-save`（以及必要时 `--no-package-lock`）**：
  `npm install <pkg>` 在 npm 5+ 默认会写入 `package.json` 的 dependencies；设计的目标
  是“不写入 package.json”。建议 README 用
  `npm install --no-save @whiskeysockets/baileys@7.0.0-rc14`
  （若仓库有 lockfile，再加 `--no-package-lock`），并说明这是用户本地手动安装，
  不是 dsh-imi 包依赖。
- **安装位置**：README 要写清“在 dsh-imi 源码目录或已安装包的根目录执行”，并说明
  动态 import 从该位置解析；否则用户可能在错误的 cwd 安装。
- **文档分发**：`files` 不含 backend docs，手动安装命令最好也出现在根 `README.md`
  （`files` 包含根 README），或把 `backends/whatsapp/docs` 纳入分发；否则 npm 用户
  看不到 `backends/whatsapp/docs/README.md` 的 C 说明。
- 这些是 README/打包细节，不影响设计 APPROVED。

## 7. 剩余 nonBlocking 清单

| ID | 项 | 建议 |
|---|---|---|
| NB1 | R8：damage close 的 `finally scheduleReconnect` 在 stop 后仍可能调度 | `scheduleReconnect` 检查 stopped/terminal/currentSession/generation；补 stop-during-close 测试 |
| NB2 | R9：fatal 的 ready/terminal 与 failPending 顺序 | 先置非 ready/terminal，再 fail；补 fatal 后 send 立即 false |
| NB3 | C 安装命令默认会写 package.json | README 用 `--no-save`（必要时 `--no-package-lock`）并写清安装位置 |
| NB4 | backend docs 不随包分发 | 手动安装命令同步写进根 README，或调整 `files` |
| NB5 | `allowlist` 覆盖群的产品语义 | lead 确认“群审批全群可见、多个白名单成员可批准”；不接受则首版只做私聊 allowlist |
| NB6 | 真机验收 | 按 `design.md:1123-1141`；重点 self-chat 回声、PN/LID mention、`@<数字>` 剥离、401/重连、>4000、超时关连接 |
| NB7 | 实现后跑测试 | `node --test backends/whatsapp/tests/*.test.mjs`；当前无 `src`/`tests`，设计测试计划尚未执行 |
| NB8 | `sendTimeoutMs` 含排队预算 | 当前项可能因排队而超时并关闭连接；接受但 README 说明，后续再考虑拆分预算 |

## 8. 逐项检查（修订后）

| 检查点 | 结论 | 说明 |
|---|---|---|
| 三个合同导出 / logger / 零 DSH import | PASS | 设计 §3.2 |
| `start` 立即返回、不阻塞 apply | PASS | B1；`design.md:408-432` |
| auth 缺失 import 前 fail-fast | PASS | `design.md:422-424` |
| start 失败清理（核心不调 stop） | PASS | `design.md:433-444` |
| 401/405/440/QR 后台 fatal、不重连 | PASS | `design.md:490-511` |
| 网络非 fatal 断开退避重连 | PASS | `design.md:518-541` |
| `allowedUsers` 配置期硬规则 | PASS | B2；`design.md:115-127` |
| 群 allowlist 安全边界/文档 | PASS（产品确认） | 群必须 @、非白名单拒绝、warn/README；NB5 |
| 入站 self-chat/群 @/过滤/引用/回声/去重 | PASS | 设计 §5 |
| `@` 剥离边界 | PASS | `design.md:689-700` |
| 出站 4000 分段/先登记 messageId | PASS | 设计 §7.3/§7.4 |
| 发送顺序正常路径 | PASS | FIFO + generation |
| B3 当前项超时 | PASS | wasCurrent→damage→settle；`design.md:832-850,933-952` |
| B3 排队项超时 | PASS | 只 settle/cancel，不 close；`:845-848,938-940` |
| B3 double-damage/旧 pump | PASS（设计测试计划） | `design.md:1102` |
| R1–R7 | PASS | 见 §5 |
| stop 幂等/失败队列/不 logout | PASS | 设计 §4.5 |
| 错误/安全/日志脱敏 | PASS | 设计 §8 |
| 测试离线、不装 SDK | PASS（计划） | 设计 §9；当前无 tests 可跑 |
| 依赖方案 C | PASS | 设计 §10.2；NB3/NB4 文档细节 |
| 过度设计 | PASS | 无重放/恢复/多连接池；B3 状态机必要 |

## 9. Lead 集成决策清单

1. **依赖**：按设计 C，不修改 `package.json` 依赖段；README 手动安装说明用
   `--no-save`（必要时 `--no-package-lock`）。
2. **许可**：记录 `libsignal@6.0.0` GPL-3.0 结论；C 只隔离默认安装，不等于许可自动合规。
3. **注册**：`src/backends.mjs` 加 `whatsapp`（`design.md:1145-1156`）。
4. **文档**：根 README、`docs/README.md`、`docs/requirements/commands-and-config.md`
   补 `whatsapp`；手动安装命令/位置/GPL/native 风险写进根 README 或分发的 docs。
5. **产品确认**：`allowlist` 覆盖群是否接受（NB5）。
6. **真机验收**：按 `design.md:1123-1141`。
7. **测试**：实现后跑 `node --test backends/whatsapp/tests/*.test.mjs`，重点 B3/R1–R7。

## 10. 复审清单

- [x] B3：`wasCurrent` 先捕获，damage 先于 settle；排队项只 settle，不 close。
- [x] B3 测试：当前项/排队项/double-damage/旧 pump 已写进 `runtime-send.test.mjs` 计划。
- [x] R1–R7：设计与测试计划均已落地。
- [x] 依赖 C：不写 package.json，README 手动安装，GPL/native 文档化。
- [ ] NB1 R8：`scheduleReconnect` 的 stop/generation 守卫 + 测试（非阻塞）。
- [ ] NB2 R9：fatal 先置 non-ready/terminal 再 fail（非阻塞）。
- [ ] NB3/NB4：README 安装命令 `--no-save`、安装位置、文档分发（非阻塞）。
- [ ] NB5：allowlist 群覆盖产品确认（非阻塞）。
- [ ] NB7：实现后跑离线测试（当前无代码，设计层面完成）。

## 11. 证据索引

| 文件:行 | 内容 |
|---|---|
| `design.md:408-444` | start 立即返回/失败清理 |
| `design.md:472-488` | open 回调/无 ready Promise |
| `design.md:490-541` | fatal/非 fatal/退避 |
| `design.md:115-127` | allowedUsers 配置期硬规则 |
| `design.md:832-850` | B3 wasCurrent→damage→settle |
| `design.md:933-952` | B3 失败路径/幂等 |
| `design.md:871-882` | generation/旧 pump |
| `design.md:883-885` | R3 成功 timer |
| `design.md:549-550,886-887` | R4 stop cancel |
| `design.md:508-510` | R5 fatal failPending |
| `design.md:535-536,841-842` | R6 close 失败 backoff |
| `design.md:1078-1080,1100-1102` | FakeScheduler/debugState/测试计划 |
| `design.md:1145-1189` | 依赖 C/README/GPL |
| `design.md:1209-1213` | README 手动安装/GPL/native |
| `docs/design/backend-contract.md:42,44,275` | start 不阻塞 apply |
| `docs/design/backend-contract.md:59-67` | FIFO/有限返回 |
| `src/lifecycle.mjs:154-165,207-219` | start 失败不调 stop；apply await start |
| `dsh-im/package.json:130` | Baileys rc14 |
| `dsh-im/package-lock.json:1477-1515,2426-2431,3122-3129` | install script/libsignal GPL/sharp peer |
| `dsh-im/src/channels/whatsapp/whatsapp-runtime.mjs:527-550` | sendMessage 无 cancel |
| `dsh-im/src/channels/whatsapp/whatsapp-runtime.mjs:327-345,371-385` | 群 fromMe、private-allowlist 参考 |

---

**最终意见：APPROVED（设计层面）。** B1/B2/B3 已闭环，R1–R7 已落地，依赖方案 C 已采纳。
剩余 R8/R9、C 安装命令 `--no-save`、安装位置/文档分发、allowlist 群产品确认都是
非阻塞项；实现后跑设计中的离线测试即可。没有剩余 blocking。
