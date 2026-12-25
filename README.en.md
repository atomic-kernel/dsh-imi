# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** — turn a chat-app window into the control surface for DSH.

[简体中文](README.md) · **English**

[![npm](https://img.shields.io/npm/v/@deepseek-harness-imi/dsh-imi.svg)](https://www.npmjs.com/package/@deepseek-harness-imi/dsh-imi)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933.svg)](package.json)
[![Status](https://img.shields.io/badge/status-early%20preview-orange.svg)](#status)

**Core philosophy — interface only, no capabilities of its own:** the `i` in `dsh-imi` means the same thing as the `i` in cli / tui / gui.

It is positioned exactly like [dsh-web](https://github.com/deepseek-ai/deepseek-harness) / [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) / [dsh-desktop](https://github.com/deepseek-ai/deepseek-harness) / [dsh-go](https://github.com/ccch1mneyyy/dsh-go): a **complete, uncrippled, nothing-added** user interface for DSH. The only difference from those apps: this interface lives inside a chat app (IM).

> In one sentence: **the way you work in [dsh-web](https://github.com/deepseek-ai/deepseek-harness) / [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) / [dsh-desktop](https://github.com/deepseek-ai/deepseek-harness) / [dsh-go](https://github.com/ccch1mneyyy/dsh-go) is the way you work in WeChat / Feishu / QQ / etc.**

[Features and Comparison](#features-and-comparison) · [Quick Start](#quick-start) · [Backends Compared](#choosing-a-backend-side-by-side) · [Usage](#usage) · [Configuration](#configuration)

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

- Node.js `^24.22.3 || >=26.13.1` (the same range DSH 0.3.0-rc.4 requires)
- DeepSeek Harness installed with `dsh` on your `PATH` (verified against 0.2.2-rc.5, 0.3.0-rc.3 and 0.4.0-alpha.1; measured per version, listing only the versions actually run: 0.2.0-rc.1 and 0.2.1-rc.5 load and complete conversations (on those two versions two further version-specific differences are known — the background-job completion notice carries no output, and a write→read→edit inside one turn reports `FS_NOT_OBSERVED`; `/pending` replies with an upgrade notice on those two versions), and 0.2.2-rc.5, 0.3.0-rc.3 and 0.4.0-alpha.1 are the regular verification versions; other versions have not been measured; preset declarations are read from the host install at runtime, so upgrading DSH requires no rebuild; when an older DSH's preset declarations require the host to provide the `subagentModelSelection` service, dsh-imi mounts that row in memory on demand (it leaves nothing behind when the host already has the official row, or when the declarations of a newer DSH do not ask for it); `/pending` relies on `ctx.agents.turnBoundaryOf`, provided since DSH 0.2.2-alpha.2 (absent from the whole 0.2.1 line), and is always refused when it is missing; the branch creation behind `/rewind <n>`, `/tree` and `/fork` relies on the host fork interface `data.fork` + `agents.createFromData`, provided since DSH 0.2.3-alpha.4 — when missing those three commands reply with an upgrade notice, while the `/rewind` list and `/trees` viewing do not depend on it; the previous self-assembled-seed path no longer works on DSH ≥ 0.3.0-rc.4, so this is a fix rather than a narrowing)
- An IM backend: credentials for one of QQ / WeChat / Telegram / Feishu / WeCom / DingTalk / Discord / Slack / WhatsApp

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
# Source install: the QQ/WeChat/WeCom/DingTalk backends have runtime dependencies
# and the Feishu SDK is a dev dependency; install them at the repo root first.
# Add --include=dev when NODE_ENV=production is set, or TypeScript and the Feishu SDK won't install.
npm install

# Build dist from source (required: the plugin entry, command catalog and every backend's
# compiled output live in dist; neither the entry nor the backends can load until it has run).
npm run build

# Create the profile and write the dsh-imi config entry (the second argument is the backend short name; telegram here)
node scripts/setup-profile.mjs imi telegram

# Show what would be written, without installing
node scripts/setup-profile.mjs imi telegram --dry-run
```

`setup-profile` calls `dsh plugin --profile imi add <repo path>` and writes the dsh-imi config entry to `~/.dsh/profiles/imi/cordis.patch.yml`; when `DSH_HOME` is set it uses `$DSH_HOME/profiles/imi/`. The written config holds `backend` and the common keys; add that backend's own config keys and credentials as described in its README.

The WhatsApp and Feishu backend SDKs are not shipped as npm package dependencies; installation steps and risks live in their docs: [WhatsApp](backends/whatsapp/README.md), [Feishu](backends/feishu/README.md).

### Pick a backend and start

The plugin's built-in config (the `cordis.patch.yml` inside the plugin package) has no `backend`, and every backend needs a platform account, so the plugin does not start until it is configured: put an entry with `id: dsh-imi` into the profile's own config file `~/.dsh/profiles/imi/cordis.patch.yml` (under `$DSH_HOME/profiles/imi/` when `DSH_HOME` is set; for source installs `setup-profile` has already written it; if the file only contains `[]`, replace that with the config below). The entry needs at least `backend`: one of `qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp`. Every other key is optional and falls back to its default. The config below spells out all the common keys; copy it and trim it as needed, then add the backend-specific keys following that backend's docs. **Credentials do not go into the YAML; they are passed in through environment variables at launch:**

```sh
DSH_IMI_TELEGRAM_BOT_TOKEN=… dsh --profile imi
```

That is the Telegram example. The environment variables each backend reads are listed in its own README.

The entry with every common key spelled out (telegram here; `provider`, `model`, `reasoningEffort`, and `permissionPreset` are optional default routes and can be dropped):

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: telegram
    botTokenEnv: DSH_IMI_TELEGRAM_BOT_TOKEN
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

Login steps and configuration for the other backends are covered in their own READMEs.

### Multiple accounts, multiple windows

One dsh process uses exactly one set of credentials, which corresponds to one bot account and one window. When you need several accounts of the same backend (that is, several sessions or windows), you do not need to change the profile: start several dsh processes with different environment-variable values. These processes can share the same profile. For example:

```sh
DSH_IMI_TELEGRAM_BOT_TOKEN=<token of the first account> dsh --profile imi
DSH_IMI_TELEGRAM_BOT_TOKEN=<token of the second account> dsh --profile imi
```

Different backends need one profile each, because the `backend` key lives in the profile. A single set of credentials may be used by only one process at a time.

For backends that log in by scanning a QR code (WeChat, WhatsApp), run the login script first. It prints the credentials together with a ready-to-use `export` command to the terminal and writes no files; put them into the environment variables of the launch command. The steps are in each backend's README.

No backend writes data to disk while running. dsh-imi's own preference files (default model, permissions, display settings, recently used sessions, etc.) live under `~/.dsh-imi/` and are shared by all processes: changing a setting with `/model`, `/show-tools`, or a similar command affects every process.

### First run

After `dsh --profile imi` starts, just send the first message in the target chat: the window pins itself to that chat and the first session is created.

- DM the bot directly; in group chats, `@bot`.
- `/status` confirms the session, model, and permission.
- **Fill in the `allowedUsers` allowlist before production**: empty means no restriction unless the backend's docs say otherwise (e.g. [WeChat](backends/wechat/README.md)), in which case any group member can seize the window — see [Limitations](#limitations).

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
| `qq` | QQ Open Platform bot | groups @ / DMs, text + quotes + images/files | implemented; no real-account testing yet |
| `wechat` | WeChat personal-account iLink | DMs, text + images/files | implemented; no real-account testing yet |
| `telegram` | Telegram Bot API long polling | DMs / groups, text + quotes + images/files + forum topics | implemented; no real-account testing yet |
| `feishu` | Feishu self-built app, long connection | DMs / groups, text + quotes + images/files + topics | implemented; SDK installed manually; no real-account testing yet |
| `wecom` | WeCom smart-bot WebSocket | DMs / groups @, text + quotes + images/files | implemented; no real-account testing yet |
| `dingtalk` | DingTalk Stream Mode long connection | DMs / groups @, text + quotes + images/files (files in DMs only) | implemented; no real-account testing yet |
| `discord` | Discord Gateway v10 + REST v10 | DMs / server channels @, text + quotes + images/files | implemented; no real-account testing yet |
| `slack` | Slack Socket Mode + Web API | DMs / channels @, text + images/files + thread output targets | implemented; no real-account testing yet |
| `whatsapp` | WhatsApp Web (Baileys QR login) | self-chat / DMs / groups @, text + quotes + images/files | implemented; Baileys installed manually; no real-account testing yet |

`qq`, `wechat`, `telegram`, `feishu`, `wecom`, `dingtalk`, `discord`, and `slack` have been rewritten in TypeScript and are covered by automated tests, but none of them has been tried with a real account yet; see each backend's README for connection and scenario details.

Supported media types, size limits, and platform restrictions are documented in each backend README (see the images and files section); the overall design is in [docs/design/media.md](docs/design/media.md). Configuration, login, and rate limits are documented per backend (see [Docs](#docs)).

### Choosing a backend: side-by-side

The table below summarizes the 9 IM backends. Figures come from each platform's official documentation; values marked "measured" come from community testing. Details and sources are in each backend's README and research notes.

| backend | Reply budget | Markdown rendering | Setup effort | Bot accounts you can create |
|---|---|---|---|---|
| `telegram` | ~1 msg/s per chat, 20/min in groups; on 429 wait `retry_after` then resend. A group reply is capped at 15 chunks | ✗ Not rendered; keep `markdown: false` | **Easy**: create a bot with BotFather, 1 token | No published limit |
| `discord` | Rate-limited per channel, figures not published; on 429 wait `retry_after` then resend | Always rendered, cannot be turned off; `markdown: true` recommended | **Easy**: create an app in the Developer Portal, 1 token | Up to 75 apps per developer team |
| `qq` | Passive replies: 4 in DMs, 5 in groups (50 when the developer owns or administers the group), within 60 min of the user's message; proactive messages have separate per-minute and daily caps | Enabled by the `markdown` key (subset); falls back to plain text if the platform rejects it | **Moderate**: create a bot, 2 credentials; groups need the owner to enable permissions | 5 for individually verified developers; 10 for enterprise-verified developers, 50 shared per enterprise |
| `wecom` | 30/min and 1000/h per conversation (replies and proactive pushes combined); this backend throttles itself to 25 / 900 | Always rendered, cannot be turned off; text is sent as-is | **Easy**: create a smart bot in the WeCom client, 2 credentials; enterprises with 1000+ members need approval | No published limit |
| `feishu` | 5/s per user or per group, no way to raise; this backend throttles itself to 4/s | Enabled by the `markdown` key (CommonMark + GFM) | **Involved**: 12 steps (create app, enable long connection, request permissions, publish a version), 2 credentials; SDK installed manually | No published limit |
| `dingtalk` | Rate figures not published, only throttle error codes; the reply webhook expires after ~90 min | Enabled by the `markdown` key (subset with non-standard syntax) | **Moderate**: create an internal app and publish a version (developer access required), 2 credentials | No published limit; at most 10 bots per group |
| `slack` | ~1 msg/s per channel, no way to raise; this backend sends at 1 s intervals | Plain text by default; with the `markdown` key Slack's own mrkdwn syntax is rendered | **Moderate**: create an app, enable Socket Mode, configure scopes and events, install to the workspace, 2 tokens | Free workspaces: up to 10 apps installed; paid plans remove this limit |
| `wechat` | At most 10 replies per user message (measured, no official figure); send another message to resume | ✗ Plain text only; keep `markdown: false` | **Involved**: run the login script and scan a QR code; pass credentials via an environment variable | One WeChat account can be bound to 1 instance at a time (no official documentation) |
| `whatsapp` | Not published; this backend imposes no limit | The client may render `*bold*` and the like, not controllable; keep `markdown: false` | **Involved**: install Baileys manually, run the login script and scan a QR code; pass credentials via an environment variable | Up to 4 linked devices per account; each set of credentials for exactly 1 process |

How **setup effort** is graded:

- **Easy**: create a bot in the platform's UI, obtain 1 credential, put it in an environment variable, and start.
- **Moderate**: 2 credentials are needed, or the app still requires mandatory configuration after creation (requesting permissions, publishing a version, installing to the workspace).
- **Involved**: a dependency must be installed manually, or a login script with a QR code must be run, or there are many steps.

The unit of "bot accounts you can create" differs per platform (per developer, per enterprise, per workspace); the column states each platform's limit on creating or installing them, while one dsh process uses exactly one of those accounts. A platform with no published limit does not mean unlimited.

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
/cua [on|off | system-input on|off | danger-full-access on|off]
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
- `/set-window-here` is the only backend-handled command (core only lists it in `/help` and does not process it): it pins the window to the current chat. The first valid message after startup also auto-pins the window; afterwards, input from other chats is silently ignored.
- `/cua` manages the three switches of Computer Use (DSH "operate the computer"): the main switch, whether the system mouse and keyboard may be requested, and whether to stop asking. The cua tools and app consent come from DSH; the provider rows are referenced from the installed DSH at startup. The first two switches work exactly like dsh web and live in the profile's `cordis.patch.yml` (the `ui-cua` row); the third lives in `~/.dsh-imi`. Windows / macOS only.
- `/reply` is not a command; it is the custom-answer syntax used while a questionnaire is waiting.
- Unregistered `/xxx` is not an error: while running it steers; when idle it enters the model as a follow-up.
- Running gates, arguments, replies, and failure texts: see [Commands & Config](docs/requirements/commands-and-config.md) (Chinese).

## Configuration

Common keys:

| key | default | description |
|---|---|---|
| `backend` | required | backend short name: `qq` / `wechat` / `telegram` / `feishu` / `wecom` / `dingtalk` / `discord` / `slack` / `whatsapp` |
| `allowedUsers` | `[]` | user allowlist allowed to operate the bot; empty means no restriction unless the backend's docs say otherwise (e.g. [WeChat](backends/wechat/README.md)); **must be set in production**, see [Limitations](#limitations) |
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
cua.json             { dangerFullAccess }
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
- Test layers: core unit tests, requirement acceptance (L1/L2), backend unit tests, and the L4 black-box tests (a real DSH booted in-process with the `manual` backend and a test-only model adapter; see [tests/l4/README.md](tests/l4/README.md)).
- The nine QQ / WeChat / Telegram / Feishu / WeCom / DingTalk / Discord / Slack / WhatsApp backends are implemented; all of them have been rewritten in TypeScript and pass automated tests, but none of them has been tried with a real account yet (QR login / tokens / app permissions / long connections, passive replies, platform quotas, etc.). The WhatsApp Baileys and Feishu SDK dependencies are installed manually per their docs.
- Set the `allowedUsers` allowlist and validate in a small scope before production use.

## Limitations

- One process runs one backend / one bot / one window / at most one session; run multiple processes for multiple bots.
- The plugin loads together with dsh in the same launch (profile mode); no hot-loading into an already-running dsh.
- Approvals / questionnaires are modal: while waiting, ordinary messages, commands, and steering are paused; only valid answers and `/esc` are accepted (exception: `/set-window-here` is backend-handled and can move the window during a modal).
- `/new` and `/resume` dispose the old session on switch — no background sessions; `/resume` does not replay history.
- Images and files are supported (inbound images / files reach the model; `![]()` in the model text and files delivered with `present` go back to the IM; see each backend README). No voice, video, rich text, or interactive cards yet.
- The window is pinned to one chat: the first valid message after startup pins it; only `/set-window-here` can move it afterwards (usable from any chat, subject to `allowedUsers`); input from other chats is silently ignored. Output never leaks to other chats; messages already in flight during a switch still land in the old window. **When `allowedUsers` is empty it means no restriction unless the backend's docs say otherwise (e.g. [WeChat](backends/wechat/README.md)); then any group member can seize the window — fill the allowlist in production.**
- A session that has started its first turn cannot switch presets in place; only the default for the next new session can be saved.
- Telegram forum topics and Feishu topics act only as output routing — no separate sessions or thread panels.
- Platform quotas / rate limits (exact figures in each backend's README): QQ passive replies ~4 per 60 min (C2C) and 5 per 60 min (groups); WeChat ~10 `sendmessage` per `context_token`; Telegram groups ~20/min; Feishu roughly 5/s/chat; Discord per 429/`Retry-After`; Slack ~1/s/channel; DingTalk `sessionWebhook` has a validity window; WeCom proactive messages expire. For tool-heavy turns, reduce bubbles with `/show-tools` or aggregate with `/output-interval`.
- Backends send and receive text plus images / files and provide no approval/questionnaire button cards — those stay with core's text modals. Markdown rendering varies by platform: QQ / Feishu / DingTalk / Slack enable it with the core `markdown` key, WeCom / Discord always render it on the platform side, and on WeChat / Telegram / WhatsApp the key has no rendering effect; see each backend's README.
- WhatsApp uses Baileys (an unofficial WhatsApp Web protocol) with account-risk/ToS implications. When `allowedUsers` is empty only the account owner is answered; add someone to the list to let them use the bot. Baileys is installed manually at the pinned version 7.2.3 (it and the crypto library it depends on are MIT-licensed; older versions depend on a GPL-licensed one and should not be used).
- Computer use (`/cua`) is not read-only by default: with the system mouse and keyboard `off`, the model can still type, paste, scroll and take screenshots in apps it was granted. After `/cua danger-full-access on`, cua stops asking and **anyone who can drive the bot can make the model operate this computer unasked** — fill in `allowedUsers` before using it in production.

## Docs

All detailed documentation is currently written in Chinese.

- [Docs index](docs/README.md)
- [CHANGELOG.md](CHANGELOG.md): versions and changes.
- [Requirements](docs/requirements/README.md): windows / sessions, input / steering / `/esc`, approvals / questionnaires, output flow, status, footer, tool rendering, commands, presets.
- [Design](docs/design/README.md): design principles / boundaries, the backend contract, FIFO / flow control / the send chain.
- [Research](docs/research/README.md): DSH / dsh-tui event sequences, async, compaction, input, output channels, thinking, tools, metrics.
- [Backends conventions](backends/README.md): conventions shared by all backends, the directory layout, build and tests, and the `/set-window-here` rules.
- [QQ backend](backends/qq/README.md): QQ Open Platform bot setup, login, quotas.
- [WeChat backend](backends/wechat/README.md): personal-account iLink QR login, DMs and limits.
- [AGENTS.md](AGENTS.md): repo collaboration and coding principles.
- [Telegram backend](backends/telegram/README.md): BotFather token, long polling, group @ / quotes / topics.
- [Feishu backend](backends/feishu/README.md): self-built app, long connection, permissions, quotes / topics; SDK installation and the credential-check script are documented there.
- [WeCom backend](backends/wecom/README.md): smart-bot WebSocket, botId/Secret, group @ and quotes.
- [DingTalk backend](backends/dingtalk/README.md): enterprise internal app Stream Mode, Client ID/Secret, sessionWebhook; the credential-check script is documented there.
- [Discord backend](backends/discord/README.md): Gateway v10 + REST v10, MESSAGE_CONTENT, group @ and quotes.
- [Slack backend](backends/slack/README.md): Socket Mode, Bot/App tokens, DM / app_mention / thread; the credential-check script is documented there.
- [WhatsApp backend](backends/whatsapp/README.md): Baileys QR login, allowlist, quotes; dependencies installed manually.

## Contributing

Issues, PRs, and new backends are welcome. Before you start:

- Read [docs/README.md](docs/README.md) first; the requirements docs are the behavior baseline — update them together with any user-visible change.
- Run the tests: `npm test`.
- L4 black-box tests: `npm run test:l4`; boots a real DSH in-process, so `dsh` must be installed locally.
- Never commit credentials, tokens, `~/.dsh-imi` preference files, or real chat logs.
- New backends should come with `docs/`, tests, and config instructions; user-visible formats follow the [backend contract](docs/design/backend-contract.md).
- Keep PRs small and focused; when behavior and docs disagree, discuss first.

## References & Acknowledgments

Design and API ideas were informed by `xmanrui/dsh-im`, `tencent-connect/dsh-qqbot`, and similar projects, plus DSH's own docs; the code is an independent implementation and copies none of their sources.

If dsh-imi helps you, a star is appreciated — and feel free to plug in a new backend.

## License

[MIT](LICENSE) © 2026 dsh-imi contributors
