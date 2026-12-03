# dsh-imi 文档

> 文档只描述当前设计和最终行为，不记录废弃方案。
> 当前迁移进度和实现 TODO 在仓库根 [AGENTS.md](../AGENTS.md)，不写在文档里。

## 怎么读

1. 先看 [需求](requirements/README.md)：用户能看到的行为、命令、输出格式。
2. 再看 [设计](design/README.md)：模块边界、接口、数据结构、工具渲染。
3. 输出/状态这类跨需求/设计的运行时行为看 [behavior](behavior/README.md)。
4. 需要理解 DSH/dsh-tui 为什么这么设计，再看 [研究](research/README.md)。
5. fake-tui 的本地服务和协议见 [backends/fake-tui/docs](../backends/fake-tui/docs/README.md)。

## 目录

```text
docs/
├─ README.md                 本索引
├─ requirements/             对外需求
│  ├─ window-and-sessions.md
│  ├─ messages-and-output.md
│  ├─ tools-and-rendering.md
│  └─ commands-and-config.md
├─ design/                   内部设计
│  ├─ architecture.md
│  ├─ backend-contract.md
│  ├─ core.md
│  ├─ data-structures.md
│  ├─ tool-rendering.md
│  └─ open-questions.md
├─ behavior/                 跨需求/设计行为
│  ├─ output-flow.md
│  └─ status-footer.md
└─ research/                 DSH/dsh-tui 行为研究
   ├─ dsh-tui-window-prefs.md
   ├─ dsh-output-channels.md
   ├─ dsh-tui-thinking.md
   ├─ dsh-tui-tools.md
   ├─ dsh-metrics-status.md
   └─ evidence-index.md
```

## 分类原则

| 类型 | 放什么 | 不放什么 |
|---|---|---|
| requirements | 用户可见的窗口/输入/命令/配置入口 | 内部队列、事件名、数据结构 |
| design | 模块边界、接口、状态、算法、错误处理 | 迁移进度、历史方案、研究过程 |
| behavior | 跨需求/设计的完整块、FIFO、footer、指标、状态顺序 | 迁移进度、历史方案 |
| research | DSH/dsh-tui 的实测行为、代码证据 | dsh-imi 的最终取舍 |
| AGENTS.md | 当前目录迁移状态、实现 TODO、阻塞问题 | 长期设计说明 |
