# 实现过程中的发现（设计不周 / 超预期困难 / 偏差记录）

> 只记录设计/初期评估失误导致的重大返工、不符合预期、无法实现或工作量膨胀；
> 已并入 design/impl 基线或各 backend 文档的偏差、已修复的问题、逐日过程记录不进入本文件。
> 格式：日期 · 模块 · 问题 · 决定。评审归档由 lead 负责。

## 设计/实现失误（造成返工）

- 2026-12-11 · M4→M5 事件化 · **waterfall 请求监听漏改，用户可见越序**：M4 事件化只覆盖 machine.wire 的 host 监听，遗漏 interactions 的 `approval/request`、`user-questions/request` 两个 waterfall 监听——它们在监听栈内直接投递提示，违反「listener 只入队」纪律，提示气泡会越过队列中未消费的输出块先发出。由用户质疑发现；修复为 `PromoteInteraction` 标记 + 回归测试，基线（design/output-flow §6）同步更新。教训：入队化改造必须枚举全部监听注册点，事件源清单 ≠ machine.wire 的清单。
- 2026-12-12 · Wave 3 TS · **`?.` 可选链破坏行为等价（已修）**：`agent.steer/followup` 一度声明为可选方法，`?.` 把「方法缺失 → TypeError → catch → 投递失败提示」静默变成「跳过＝视为投递成功」；已改回必选 + 直调。教训：类型层的可选链/默认值是行为变更，行为等价的 TS 迁移中禁用。

## 环境与验证缺口（接手须知）

- 2026-12-11 · 接手环境 · node_modules/dist 不随仓库分发；`NODE_ENV=production` 下 `npm install` 会静默省略 devDependencies（typescript），需 `npm install --include=dev` 才能 build/test。全量基线：`npm test` 1793 / 1792 / 1（/set-window-here 波次收口）。
- 2026-12-11 · TS 波次后验 · README 源码安装流程缺 `npm run build` 步骤（setup-profile/dsh 加载 dist 入口，fresh clone 不构建即失败）——已补快速开始段；系统 tsc（/usr/bin/tsc 6.0.3）对本仓 `--noEmit` 实测通过，但工具链锚点仍是本地 devDep typescript@5.9。
- 2026-12-11 · l4 · 真实链路依赖真实 DSH 环境：TS 波次曾 25/25 绿（ts-migration §7）；/set-window-here 波次改动 manual 后未复跑（当时缺环境），属验证债务。
- 2026-12-13 · 接手环境 · **DSH 升级到 0.3.0-rc.1 后默认配置建不了会话**：`src/presets/definitions.ts` 是从 0.2.2-rc.5 生成的静态数据，其中 `standard`/`ptc` 引用的 `@deepseek-ai/dsh-tool-office`、`@deepseek-ai/dsh-tool-executor-ptc` 在新版安装里已不存在。宿主 roster 报这两个 preset `broken: ... never started`，`mount` 抛错，`ctx.agents.create` 被拒绝，首条消息只回 `[INFO] 消息已丢弃。`；`minimal`/`cordis` 不受影响。按文件头注释重跑 `node scripts/sync-presets.mjs && npm run build` 即可（新版另有 `chat` preset，不在脚本名单内）。修复前 L4 带回合的用例全部失败，属验证债务。
- 2026-12-13 · 接手环境 · **上一条已对齐**：重跑 `node scripts/sync-presets.mjs && npm run build`（名册仍四个——dsh-tui 0.21.2 的 `UPSTREAM_PRESET_IDS` 不含 `chat`），`ctx.sessionProjections.snapshot()`（已 `@deprecated`）切到 `getProjections()`（`host.ts` / `machine.ts` + 3 个测试 fake）。全量基线更新为 `npm test` **1842 / 1841 / 1 skip**，`npm run test:l4` **118 / 118**（真实 DSH 0.3.0-rc.1 进程内；/set-window-here 波次的验证债务一并清掉）。preset 实现来源（dsh-tui `bundled-presets.ts` / `preset-patch.ts` / `switchPreset` 的逐函数移植）记录在 `docs/research/dsh-tui-presets.md`。
- 2026-12-14 · presets · **静态声明数据是设计失误（造成 0.2.2-rc.5 兼容断裂 + 升级返工类事故）**：离线生成的 `definitions.ts` 与特定 DSH 版本绑定（正向升级栽过一次，降级到 0.2.2-rc.5 又栽一次，症状同为「首条消息丢弃」）。改为 dsh-tui 方案：启动时从宿主安装读 `dsh-web-app/presets/<id>.patch.yml`（`yaml` 转为运行时依赖；`__jsExpr` 不求值；注册锚 = yml 路径），删除 `definitions.ts` / `sync-presets.mjs` / `pinSkillsDir`（附带修掉 `resolveSkillsDir` 用 `process.argv[1]` 在真实 CLI 符号链接下静默失效的潜伏问题）。**评审硬伤修正**：安装定位必须以 `profileContext.installAnchor` 为第一锚点——插件经 `dsh plugin add` 装进 profile 树（profile pnpm 无 dsh-web-app）、宿主不向插件注入 `DSH_INSTALL_DIR`、loader baseUrl 全是 profile 目录，原三链在真实部署下全部落空；锚点序：profileContext → `DSH_INSTALL_DIR` → 插件 baseUrl → loader 行。`sessionProjections` 消费改 feature-detect（`getProjections` 优先、方法调用保 `this`；0.2.2-rc.5 仅有 `snapshot`），测试 fake 对齐 0.2.2-rc.5 形状。行为差异拍板：宿主有 registry 但 resolve 不到声明时 roster 空、建会话失败——与旧静态数据在缺包宿主上 broken 同症状，可接受；不做「roster 空 → 视为不可用 → 建裸会话」增强。
