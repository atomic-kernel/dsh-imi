# AGENTS.md — 进展与实现 TODO

> 只记仓库进展、迁移状态和实现 TODO；行为/设计以 `docs/requirements/`、`docs/design/`、`docs/research/` 为准，本文不复述。

## 方案设计、实现设计、编码原则

1. 设计架构尽可能简单、优雅、易实现，但本身逻辑闭环自洽；不做过度设计：不做过度抽象或者过度考虑兼容性和扩展性，如过度分层；鲁棒性、可靠性相关的额外功能尽可能不做，如重放、重连、恢复、重试、备份容灾等，可靠性由 dsh 核心和 backend 保证。
2. 异常场景处理尽可能简单、设计简约，不影响正常场景；只要求用户知道异常存在，不要求解释具体异常。
3. 在以上基础上遵循通用优秀设计原则：提取公共代码、SOLID、单一职责。

## 最终决策

- **按文档重写，不迁移旧实现**：旧 adapter、旧 apps、旧 protocol 只作行为参考；新代码按 `docs/` 重新实现。
- **最终布局**：核心在根 `src/`；每个 backend 独立在 `backends/<backend>/`（`src/`、`tests/`、`app/`、`docs/`、`login/`）；根 `tests/` 放核心/验收测试；`tools/fake-gateway/` 只作验收工具，不发布。
- **测试分层**：核心测试在根 `tests/`，backend 测试在 `backends/<backend>/tests/`；根 `npm test` 同时收集 tests、acceptance、backends、tools。
- **旧目录是临时的**：迁移完成即删除 `packages/dsh-imi/`、`apps/`、`packages/protocol/`、旧 `test/`、旧 `scripts/`、`profiles/bot/`；不长期保留兼容层。
- **profile 重做**：profile 由根 bundle patch + `scripts/setup-profile.mjs` 生成，不迁移旧 profile。
- **文档优先**：实现与 `docs/` 冲突时先改文档；文档是唯一实现基线。

## 当前进展

- 新实现已落地：
  - 核心：`src/{index,config,backends,port,lifecycle}.mjs`、`src/output/`、`src/window/`、`src/session/`、`src/input/`、`src/interactions/`、`src/presets/`。
  - Agent preset：官方 `standard/ptc/minimal/cordis` 静态名册（`src/presets/definitions.mjs`，由 `scripts/sync-presets.mjs` 从安装的 DSH 生成）；`/preset` 命令；`~/.dsh-imi/agent-preset.json`；profile 的 `@deepseek-harness-imi/dsh-imi/preset-patch` 行兼容 dsh-tui 同形配置。
  - 包名/行名：`@deepseek-harness-imi/dsh-imi`；导出 `./preset-patch`；bundle patch 挂 `agent-preset-registry`，并把 preset 拥有的 host row 置 disabled。
  - 测试：根 `tests/`（模块单测）、`tests/acceptance/`（需求验收 L1/L2/L3）、`tests/helpers/`。
  - fake-tui：`backends/fake-tui/{src,tests,app,docs}`，按 protocol.md 重写。
  - fake-gateway：`tools/fake-gateway/`，DeepSeek Messages SSE 模拟网关（16 场景，验收用，不发布）。
- 命令目录：`src/input/command-catalog.mjs` 导出 `COMMANDS`（20 个 `{name, usage?, description}`）；`commands.mjs` 启动校验 handlers，`texts.mjs` 用它生成 `/help`；供 backend 静态 import 做输入联想。
- 模块状态（均已完成开发 + 交叉审核 signoff）：output、presentation、foundation、session、presets、input、interactions、fake-tui、fake-gateway、telegram、feishu。
- 真实 IM backend（2026-12-07）：新增 `backends/qq`（QQ 开放平台 Bot，官方 SDK）与 `backends/wechat`（微信个人号 iLink，纯 HTTP）；各自含 `src/tests/docs/login`，注册在 `src/backends.mjs`；协议调研见各自 `docs/protocol.md`。
- 真实 IM backend（2026-12-08）：新增 `backends/telegram`（Bot API 长轮询，纯 fetch）与 `backends/feishu`（飞书企业自建应用，官方 Node SDK 长连接）；文本 + 引用 + 群 @ + topic/话题，各自含 `src/tests/docs/login`；注册在 `src/backends.mjs`；协议调研见各自 `docs/protocol.md`。
- 验收状态：
  - `tests/acceptance/*.test.mjs` L1/L2 绿；L3 real-chain 已实跑 PASS（真实 profile + fake-tui + fake-gateway，约 3.8–4.0s）。
  - 默认 `npm test`：837 pass / 1 skip（L3 opt-in）/ 0 fail（838 tests）。
  - 双 env 开启 L3 的 `npm test`：838 pass / 0 skip / 0 fail（L3 opt-in，已实跑）。
  - L3 额外覆盖：`/preset` 列表、preset-patch row 注入 standard（persona marker + `bash` 工具出现在真实模型请求）、`/compact` 由 preset 提供。
  - `import('./src/index.mjs')` 成功；真实 `dsh --profile` boot 已由 L3 覆盖。
  - 2026-12-08 输出格式改造后：核心+验收 703 tests（701 pass / 1 skip / 1 环境失败）；完整 `npm test` 873 tests（866 pass / 1 skip / 6 环境失败）。失败均为本机缺 `@tencent-connect/qqbot-nodejs` 与 `qrcode-terminal`，不为它改产品代码。
  - 2026-12-08 Telegram/飞书 backend 加入后：完整 `npm test` 1044 tests（1037 pass / 1 skip / 6 环境失败）；新增 backend 170 tests 全绿；6 个失败仍全部是 QQ/微信运行时依赖缺失。
- 输出格式（2026-12-08）：plain/markdown 双模式；`argsLineWidth`/`toolResultsLineWidth`/`textResultsLineWidth` 单行宽度、`separator`（仅 plain）、`markdown` 配置；A/E 共用思考+正文渲染，E 固定 `[WARNING：回合中断]`；bash 末尾状态行 + stdout/stderr 拆分 + `ceil(N/2)` 预算；read/write/edit 信封与 `meta.diffs`；错误统一 `[dsh错误：工具失败]`；N/K markdown 标签；核心生成的多行命令回复在 markdown 下段落化，宿主透传结果原样。
- 配置/打包：
  - 根 `package.json`：包名 `@deepseek-harness-imi/dsh-imi`，bundle + plugin、`exports["."]`/`"./preset-patch"`、`files` 含 `src`/`backends/*/src`/`backends/*/login`/`cordis.patch.yml`/`README.md`；依赖 `@tencent-connect/qqbot-nodejs`（QQ）、`qrcode-terminal`（微信登录二维码）与 `@larksuiteoapi/node-sdk`（飞书长连接）；test/setup-profile scripts。
  - 根 `cordis.patch.yml`：insert `agent-preset-registry` + `dsh-cordis-host-runner` + `@deepseek-harness-imi/dsh-imi`（最小默认 config）；preset 拥有的 host row 置 disabled；`tool-ask-user` 改由标准 preset 提供。
  - `scripts/setup-profile.mjs`：真实 CLI `dsh plugin --profile <name> add <path>`，完整 config，`--dry-run`/dump 自检。
- 旧目录已删除：`packages/dsh-imi/`、`apps/`、`packages/protocol/`、旧 `test/`、旧 `scripts/`、`profiles/bot/`。

## 当前目录

```text
src/                        核心（output/window/session/input/interactions/presets/foundation）
tests/                      模块单测 + acceptance/ + helpers/
backends/fake-tui/          backend src/tests/app/docs（重写）
backends/qq/                QQ 开放平台 Bot backend（src/tests/docs/login）
backends/wechat/            微信个人号 iLink backend（src/tests/docs/login）
backends/telegram/          Telegram Bot API backend（src/tests/docs/login）
backends/feishu/            飞书企业自建应用 backend（src/tests/docs/login）
tools/fake-gateway/         验收用模拟大模型网关（不发布）
docs/                       requirements / design / research
scripts/setup-profile.mjs   profile 生成
scripts/sync-presets.mjs    从安装的 DSH 生成官方 preset 名册
cordis.patch.yml            bundle patch
```

## 剩余 TODO

### P5 真实链路与验收

- [x] L3：真实 `dsh --profile` + fake-tui chat server/client + fake-gateway smoke；断言 `/preset`、`/help`、footer/idle、preset-patch 生效、preset 工具、`/compact`；隔离 `DSH_HOME`/凭据；已 PASS。
- [x] L3 opt-in 记录写进 `tests/acceptance/README.md`；默认 skip，不阻塞 `npm test`。
- [x] 汇总未验证项（真实跨进程写锁、TUI 交互手工、tool-ask-user waterfall 真实链路等）。

### 清理与收尾

- [x] 删除旧 `packages/dsh-imi/`、`apps/`、`packages/protocol/`、旧 `test/`、旧 `scripts/`、`profiles/bot/`；确认无 import 引用。
- [x] 更新根 README/AGENTS（当前目录、安装/启动命令、测试命令、限制）。
- [x] `npm pack --dry-run` 复验发布文件（66 files；含 `src`/`backends/*/src`/`backends/*/login`/patch；不含 tools/scripts/tests/docs/app）。
- [x] 最终 `npm test`（838 tests，837 pass / 1 skip；L3 开启时 838 pass）并记录结果。
- [x] `/preset` 与 preset-patch 功能：名册注册、会话 create/resume 挂载、窗口切换/锁定/持久化、dsh-tui 同形配置兼容、L3 实跑。
- [ ] QQ/微信/Telegram/飞书真实账号联调：QQ 开放平台 AppID/Secret + 沙箱/测试群；微信扫码/PIN/实名 + 真实 `getupdates`/`sendmessage`；Telegram BotFather token + 测试群/topic；飞书企业自建应用 + 长连接事件订阅 + 权限发布 + 测试群。验证各平台额度、引用、话题与失败路径。
- [x] Telegram/飞书 backend 实现与单测：文本、引用、群 @、topic/话题、分段/队列/限流、login 检查脚本、docs/login README；fake API/SDK 测试全绿。
- [x] `npm pack --dry-run` 复验新 backend 的发布文件（88 files；含 `backends/*/src`/`backends/*/login` 与依赖声明；docs/tests 仍不发布）。
- [x] 2026-12-07 交互修正：新增 `/models`（`llm.listProviders/listModels` 文本目录）；`/reasoning` 改名 `/effort`；effort 最终默认 `max`；`/new` 展开 `~/` 并递归创建目录；turn error 仍对用户固定为 `[错误] 当前回合失败。`，但把 `reason.error.message` 写入 logger 便于排查。
- [ ] 如需提交，由用户决定 commit/push；agent 不自行提交。

## 已知限制/接受项

- L3 默认 skip，真实链路需 `DSH_IMI_REAL_CHAIN=1 DSH_IMI_REAL_CHAIN_READY=1`；普通 `npm test` 不跑 L3。
- TUI main 接线只做 pty 手工 smoke（依赖 TTY），不纳入 `node --test`。
- fake-tui 无附件/系统消息，相关过滤为防御性；重复 `message.new` 不去重；`sendDeadline` 是软上界。
- `/compact` busy 时宿主英文文本原样显示；skill 目录故障降级普通文本；纯空白输入忽略。
- `/goal` 在 ensureSession await 期间 interaction 变 active 属已接受窄竞态。
- 用户侧 running/idle 是计数/验收模型，core 不维护 count。
- preset 只注册官方四个 id，不含 dsh-tui 的 `liangshen`；已开始的会话不能原地切换。
- preset 定义是 DSH 版本的静态快照；升级 DSH 后运行 `node scripts/sync-presets.mjs` 重新生成。
- preset-patch 只替换 preset 声明内的 row config；host row 用普通 profile patch。
- 包名改为 `@deepseek-harness-imi/dsh-imi` 后，旧 profile 需重新 `dsh plugin add`/重建；setup-profile 只迁移旧 `name: dsh-imi` 行。
- QQ/微信/Telegram/飞书只做文本且只支持单账号；QQ 摘要/被动额度、微信 10 条/context_token 与主动发送失活、Telegram 群限流、飞书 5 条/秒/chat 与权限/长连接都是平台限制，未做真机验证。
- Telegram/飞书首版不渲染 Markdown（纯文本），不做审批/问卷按钮卡片；飞书引用需要 `im:message:readonly`，群消息读取可能还需 `im:message.group_msg`，缺失时引用降级为正文。
- 飞书 SDK 版本 pin 在 `1.73.0`；长连接 stop/重连/3 秒 ack 需要真实应用联调。Telegram 未内建代理支持，长轮询与发送共用原生 fetch。
- QQ `outboundQuote: last-input` 首版与 `none` 相同（被动回复始终带 msg_id，未加 messageReference）；微信首版只允许 `outboundQuote: none`。
- 微信登录需要扫码/PIN/可能实名；`binded_redirect` 在本机已有有效凭据时沿用旧凭据，否则报错。
- 输出格式已知限制：`[stderr]`/状态行按文本约定识别，内容本身出现同样行可能拆错或被隐藏；stdout 的 `[output truncated; ...]` 在 `[stderr]` 之前，可能留在正文并占预算；write 新建时 `meta.diffs` 为空，不显示 `+` 行；diff 只显示非空行，单个空 context 行会丢失；奇数 `maxResultLines` 两路都向上取整，最多 `2*ceil(N/2)` 行；markdown 下审批/问卷提示仍单换行。
