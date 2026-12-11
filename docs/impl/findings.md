# 实现过程中的发现（设计不周 / 超预期困难 / 偏差记录）

> 只记录设计/初期评估失误导致的重大返工、不符合预期、无法实现或工作量膨胀；
> 已并入 design/impl 基线或各 backend 文档的偏差、已修复的问题、逐日过程记录不进入本文件。
> 格式：日期 · 模块 · 问题 · 决定。评审归档由 lead 负责。

## 设计/实现失误（造成返工）

- 2026-12-11 · M4→M5 事件化 · **waterfall 请求监听漏改，用户可见越序**：M4 事件化只覆盖 machine.wire 的 host 监听，遗漏 interactions 的 `approval/request`、`user-questions/request` 两个 waterfall 监听——它们在监听栈内直接投递提示，违反「listener 只入队」纪律，提示气泡会越过队列中未消费的输出块先发出。由用户质疑发现；修复为 `PromoteInteraction` 标记 + 回归测试，基线（design/output-flow §6）同步更新。教训：入队化改造必须枚举全部监听注册点，事件源清单 ≠ machine.wire 的清单。
- 2026-12-12 · Wave 3 TS · **`?.` 可选链破坏行为等价（已修）**：`agent.steer/followup` 一度声明为可选方法，`?.` 把「方法缺失 → TypeError → catch → 投递失败提示」静默变成「跳过＝视为投递成功」；已改回必选 + 直调。教训：类型层的可选链/默认值是行为变更，行为等价的 TS 迁移中禁用。

## 环境与验证缺口（接手须知）

- 2026-12-11 · 接手环境 · node_modules/dist 不随仓库分发；`NODE_ENV=production` 下 `npm install` 会静默省略 devDependencies（typescript），需 `npm install --include=dev` 才能 build/test。全量基线：`npm test` 1793 / 1792 / 1（/set-window-here 波次收口）。
- 2026-12-11 · l4 · 真实链路依赖真实 DSH 环境：TS 波次曾 25/25 绿（ts-migration §7）；/set-window-here 波次改动 manual 后未复跑（当时缺环境），属验证债务。
