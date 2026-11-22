import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { createChannelAdapter } from './adapters/index.mjs';
import { BindingStore, defaultStateDir } from './bindings.mjs';
import {
  HELP_TEXT,
  assistantText,
  chunkText,
  formatApproval,
  formatModel,
  formatQuestion,
  formatSessions,
  parseQuestionAnswer,
  shortId,
} from './format.mjs';
import { parseAddress } from '../../protocol/index.mjs';

export const name = 'dsh-im-tui';
export const inject = ['agents', 'commands', 'sessionQuery', 'workingDirectory', 'permissionPresets'];

const YES = /^(允许|同意|批准|yes|y|ok|allow)$/i;
const NO = /^(拒绝|不同意|no|n|reject)$/i;

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function normalizeConfig(raw = {}) {
  const server = parseAddress(raw.server ?? '127.0.0.1:7474');
  const password = raw.password
    ?? (raw.passwordEnv ? process.env[raw.passwordEnv] : undefined)
    ?? process.env.CHAT_BOT_PASSWORD;
  const cwd = resolve(raw.cwd ?? process.cwd());
  return {
    channel: raw.channel ? String(raw.channel) : 'tui-chat',
    server,
    username: String(raw.username ?? '').trim(),
    password: password === undefined ? '' : String(password),
    cwd: isDirectory(cwd) ? cwd : process.cwd(),
    provider: raw.provider ? String(raw.provider) : undefined,
    model: raw.model ? String(raw.model) : undefined,
    reasoningEffort: raw.reasoningEffort ? String(raw.reasoningEffort) : undefined,
    permissionPreset: raw.permissionPreset ? String(raw.permissionPreset) : undefined,
    requireMention: raw.requireMention !== false,
    autoJoinGroups: raw.autoJoinGroups !== false,
    allowedUsers: Array.isArray(raw.allowedUsers) ? raw.allowedUsers.map(String) : [],
    showToolCalls: raw.showToolCalls === true,
    stateDir: raw.stateDir ? resolve(String(raw.stateDir)) : defaultStateDir(),
    interactionTimeoutMs: Math.max(10_000, Number(raw.interactionTimeoutMs) || 300_000),
    maxReplyChars: Math.max(500, Number(raw.maxReplyChars) || 3500),
  };
}

/**
 * DSH host plugin: connects the mock office chat to DSH agents.
 *
 * One chat group maps to one DSH session. Messages that mention the bot (or all
 * messages when `requireMention` is false) become agent follow-ups; assistant
 * messages are streamed back into the group. Slash lines are dispatched to the
 * host command registry, so `/goal`, `/plan`, `/permission`, `/compact` work
 * exactly as they do in the TUI.
 */
export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const log = typeof ctx.logger === 'function' ? ctx.logger(name) : console;
  if (!config.username || !config.password) {
    throw new Error('dsh-im-tui: config.username and a password (config.password / passwordEnv / CHAT_BOT_PASSWORD) are required');
  }

  const bindings = new BindingStore(resolve(config.stateDir, 'bindings.json'));
  await bindings.load();

  const client = createChannelAdapter(config.channel, {
    host: config.server.host,
    port: config.server.port,
    username: config.username,
    password: config.password,
    logger: log,
  });

  /** sessionId -> { handle, groupId, agent } */
  const live = new Map();
  /** groupId -> binding record */
  const groupBindings = new Map(bindings.entries());
  /** sessionId -> groupId (for outbound routing) */
  const sessionToGroup = new Map();
  /** groupId -> group cache { name, members } */
  const groupCache = new Map();
  /** groupId -> interaction queue */
  const interactions = new Map();
  /** groupId -> last inbound message id */
  const lastMessage = new Map();
  let account = null;

  function replyTarget(groupId) {
    return lastMessage.get(groupId);
  }

  async function send(groupId, text, { replyTo = undefined } = {}) {
    const chunks = chunkText(text, config.maxReplyChars);
    let first = null;
    for (const chunk of chunks) {
      try {
        const message = await client.sendMessage(groupId, chunk, replyTo);
        if (!first) first = message;
      } catch (error) {
        log.warn?.(`[dsh-im-tui] send failed: ${error.message}`);
        break;
      }
    }
    return first;
  }

  async function sendError(groupId, text) {
    await send(groupId, `[错误] ${text}`);
  }

  function displayGroup(groupId) {
    const cached = groupCache.get(groupId);
    const binding = groupBindings.get(groupId);
    if (cached?.name) return cached.name;
    if (binding?.groupName) return binding.groupName;
    return shortId(groupId);
  }

  async function refreshGroups({ join = false } = {}) {
    try {
      const groups = await client.listGroups();
      for (const group of groups) {
        groupCache.set(group.id, { name: group.name, members: group.memberCount });
        if (join && config.autoJoinGroups && !group.joined) {
          try {
            await client.joinGroup(group.id);
            log.info?.(`[dsh-im-tui] joined group #${group.name}`);
          } catch (error) {
            log.warn?.(`[dsh-im-tui] join #${group.name} failed: ${error.message}`);
          }
        }
      }
      return groups;
    } catch (error) {
      log.warn?.(`[dsh-im-tui] list groups failed: ${error.message}`);
      return [];
    }
  }

  function registerInteractionHandlers(agentCtx, agent, groupId) {
    agentCtx.on('approval/request', async (request, next) => {
      const decision = await enqueueInteraction(groupId, {
        kind: 'approval',
        prompt: formatApproval(request),
        parse: (text) => {
          if (YES.test(text)) return { value: 'allowed-once' };
          if (NO.test(text)) return { value: 'rejected' };
          return null;
        },
        onInvalid: () => send(groupId, '请回复「允许」或「拒绝」。'),
        onCancel: () => 'cancelled',
        onTimeout: () => 'cancelled',
        signal: request.signal,
      });
      return decision ?? 'unavailable';
    });

    agentCtx.on('user-questions/request', async (request, next) => {
      const answers = [];
      const asked = request.questions ?? [];
      for (let index = 0; index < asked.length; index += 1) {
        const question = asked[index];
        const answer = await enqueueInteraction(groupId, {
          kind: 'question',
          prompt: formatQuestion(question, index, asked.length),
          parse: (text) => {
            const parsed = parseQuestionAnswer(text, question);
            return parsed ? { value: parsed } : null;
          },
          onInvalid: () => send(groupId, '这个回复不在选项里，请再回一次（序号或选项文字）。'),
          onCancel: () => ({ id: question.id, selected: [] }),
          onTimeout: () => ({ id: question.id, selected: [] }),
          signal: request.signal,
        });
        answers.push(answer ?? { id: question.id, selected: [] });
      }
      return { answers };
    });
  }

  function enqueueInteraction(groupId, item) {
    return new Promise((resolvePromise) => {
      const queue = interactions.get(groupId) ?? [];
      const entry = {
        ...item,
        settled: false,
        resolve: resolvePromise,
        timer: null,
        abort: null,
      };
      const settle = (value) => {
        if (entry.settled) return;
        entry.settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.abort) entry.signal?.removeEventListener('abort', entry.abort);
        const index = queue.indexOf(entry);
        if (index !== -1) queue.splice(index, 1);
        if (queue.length === 0) interactions.delete(groupId);
        else void send(groupId, queue[0].prompt, { replyTo: replyTarget(groupId) });
        entry.resolve(value);
      };
      entry.settle = settle;
      queue.push(entry);
      interactions.set(groupId, queue);
      if (queue.length === 1) void send(groupId, entry.prompt, { replyTo: replyTarget(groupId) });
      entry.timer = setTimeout(() => settle(entry.onTimeout?.() ?? null), config.interactionTimeoutMs);
      entry.timer.unref?.();
      if (item.signal) {
        entry.abort = () => settle(entry.onCancel?.() ?? null);
        item.signal.addEventListener('abort', entry.abort, { once: true });
      }
    });
  }

  async function ensureAgent(groupId, { createIfMissing = true } = {}) {
    let binding = groupBindings.get(groupId);
    if (!binding) {
      if (!createIfMissing) return null;
      return createSession(groupId);
    }
    if (live.has(binding.sessionId)) return live.get(binding.sessionId).agent;
    const existing = ctx.agents.get(binding.sessionId);
    if (existing) {
      const record = { handle: null, groupId, agent: existing };
      live.set(binding.sessionId, record);
      sessionToGroup.set(binding.sessionId, groupId);
      return existing;
    }
    if (!createIfMissing) return null;
    try {
      const handle = await ctx.agents.resume({
        resumeSessionId: binding.sessionId,
        agentOptions: agentOptions(binding),
        setup: (agentCtx, agent) => registerInteractionHandlers(agentCtx, agent, groupId),
      });
      live.set(binding.sessionId, { handle, groupId, agent: handle.agent });
      sessionToGroup.set(binding.sessionId, groupId);
      if (config.permissionPreset) applyPermission(handle.agent, config.permissionPreset);
      return handle.agent;
    } catch (error) {
      log.warn?.(`[dsh-im-tui] resume ${binding.sessionId} failed: ${error.message}; creating a new session`);
      return createSession(groupId);
    }
  }

  function applyPermission(agent, preset) {
    try {
      ctx.permissionPresets.set(agent.session, preset);
    } catch (error) {
      log.warn?.(`[dsh-im-tui] permission preset ${preset} rejected: ${error.message}`);
    }
  }

  function agentOptions(overrides = {}) {
    const provider = overrides.provider ?? config.provider;
    const model = overrides.model ?? config.model;
    const reasoningEffort = overrides.reasoningEffort ?? config.reasoningEffort;
    if (!provider || !model) return undefined;
    return {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }

  async function createSession(groupId, options = {}) {
    const binding = groupBindings.get(groupId);
    const cwd = options.cwd ?? binding?.cwd ?? config.cwd;
    const sessionId = `im-${randomUUID()}`;
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: agentOptions(options),
      setup: (agentCtx, agent) => registerInteractionHandlers(agentCtx, agent, groupId),
    });
    live.set(sessionId, { handle, groupId, agent: handle.agent });
    sessionToGroup.set(sessionId, groupId);
    const record = await bindings.set(groupId, {
      sessionId,
      cwd,
      provider: options.provider ?? config.provider,
      model: options.model ?? config.model,
      reasoningEffort: options.reasoningEffort ?? config.reasoningEffort,
      groupName: displayGroup(groupId),
    });
    groupBindings.set(groupId, record);
    if (config.permissionPreset) applyPermission(handle.agent, config.permissionPreset);
    return handle.agent;
  }

  async function bindSession(groupId, sessionId, { record } = {}) {
    const agent = await ensureAgentForSession(groupId, sessionId);
    const binding = await bindings.set(groupId, {
      sessionId,
      cwd: record?.header?.cwd ?? groupBindings.get(groupId)?.cwd ?? config.cwd,
      groupName: displayGroup(groupId),
    });
    groupBindings.set(groupId, binding);
    return agent;
  }

  async function ensureAgentForSession(groupId, sessionId) {
    if (live.has(sessionId)) return live.get(sessionId).agent;
    const existing = ctx.agents.get(sessionId);
    if (existing) {
      live.set(sessionId, { handle: null, groupId, agent: existing });
      sessionToGroup.set(sessionId, groupId);
      return existing;
    }
    const handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: agentOptions(groupBindings.get(groupId) ?? {}),
      setup: (agentCtx, agent) => registerInteractionHandlers(agentCtx, agent, groupId),
    });
    live.set(sessionId, { handle, groupId, agent: handle.agent });
    sessionToGroup.set(sessionId, groupId);
    return handle.agent;
  }

  function stripMention(text) {
    if (!account) return String(text ?? '');
    return String(text ?? '').replaceAll(`@${account.username}`, '').trim();
  }

  function formatInbound(message, text) {
    const groupName = displayGroup(message.groupId);
    const lines = [`[群聊 #${groupName}] ${message.senderName ?? '成员'}：${text}`];
    if (message.replyTo) lines.push(`（回复 ${shortId(message.replyTo.senderId)}：${message.replyTo.text}）`);
    return lines.join('\n');
  }

  async function onChatMessage(message) {
    if (!account || message.senderId === account.id) return;
    const sender = message.senderUsername ?? message.senderName;
    if (config.allowedUsers.length && !config.allowedUsers.includes(sender)) {
      log.info?.(`[dsh-im-tui] ignored message from ${sender} (not in allowedUsers)`);
      return;
    }
    lastMessage.set(message.groupId, message.id);

    const queue = interactions.get(message.groupId);
    if (queue?.length) {
      const head = queue[0];
      if (String(message.text).trim() === '/cancel') {
        head.settle(head.onCancel?.() ?? null);
        return;
      }
      const parsed = head.parse(String(message.text));
      if (!parsed) {
        await head.onInvalid?.();
        return;
      }
      head.settle(parsed.value);
      return;
    }

    const mentioned = Array.isArray(message.mentions) && message.mentions.includes(account.id);
    const text = stripMention(message.text);
    if (!text) return;
    if (text.startsWith('/')) {
      await handleCommand(message, text);
      return;
    }
    if (!mentioned && config.requireMention) return;

    try {
      const agent = await ensureAgent(message.groupId);
      if (!agent) return;
      await agent.followup({
        id: randomUUID(),
        content: [{ type: 'text', text: formatInbound(message, text) }],
        source: { kind: 'user' },
      });
    } catch (error) {
      log.warn?.(`[dsh-im-tui] followup failed: ${error.message}`);
      await sendError(message.groupId, `把消息交给 DSH 失败：${error.message}`);
    }
  }

  async function hostCommand(agent, line, groupId) {
    try {
      const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal);
      if (!execution) {
        await send(groupId, `宿主没有注册这个命令：${line.split(/\s+/)[0]}（/help 查看）`);
        return;
      }
      const text = execution.result?.text;
      await send(groupId, text || (execution.result?.kind === 'error' ? '命令失败' : '完成'));
    } catch (error) {
      await sendError(groupId, error.message);
    }
  }

  async function handleCommand(message, line) {
    const groupId = message.groupId;
    const [rawName, ...rest] = line.slice(1).trim().split(/\s+/);
    const command = (rawName ?? '').toLowerCase();
    const argument = rest.join(' ').trim();
    try {
      if (command === 'help') return void (await send(groupId, HELP_TEXT));
      if (command === 'whoami') {
        return void (await send(groupId, `我是 @${account.username}（${account.displayName}），当前群 #${displayGroup(groupId)}`));
      }
      if (command === 'new') {
        const agent = await createSession(groupId);
        return void (await send(groupId, `已新建会话 ${shortId(agent.session.id)}，之后本群消息进入它。`));
      }
      if (command === 'sessions' || command === 'list') {
        const records = await ctx.sessionQuery.listSessions();
        const ids = records.slice(0, 10).map((record) => record.header.id);
        let titles = [];
        try {
          titles = await ctx.sessionQuery.readTitleSnapshots(ids);
        } catch {
          titles = [];
        }
        return void (await send(groupId, formatSessions(records, titles)));
      }
      if (command === 'switch' || command === 'resume') {
        if (!argument) return void (await send(groupId, '用法：/switch <序号|会话id>'));
        let sessionId = argument;
        if (/^\d+$/.test(argument)) {
          const records = await ctx.sessionQuery.listSessions();
          const record = records[Number(argument) - 1];
          if (!record) return void (await send(groupId, '序号超出范围'));
          sessionId = record.header.id;
        }
        await bindSession(groupId, sessionId);
        return void (await send(groupId, `已绑定会话 ${shortId(sessionId)}`));
      }
      const agent = await ensureAgent(groupId);
      if (!agent) return void (await send(groupId, '本群还没有会话，先 /new 或直接 @我 下任务。'));
      if (command === 'status') {
        const current = agent.model.current();
        let permission = '未知';
        try {
          permission = String(ctx.permissionPresets.current(agent.session));
        } catch {
          permission = '未知';
        }
        let cwd = config.cwd;
        try {
          cwd = ctx.workingDirectory.get(agent.session);
        } catch {
          cwd = agent.session.meta?.cwd ?? config.cwd;
        }
        return void (await send(groupId, [
          `会话：${agent.session.id}`,
          `工作区：${cwd}`,
          `模型：${formatModel(current)}`,
          `权限：${permission}`,
          `状态：${agent.status ?? 'idle'}`,
        ].join('\n')));
      }
      if (command === 'workspace' || command === 'ws') {
        if (!argument) {
          const cwd = ctx.workingDirectory.get(agent.session);
          return void (await send(groupId, `当前工作区：${cwd}`));
        }
        const path = isAbsolute(argument) ? argument : resolve(config.cwd, argument);
        if (!isDirectory(path)) return void (await send(groupId, `目录不存在：${path}`));
        const cwd = await ctx.workingDirectory.set(agent, path);
        const binding = groupBindings.get(groupId);
        if (binding) {
          const next = await bindings.set(groupId, { ...binding, cwd });
          groupBindings.set(groupId, next);
        }
        return void (await send(groupId, `工作区已切到：${cwd}`));
      }
      if (command === 'model') {
        if (!argument) return void (await send(groupId, `当前模型：${formatModel(agent.model.current())}`));
        const current = agent.model.current();
        const slash = argument.indexOf('/');
        const provider = slash === -1 ? current?.provider ?? config.provider : argument.slice(0, slash);
        const model = slash === -1 ? argument : argument.slice(slash + 1);
        if (!provider || !model) return void (await send(groupId, '用法：/model provider/model 或 /model <模型id>'));
        agent.model.select({
          provider,
          model,
          ...(current?.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
        });
        return void (await send(groupId, `模型已切换：${provider}/${model}`));
      }
      if (command === 'reasoning' || command === 'effort') {
        if (!argument) return void (await send(groupId, `当前：${formatModel(agent.model.current())}`));
        const current = agent.model.current();
        if (!current) return void (await send(groupId, '还没有可用模型'));
        const effort = /^(default|auto|off|none)$/i.test(argument) ? undefined : argument;
        agent.model.select({
          provider: current.provider,
          model: current.model,
          ...(effort ? { reasoningEffort: effort } : {}),
        });
        return void (await send(groupId, `推理强度已切换：${effort ?? '默认'}`));
      }
      if (command === 'permission' || command === 'perm') {
        if (!argument) {
          const current = String(ctx.permissionPresets.current(agent.session));
          return void (await send(groupId, `当前权限：${current}`));
        }
        ctx.permissionPresets.set(agent.session, argument);
        return void (await send(groupId, `权限已切换：${argument}`));
      }
      if (command === 'stop') {
        agent.cancel('user requested via chat');
        return void (await send(groupId, '已中止当前任务。'));
      }
      if (['goal', 'plan', 'compact', 'clear'].includes(command)) {
        await hostCommand(agent, line, groupId);
        return;
      }
      await send(groupId, `未知命令：/${command}（/help 查看）`);
    } catch (error) {
      log.warn?.(`[dsh-im-tui] command ${command} failed: ${error.message}`);
      await sendError(groupId, error.message);
    }
  }

  client.on('ready', (nextAccount) => {
    account = nextAccount;
    log.info?.(`[dsh-im-tui] ready as @${account.username}`);
    void refreshGroups({ join: true });
  });
  client.on('auth-error', (error) => {
    log.warn?.(`[dsh-im-tui] auth failed: ${error.message}`);
  });
  client.on('message', (message) => {
    void onChatMessage(message).catch((error) => {
      log.warn?.(`[dsh-im-tui] inbound failed: ${error.message}`);
    });
  });
  client.on('group', () => {
    void refreshGroups();
  });

  ctx.on('session/event', (session, event) => {
    const groupId = sessionToGroup.get(session.id);
    if (!groupId) return;
    if (event.type === 'assistant/message') {
      const text = assistantText(event.data?.message);
      if (text) void send(groupId, text, { replyTo: replyTarget(groupId) });
      return;
    }
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      const message = event.data.reason.error?.message ?? '未知错误';
      void send(groupId, `[错误] ${message}`, { replyTo: replyTarget(groupId) });
      return;
    }
    if (event.type === 'tool/call' && config.showToolCalls) {
      const name = event.data?.name ?? 'tool';
      const args = String(event.data?.arguments ?? '').replace(/\s+/g, ' ').slice(0, 120);
      void send(groupId, `[工具] ${name} ${args}`.trim(), { replyTo: replyTarget(groupId) });
    }
  });

  ctx.effect(() => () => {
    client.stop();
    for (const record of live.values()) {
      if (record.handle) void record.handle.dispose().catch(() => {});
    }
    live.clear();
    sessionToGroup.clear();
  });

  client.start();
}
