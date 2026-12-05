# AGENTS.md — 进展与实现 TODO

> 只记仓库进展、迁移状态和实现 TODO；行为/设计以 `docs/requirements/`、`docs/design/`、`docs/research/` 为准，本文不复述。

## 最终决策

- **按文档重写，不迁移旧实现**：旧 adapter、旧 apps、旧 protocol 只作行为参考；新代码按 `docs/` 重新实现。
- **最终布局**：核心在根 `src/`；每个 backend 独立在 `backends/<backend>/`，包含 `src/`、`tests/`、`app/`（如需）和 `docs/`；根 `tests/` 只放后端无关测试。
- **测试分层**：核心测试在根 `tests/`，backend 测试在 `backends/<backend>/tests/`；不保留旧 `test/` 结构。
- **旧目录是临时的**：迁移完成即删除 `packages/dsh-imi/`、`apps/`、`packages/protocol/`、旧 `test/`、旧 `scripts/`、旧 `profiles/bot/`；不长期保留兼容层。
- **profile 重做**：profile 模板与生成脚本按新布局重做，不迁移旧 profile 目录。
- **文档优先**：实现与 `docs/` 冲突时先改文档；文档是唯一实现基线。

## 当前进展

- 文档已按 `requirements` / `design` / `research` 整理完毕，可作为实现基线；文档职责边界见 `docs/requirements/README.md`。
- 代码尚未按新设计实现。旧代码仍在原位置，只作迁移参考：
  - `packages/dsh-imi/src/`（含旧 adapter）
  - `apps/chat-server/`、`apps/chat-tui/`
  - `packages/protocol/`
  - `test/`
  - `scripts/`
  - `profiles/bot/`
- 配置文件内容已按 backend 短名更新，但位置未迁移：
  - `packages/dsh-imi/cordis.patch.yml`
  - `profiles/bot/cordis.patch.yml`
- `docs/behavior/` 已删除；`packages/dsh-imi/README.md` 只是指向 `docs/requirements/README.md` 的短桩。

## 目标目录

```text
backends/
  fake-tui/
    docs/
    src/
    tests/
    app/
  <其它 backend>/
docs/
src/
tests/
AGENTS.md
```

## TODO

### 目录迁移

- [ ] 核心代码 `packages/dsh-imi/src/` → `src/`，更新所有 import。
- [ ] fake-tui backend `adapters/` → `backends/fake-tui/src/`。
- [ ] fake-tui 协议 `packages/protocol/` → `backends/fake-tui/src/protocol/`，更新 server/TUI/backend import。
- [ ] fake chat server/TUI `apps/` → `backends/fake-tui/app/`；seed-demo / probe-chat 脚本同迁。
- [ ] 测试拆分：核心 → `tests/`，fake-tui → `backends/fake-tui/tests/`。
- [ ] 重做 profile 模板与 `setup-bot-profile` 脚本。
- [ ] 更新根 `package.json`（脚本、`files`、`exports`、profile 路径）。
- [ ] 删除旧目录与旧 `packages/dsh-imi/README.md` 短桩。

### 实现

- [ ] 核心：按 `docs/requirements/` 实现窗口/会话、输入/插话/`/esc`、审批/问卷、命令/偏好。
- [ ] backend 装配：按 `docs/design/backend-contract.md` 实现 backend 加载、start/stop/send 生命周期与发送链。
- [ ] 输出状态机：按 `docs/design/output-flow.md` 实现完整块、FIFO、临时零间隔、目标 A、发送链、reset。
- [ ] 渲染与状态：按 `docs/requirements/status-footer.md`、`tools-and-rendering.md` 实现 render、footer、tps/ttft/ctx。
- [ ] fake-tui：按 `backends/fake-tui/docs/` 实现 backend、fake server/TUI、协议。
- [ ] 配置与命令：按 `docs/requirements/commands-and-config.md` 实现配置键、默认值、命令回复。

### 测试与验证

- [ ] 核心测试与 fake-tui 测试分开。
- [ ] 覆盖 `docs/requirements/` 的验收场景与 `docs/design/output-flow.md` §10 的验证清单。
- [ ] 跑 `npm test`，记录验证结果。
