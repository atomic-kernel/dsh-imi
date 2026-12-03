# AGENTS.md — 当前进展与实现 TODO

> 本文件只记录仓库当前进展、迁移状态和实现 TODO，不写长期设计。
> 设计以 `docs/design/` 为准，需求以 `docs/requirements/` 为准，研究以 `docs/research/` 为准。

## 当前状态

- 文档已按新结构迁移：
  - `docs/requirements/`：窗口/会话、消息/输入、工具/渲染、命令/配置。
  - `docs/design/`：架构、backend 合同、核心、数据结构、工具渲染、未决问题。
  - `docs/behavior/`：完整块/输出流控、状态/底栏。
  - `docs/research/`：DSH/dsh-tui 窗口、输出通道、思考、工具、指标/状态研究。
  - `backends/fake-tui/docs/`：fake-tui README 与协议。
- 代码尚未迁移，仍在旧位置：
  - `packages/dsh-imi/src/`（仍含旧 adapter）
  - `apps/chat-server/`、`apps/chat-tui/`
  - `packages/protocol/`
  - `test/`
  - `scripts/`
  - `profiles/bot/`
- 配置文件已按 backend 短名更新内容，但位置未迁移：
  - `packages/dsh-imi/cordis.patch.yml`
  - `profiles/bot/cordis.patch.yml`
- 旧 `packages/dsh-imi/README.md` 只是指向 `docs/design/core.md` 的短桩。

## 目标目录

```text
backends/
  fake-tui/
    docs/
    src/
    tests/
    app/
  <其它 backend>/
docs/                 # 后端无关文档
src/                  # 核心代码
tests/                # 后端无关测试
AGENTS.md
```

## 目录迁移 TODO

- [ ] 把核心代码从 `packages/dsh-imi/src/` 迁到根 `src/`，更新所有 import。
- [ ] 把 fake-tui backend 实现从 `packages/dsh-imi/src/adapters/` 迁到 `backends/fake-tui/src/`。
- [ ] 把 fake-tui 协议从 `packages/protocol/` 迁到 `backends/fake-tui/src/protocol/`，更新 server/TUI/backend import。
- [ ] 把 fake chat server/TUI 从 `apps/` 迁到 `backends/fake-tui/app/`。
- [ ] 把 fake-tui 脚本（seed-demo / probe-chat）迁到 `backends/fake-tui/app/scripts/`。
- [ ] 拆分测试：核心测试到根 `tests/`，fake-tui 测试到 `backends/fake-tui/tests/`。
- [ ] 迁移/重做 profile 模板与 `setup-bot-profile` 脚本。
- [ ] 更新根 `package.json`、脚本路径、profile 路径、`files`/`exports`。
- [ ] 迁移 `scripts/setup-bot-profile.mjs` 到新的 profile 生成流程。
- [ ] 清理旧 `profiles/bot/` 与旧 package 根 README 短桩（迁移完成后）。

## 代码重写 TODO

- [ ] 删除 adapter/ChannelAdapter；按 `docs/design/backend-contract.md` 实现 backend 选择与生命周期。
- [ ] 实现窗口/会话：启动无会话、第一条非命令消息建会话、`/new [路径]` 延迟创建、`/resume` 会话覆盖、`/stop` 只停任务。
- [ ] 实现共享偏好 `~/.dsh-imi`、`/new` 重读、`/resume` 不回写、cwd git root。
- [ ] 实现 `assistant/message` 完整块渲染（多个 reasoning/text block 同泡；`assistant/attempt`）。
- [ ] 实现工具 0.5s 窗口：快结果合并、慢结果后发、`toolSettleDelayMs`。
- [ ] 实现 output-interval FIFO：0 立即、定时合并、用户消息 one-shot、turn/end flush。
- [ ] 实现工具渲染：bash/read/write/edit/问卷/子 agent + 通用 fallback；bash stdout/stderr、状态行、行数/截断。
- [ ] 实现 `/show-tools`、`/show-tools-result`、`/show-thinking`、`/output-interval`。
- [ ] 实现状态缓存、`[状态变更]` 气泡、footer 串行发送、最后 footer 顺序保证。
- [ ] 实现 tps/ttft/ctx 计算与底栏（需 `step/start`、`turn/end`、usage、stream、contextWindow）。
- [ ] 全量工具显示：所有调用/结果都显示，不再提供“只看进度”的开关。
- [ ] 更新 fake-tui backend/app/protocol 的路径和引用。
- [ ] 重写测试：核心/fake-tui 分开；覆盖 FIFO、0.5s、状态顺序、工具格式、指标。
- [ ] 跑 `npm test` 并更新验证记录。

## 未决问题

实现前统一确认，详见 `docs/design/open-questions.md`：

- bash stdout/stderr 是否分离。
- 0.5s 窗口粒度、快慢结果排序。
- `/show-*` 默认值/过滤语义/持久化。
- 文件工具、问卷、子 agent 的精确格式。
- tps/ttft 的 step/turn 粒度和 footer 取值。
- YAML 键名与默认值。

## 变更记录

- 2026-12-03：文档拆分为 requirements/design/research；补 AGENTS 迁移与重写 TODO。
