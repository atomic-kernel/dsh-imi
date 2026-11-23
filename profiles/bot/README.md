# bot profile（无 TUI / 无 Web）

这是一个只跑 `dsh-base + dsh-im-tui` 的常驻 profile：不打开终端界面，也不开浏览器，
只把聊天服务接进 DSH agent。

## 快速安装

```sh
# 1. 在目标 DSH home 下生成 profile（默认 ~/.dsh，插件用符号链接）
node scripts/setup-bot-profile.mjs --home ~/.dsh --profile bot \
  --server 127.0.0.1:7474 --username dshbot --cwd /path/to/workspace

# 2. 准备机器人账号（在聊天服务里注册并加入群），然后设置密码环境变量
export CHAT_BOT_PASSWORD='...'

# 3. 启动
dsh --profile bot
```

`setup-bot-profile.mjs` 会写：

```
$DSH_HOME/profiles/bot/
├─ package.json         # bundles: dsh-base + dsh-im-tui
├─ cordis.yml           # 空入口
├─ cordis.patch.yml     # 插件配置
└─ node_modules/dsh-im-tui -> <本仓库>/packages/dsh-im-tui
```

## 模型

`cordis.patch.yml` 里留空了 provider/model：这会使用宿主默认路由。要固定模型，填写
`provider`/`model`（以及可选的 `reasoningEffort`），或者在 profile 里像 TUI 一样配置
`@deepseek-ai/dsh-llm-pi-ai` provider。

## 权限

- `permissionPreset: workspace-write` 会要求审批；审批会发到聊天里，回复「允许/拒绝」。
- 无人值守时可用 `danger-full-access`（免审批），但要自己承担风险。
- 部分环境缺少 `workspace-write` 的沙箱后端（bash 会报 “no sandbox provider”），此时可临时
  用 `danger-full-access` 验证链路，或在宿主机上配置好沙箱。

## 验证

启动后，用另一个账号在群里发：

```
@dshbot /help
@dshbot /new
@dshbot 用 bash 执行 echo hello，只回复输出
```

预期分别收到帮助、会话 id、`hello`。`/sessions`、`/resume <id|序号>`、`/exit`、`/status`、`/workspace`、
`/model`、`/reasoning`、`/permission`、`/goal ...`、`/plan ...` 均可用。

私聊 bot、群里 `@dshbot`、或回复它的消息都会进入同一个窗口；输出发给最后一个 `@`/回复它的群，
或最后一个私聊它的人。一个窗口同时只有一个活动会话。
