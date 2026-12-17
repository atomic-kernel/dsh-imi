# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** — turn a chat-app window into the control surface for DSH.

[简体中文](README.md) · **English**

[![npm](https://img.shields.io/npm/v/@deepseek-harness-imi/dsh-imi.svg)](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)
[![Status](https://img.shields.io/badge/status-early%20preview-orange.svg)](#status)

**Core philosophy — interface only, no capabilities of its own:** the `i` in `dsh-imi` means the same thing as the `i` in cli / tui / gui.

It is positioned exactly like [dsh-web](https://github.com/deepseek-ai/deepseek-harness) / [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) / [dsh-desktop](https://github.com/deepseek-ai/deepseek-harness) / [dsh-go](https://github.com/ccch1mneyyy/dsh-go): a **complete, uncrippled, nothing-added** user interface for DSH. The only difference from those apps: this interface lives inside a chat app (IM).

> In one sentence: **the way you work in [dsh-web](https://github.com/deepseek-ai/deepseek-harness) / [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) / [dsh-desktop](https://github.com/deepseek-ai/deepseek-harness) / [dsh-go](https://github.com/ccch1mneyyy/dsh-go) is the way you work in WeChat / Feishu / QQ / etc.**

[Features and Comparison](#features-and-comparison) · [Quick Start](#quick-start) · [Usage](#usage) · [Configuration](#configuration)

## Features and Comparison

### Core features

- **Full-fidelity output**: every tool call and result, thinking, sub-agent conclusions, compaction summaries, async notifications, and status metrics (the `ctx · state · tps · ttft` footer) land in the chat window.
- **Full control surface**: session management, presets, permissions, goals, plans, reasoning depth, questionnaires, approvals, manual compaction, model switching, steering, interruption.
- **No memory, no persona**: only DSH core capabilities — nothing added.
- **No extra admin panel**: all of the above happens inside the IM app.

Coming from [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI): nearly seamless ([preset-patch migration](#migrating-from-dsh-tui)). Coming from [dsh-web](https://github.com/deepseek-ai/deepseek-harness) / [dsh-desktop](https://github.com/deepseek-ai/deepseek-harness) / [dsh-go](https://github.com/ccch1mneyyy/dsh-go): minimal learning curve.

### Comparison matrix

Legend: **✓** supported (including features that ship off by default) · **◐** partial (some channels only / partially implemented) · **—** not mentioned in the docs (not the same as unsupported) · **TODO** not supported yet (planned) · **✗** not provided. The first 6 columns are **output** capabilities; the last 16 are **control**.

| Type | Project | All tools | Thinking | Sub-agents | Compaction summary | Async notices | Status metrics | Session create | Session load | Rewind | Fork | Preset | Permission | Goal | Plan | Reasoning depth | Questionnaire | Approval | Steer | Interrupt | Manual compact | Model switch | Provider mgmt |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| This project | **dsh-imi** | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ |
| DSH frontend | [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| DSH frontend | [dsh-web / desktop](https://github.com/deepseek-ai/deepseek-harness) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| DSH frontend | [dsh-go](https://github.com/ccch1mneyyy/dsh-go) | ✓ | ✓ | ✓ | — | ✓ | ◐ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| IM ecosystem | [dsh-im][1] | ✓ | ◐ | — | — | ✓ | — | ✓ | ✓ | — | — | ✓ | ◐ | — | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| IM ecosystem | [dsh-qqbot][2] | ✓ | — | — | — | ✓ | — | ✓ | ◐ | — | — | ✓ | — | — | — | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| IM ecosystem | [dsh-im-connect][3] | ◐ | ◐ | — | — | ✓ | — | ✓ | ✓ | — | ✓ | ✓ | ✓ | ◐ | — | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | — |
| IM ecosystem | [dsh-im-qq-wechat][4] | — | — | — | — | — | — | ✓ | ✓ | — | — | — | ◐ | — | — | ✓ | — | ✓ | — | ✓ | — | ✓ | — |
| IM ecosystem | [dsh-im-gateway][5] | — | — | — | — | ✓ | — | ✓ | ✓ | — | — | — | — | — | — | — | ✓ | ✓ | — | — | — | — | — |

[1]: https://github.com/xmanrui/dsh-im
[2]: https://github.com/tencent-connect/dsh-qqbot
[3]: https://github.com/MichengAI/dsh-im-connect
[4]: https://github.com/SoledadAki/dsh-im-qq-wechat
[5]: https://github.com/zhuiyueya/dsh-im-gateway

The dsh-imi row carries only one ✗ cell: **provider & model management is deliberately out of scope** (✗) — accounts, API keys, and custom endpoints belong to a configuration center, handled in the host or another frontend; the IM window is not one. Session rewind (`/rewind` / `/tree`) and fork (`/fork`) are supported.

## Quick Start

### Prerequisites

- Node.js >= 22
- DeepSeek Harness installed with `dsh` on your `PATH` (verified against 0.2.2-rc.5 and 0.3.0-rc.2; preset declarations are read from the host install at runtime, so upgrading DSH requires no rebuild; `/pending` relies on `ctx.agents.turnBoundaryOf`, provided since DSH 0.2.1-rc.2, and is always refused when it is missing)
- An IM backend: credentials for QQ / WeChat / Telegram / Feishu / WeCom / DingTalk / Discord / Slack / WhatsApp, or the local fake-tui

### Install

From npm (recommended):

```sh
dsh plugin --profile imi add @deepseek-harness-imi/dsh-imi
```

The npm route needs no clone, `npm install`, or `setup-profile`; once installed, jump straight to [Pick a backend and start](#pick-a-backend-and-start). DSH Web can also install it from **Plugins → Add plugin** with the same package name.

From source:

```sh
git clone https://github.com/atomic-kernel/dsh-imi.git
cd dsh-imi
# Source install: the QQ/WeChat/Feishu/WeCom/DingTalk backends have runtime
# dependencies; install them at the repo root first.
# Add --include=dev when NODE_ENV=production is set, or TypeScript won't install.
npm install

# Build dist from source (required: the plugin entry and command catalog live in dist)
npm run build

# Create the profile and write the full config (fake-tui by default)
node scripts/setup-profile.mjs imi

# Show what would be written, without installing
node scripts/setup-profile.mjs imi --dry-run
```

`setup-profile` calls `dsh plugin --profile imi add <repo path>` and writes the full config to `~/.dsh/profiles/imi/cordis.patch.yml`; when `DSH_HOME` is set it uses `$DSH_HOME/profiles/imi/`.

The WhatsApp and Feishu backend SDKs are not shipped as npm package dependencies; installation steps and risks live in their docs: [WhatsApp](backends/whatsapp/docs/README.md), [Feishu](backends/feishu/docs/README.md).

### Pick a backend and start

Edit the profile's `cordis.patch.yml`, set `backend` to `qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` / `fake-tui`, and replace the backend-specific keys and credentials following that backend's docs, then:

```sh
dsh --profile imi
```

The default generated fake-tui config:

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    outboundQuote: none
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    toolSettleDelayMs: 500
    argsLineWidth: 150
    toolResultsLineWidth: 500
    textResultsLineWidth: 10000
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
    markdown: false
    outputIntervalSec: 0
```

fake-tui is the default backend for local debugging: start the [fake chat server](backends/fake-tui/docs/README.md) first and set the `usernameEnv` / `passwordEnv` environment variables; login and credentials for the other backends are covered in their own docs.

### First run

After `dsh --profile imi` starts, just send the first message in the target chat: the window pins itself to that chat and the first session is created.

- DM the bot directly; in group chats, `@bot`.
- `/status` confirms the session, model, and permission.
- **Fill in the `allowedUsers` allowlist before production**: when empty, any group member can seize the window — see [Limitations](#limitations).

### Message filtering and aggregation

Too many messages? Two remedies — usable alone or combined:

1. **Method 1 (filter)**: `/show-tools ^$ 0` + `/show-thinking off` — the regex `^$` matches no tool name, so tool calls and their results disappear entirely (results are only rendered when their call is visible), and thinking is switched off as well. Restore with `/show-tools .* 1` and `/show-thinking on`; to hide only some tools, use their name regex.
2. **Method 2 (aggregate)**: `/output-interval <seconds>` — pending output is merged and sent on the interval instead of bubble-by-bubble; `0` = send immediately.

Both take effect immediately and persist to `~/.dsh-imi/window.json` across restarts.

### Migrating from dsh-tui

Presets, commands, and preference semantics mirror dsh-tui: copy the preset-patch rows from your dsh-tui profile, change only `name`, and leave `config` untouched:

```yaml
# dsh-tui:
#   name: '@deepseek-harness-tui/dsh-tui/preset-patch'
# dsh-imi: change only this line; config stays identical
- insert:
    - id: my-preset-patch-standard
      name: '@deepseek-harness-imi/dsh-imi/preset-patch'
      config:
        preset: standard
        config:
          compaction-basic:
            headroomTokens: 0
```

`/model`, `/effort`, `/permission`, `/preset` keep the same preference semantics (they share the "default for the next new session"); how they apply to the current session is specified in [Commands & Config](docs/requirements/commands-and-config.md). Main differences: `/esc` replaces `/stop` / `/cancel`; `/new` / `/resume` dispose the old session when switching; `/rewind` / `/fork` / `/tree` are supported — rewind/fork are addressed by list index and tree line numbers (no pickers), and the original message is handed back as an input-box edit bubble (the IM take on refilling the input box); see [Commands & Config](docs/requirements/commands-and-config.md).

## Backends

| backend | connection | use case | status |
|---|---|---|---|
| `fake-tui` | local fake chat server | development, acceptance | built-in |
| `qq` | QQ Open Platform bot | groups / DMs, text | implemented; live-account testing in progress |
| `wechat` | WeChat personal-account iLink | DMs, text | implemented; live-account testing in progress |
| `telegram` | Telegram Bot API long polling | DMs / groups, text + quotes + forum topics | implemented; live-account testing in progress |
| `feishu` | Feishu self-built app, long connection | DMs / groups, text + quotes + topics | implemented; SDK installed manually; live testing in progress |
| `wecom` | WeCom smart-bot WebSocket | DMs / groups @, text + quotes | implemented; live testing in progress |
| `dingtalk` | DingTalk Stream Mode long connection | DMs / groups @, text + quotes | implemented; live testing in progress |
| `discord` | Discord Gateway v10 + REST v10 | DMs / server channels @, text + quotes | implemented; live testing in progress |
| `slack` | Slack Socket Mode + Web API | DMs / channels @, text + thread output targets | implemented; live testing in progress |
| `whatsapp` | WhatsApp Web (Baileys QR) | self-chat / DMs / groups @, text + quotes | implemented; Baileys installed manually; live testing in progress |

All backends are text-only in their first release; configuration, login, and rate limits are documented per backend (see [Docs](#docs)).

## Usage

### Day-to-day interaction

- **Chat**: a normal message *is* an input — when idle it starts a new turn; while the agent is running it **steers** the current turn, without interrupting tools already executing.
- **Approvals**: when a dangerous operation arrives, reply `允许` (allow) or `拒绝` (deny).
- **Questionnaires**: reply with the option number, or `/reply <custom answer>`.
- **Interrupt**: `/esc` — one `/esc` equals one press of the Esc key, layered: it first dismisses the current approval/questionnaire panel, then interrupts the running turn, then cancels a manual compaction in progress.
- **Queue**: while the agent is running, `/pending <message>` queues the message after the current turn (dsh-tui's Tab); `/pending list` shows it, `/pending remove <index>` withdraws it.
- **Output**: tool calls, results, thinking, and sub-agent conclusions arrive as blocks; every bubble footer carries `ctx · state · tps · ttft`. Too chatty? Filter with `/show-tools` and aggregate with `/output-interval`.

What it looks like (illustrative; actual output depends on `/show-*` and `markdown`; the bot's fixed reply texts are currently Chinese):

```text
你  帮我看看 README 里的命令有没有过时
bot [思考（共1行）] · 1s
    我先对照命令目录检查一遍。
    [read] README.md
    ...
    ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s

bot [审批] bash
    原因：运行 npm test 验证命令
    回复：允许 / 拒绝；/esc 拒绝
你  允许
bot [bash] (npm test)
    ...
```

### Commands

```text
/help
/new [path]
/resume <index|id>
/sessions [<count>|<start> <end>]
/status
/model [provider/model]
/models
/effort <effort>
/permission [name]
/preset [id|status]
/esc
/pending [add <message> | list | remove <index>]
/skills
/goal ...
/compact
/rewind [index]
/fork
/trees [abs <start> <end>|<start> <end>]
/tree <line>
/output-interval <seconds>
/show-tools <regex> <arg lines>
/show-tools-result <regex> <result lines>
/show-thinking [on/off] [lines] [width]
/show-compact-summary <lines>
/show-subagent-result [on/off]
/set-window-here
```

- `/esc` replaces `/stop` and `/cancel`; one `/esc` = one press of the Esc key, handled in layers: approval > questionnaire > interrupt turn > cancel idle manual compaction > no-op.
- `/pending` is the Tab equivalent: only available while a turn is open; a queued message is an ordinary user message (opens a count slot, reports `[排队消息] 已拉起新回合` when picked up) but does not trigger the temporary zero interval.
- `/set-window-here` is the only backend-handled command (invisible to core, absent from `/help`): it pins the window to the current chat. The first valid message after startup also auto-pins the window; afterwards, input from other chats is silently ignored.
- `/reply` is not a command; it is the custom-answer syntax used while a questionnaire is waiting.
- Unregistered `/xxx` is not an error: while running it steers; when idle it enters the model as a follow-up.
- Running gates, arguments, replies, and failure texts: see [Commands & Config](docs/requirements/commands-and-config.md) (Chinese).

## Configuration

Common keys:

| key | default | description |
|---|---|---|
| `backend` | required | backend short name: `fake-tui` / `qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` |
| `allowedUsers` | `[]` | user allowlist allowed to operate the bot; empty = no restriction (**must be set in production**, see [Limitations](#limitations)) |
| `provider` / `model` | DSH default | default route when no preference exists |
| `reasoningEffort` | `max` | default reasoning effort when no preference exists |
| `permissionPreset` | DSH default | default permission when no preference exists |
| `preset` | `standard` | default agent preset for new sessions |
| `markdown` | `false` | render output in markdown mode |
| `separator` | `〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎` | section / block separator line in plain mode |
| `toolSettleDelayMs` | `500` | tool-call merge window |
| `outputIntervalSec` | `0` | output aggregation interval; 0 = send immediately; a valid `window.json` value takes precedence |
| `argsLineWidth` / `toolResultsLineWidth` / `textResultsLineWidth` | `150` / `500` / `10000` | max characters per line: `argsLineWidth` covers call arguments and the short fields in call headers, `toolResultsLineWidth` covers tool results / error text and input content rendered under the result rules; `textResultsLineWidth` applies to body text only — thinking width is set by the width argument of `/show-thinking` (default 80) |

Preference files live under `~/.dsh-imi/`:

```text
model.json           { provider, model }
effort.json          { reasoningEffort }
permission.json      { permissionPreset }
agent-preset.json    { preset }
window.json          { outputIntervalSec, showTools, showToolsResult,
                       showThinking, showCompactSummary, showSubagentResult }
```

model/effort/permission/preset are shared per user and only store "defaults for the next new session"; they never override another bot process's active session.
`window.json` holds the `/output-interval` and `/show-*` window attributes and is restored at startup; `last-used.json` is the most-recently-used index for `/sessions`.
Full keys and defaults: [Commands & Config §5](docs/requirements/commands-and-config.md#5-配置键与默认值) (Chinese).

## Status

dsh-imi is in **early preview**: core behavior, configuration, and docs may all change.

- npm: [`@deepseek-harness-imi/dsh-imi`](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi) is published with every backend included; changes in [CHANGELOG.md](CHANGELOG.md).
- Core modules (window/session, input, interactions, output flow control, agent presets) are complete.
- Test layers: core unit tests, requirement acceptance (L1/L2), backend unit tests, fake-gateway; the L3 real chain has passed (opt-in by default, never blocks normal tests).
- QQ / WeChat / Telegram / Feishu / WeCom / DingTalk / Discord / Slack / WhatsApp backends are implemented; live-account bring-up (QR login / tokens / app permissions / long connections, passive replies, platform quotas, `context_token`) is still in progress. The WhatsApp Baileys and Feishu SDK dependencies are installed manually per their docs.
- Set the `allowedUsers` allowlist and validate in a small scope before production use.

## Limitations

- One process runs one backend / one bot / one window / at most one session; run multiple processes for multiple bots.
- The plugin loads together with dsh in the same launch (profile mode); no hot-loading into an already-running dsh.
- Approvals / questionnaires are modal: while waiting, ordinary messages, commands, and steering are paused; only valid answers and `/esc` are accepted (exception: `/set-window-here` is backend-handled and can move the window during a modal).
- `/new` and `/resume` dispose the old session on switch — no background sessions; `/resume` does not replay history.
- No images, attachments, voice, rich text, or interactive cards yet — text only.
- The window is pinned to one chat: the first valid message after startup pins it; only `/set-window-here` can move it afterwards (usable from any chat, subject to `allowedUsers`); input from other chats is silently ignored. Output never leaks to other chats; messages already in flight during a switch still land in the old window. **When `allowedUsers` is empty, any group member can seize the window — fill the allowlist in production.**
- A session that has started its first turn cannot switch presets in place; only the default for the next new session can be saved.
- The L3 real chain does not run by default; it must be enabled explicitly.
- Telegram forum topics and Feishu topics act only as output routing — no separate sessions or thread panels.
- Platform quotas / rate limits: QQ passive replies ~4 per 60 min (C2C) and 5 per 5 min (groups); WeChat ~10 `sendmessage` per `context_token`; Telegram groups ~20/min; Feishu roughly 5/s/chat; Discord per 429/`Retry-After`; Slack ~1/s/channel; DingTalk `sessionWebhook` has a validity window; WeCom proactive messages expire. For tool-heavy turns, reduce bubbles with `/show-tools` or aggregate with `/output-interval`.
- New backends ship text-only in their first release: no Markdown rich rendering, no approval/questionnaire button cards — those stay with core's text modals.
- WhatsApp uses Baileys (an unofficial WhatsApp Web protocol) with account-risk/ToS implications; by default it only answers your own self-chat, and `open` mode exposes the agent and approvals to anyone who can DM that account. Baileys is installed manually and pulls GPL/native transitive dependencies.

## Docs

All detailed documentation is currently written in Chinese.

- [Docs index](docs/README.md)
- [CHANGELOG.md](CHANGELOG.md): versions and changes.
- [Requirements](docs/requirements/README.md): windows / sessions, input / steering / `/esc`, approvals / questionnaires, output flow, status, footer, tool rendering, commands, presets.
- [Design](docs/design/README.md): design principles / boundaries, the backend contract, FIFO / flow control / the send chain.
- [Research](docs/research/README.md): DSH / dsh-tui event sequences, async, compaction, input, output channels, thinking, tools, metrics.
- [fake-tui backend](backends/fake-tui/docs/README.md): the local fake chat server / TUI, config and verification.
- [QQ backend](backends/qq/docs/README.md): QQ Open Platform bot setup, login, quotas.
- [WeChat backend](backends/wechat/docs/README.md): personal-account iLink QR login, DMs and limits.
- [AGENTS.md](AGENTS.md): repo collaboration and coding principles.
- [fake-tui protocol](backends/fake-tui/docs/protocol.md), [QQ protocol](backends/qq/docs/protocol.md), [WeChat protocol](backends/wechat/docs/protocol.md).
- [Telegram backend](backends/telegram/docs/README.md) (protocol: [protocol.md](backends/telegram/docs/protocol.md), login check: [login/README.md](backends/telegram/login/README.md)).
- [Feishu backend](backends/feishu/docs/README.md) (protocol: [protocol.md](backends/feishu/docs/protocol.md), credential check: [login/README.md](backends/feishu/login/README.md)).
- [WeCom backend](backends/wecom/docs/README.md) (protocol: [protocol.md](backends/wecom/docs/protocol.md)).
- [DingTalk backend](backends/dingtalk/docs/README.md) (protocol: [protocol.md](backends/dingtalk/docs/protocol.md)).
- [Discord backend](backends/discord/docs/README.md) (protocol: [protocol.md](backends/discord/docs/protocol.md)).
- [Slack backend](backends/slack/docs/README.md) (protocol: [protocol.md](backends/slack/docs/protocol.md)).
- [WhatsApp backend](backends/whatsapp/docs/README.md) (protocol: [protocol.md](backends/whatsapp/docs/protocol.md)).

## Contributing

Issues, PRs, and new backends are welcome. Before you start:

- Read [docs/README.md](docs/README.md) first; the requirements docs are the behavior baseline — update them together with any user-visible change.
- Run the tests: `npm test`.
- L3 real chain (opt-in): `DSH_IMI_REAL_CHAIN=1 DSH_IMI_REAL_CHAIN_READY=1 npm test`; needs a local DSH environment.
- Never commit credentials, tokens, `~/.dsh-imi` preference files, or real chat logs.
- New backends should come with `docs/`, tests, and config instructions; user-visible formats follow the [backend contract](docs/design/backend-contract.md).
- Keep PRs small and focused; when behavior and docs disagree, discuss first.

## References & Acknowledgments

Design and API ideas were informed by `xmanrui/dsh-im`, `tencent-connect/dsh-qqbot`, and similar projects, plus DSH's own docs; the code is an independent implementation and copies none of their sources.

If dsh-imi helps you, a star is appreciated — and feel free to plug in a new backend.

## License

[MIT](LICENSE) © 2026 dsh-imi contributors
