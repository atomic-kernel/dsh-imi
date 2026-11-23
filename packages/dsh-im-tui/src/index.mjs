import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createChannelAdapter } from './adapters/index.mjs';
import { WindowStore, defaultStateDir } from './windows.mjs';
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

/**
 * Session ids currently driven by this process. The chat server's own
 * window-per-account rule is not enough: two bot windows in one DSH process
 * share ctx.agents, so a session has to be claimed before it is resumed.
 * Cross-process exclusivity is enforced by DSH's JSONL write lease.
 */
const sessionOwners = new Map();
const activeWindowIds = new Set();

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function windowFileName(username) {
  return `${String(username).replace(/[^a-z0-9_-]/gi, '_')}.json`;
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
 * DSH host plugin: one bot account is one single-session chat window.
 *
 * Every DM, group mention and group reply to the bot is merged into the one
 * active session as plain text; the model is not told which chat it came from.
 * Assistant output is sent to the window's current output point: the group
 * where it was last mentioned, or the person who last DMed it.
 */
export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const log = typeof ctx.logger === 'function' ? ctx.logger(name) : console;
  if (!config.username || !config.password) {
    throw new Error('dsh-im-tui: config.username and a password (config.password / passwordEnv / CHAT_BOT_PASSWORD) are required');
  }

  const store = new WindowStore(join(config.stateDir, 'windows', windowFileName(config.username)));
  await store.load();
  let state = store.get();

  const client = createChannelAdapter(config.channel, {
    host: config.server.host,
    port: config.server.port,
    username: config.username,
    password: config.password,
    logger: log,
  });

  /** groupId -> { name, memberCount } */
  const groupCache = new Map();
  /** source key -> last inbound message id */
  const lastInbound = new Map();
  /** window-wide approval/question queue */
  const interactionQueue = [];

  let account = null;
  let active = null; // { sessionId, handle, agent }
  let currentSource = null;
  let initPromise = null;
  let persistChain = Promise.resolve();
  let commandChain = Promise.resolve();
  let closed = false;
  let cancellingInteractions = false;

  function sourceKey(source) {
    if (!source) return null;
    return source.kind === 'dm' ? `dm:${source.conversationId}` : `group:${source.groupId}`;
  }

  function displayGroup(groupId) {
    return groupCache.get(groupId)?.name ?? shortId(groupId);
  }

  function normalizeSource(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.kind === 'group' && typeof raw.groupId === 'string') {
      return {
        kind: 'group',
        groupId: raw.groupId,
        name: typeof raw.name === 'string' && raw.name
          ? raw.name
          : (groupCache.get(raw.groupId)?.name ?? null),
      };
    }
    if (raw.kind === 'dm' && typeof raw.conversationId === 'string') {
      return {
        kind: 'dm',
        conversationId: raw.conversationId,
        peerId: raw.peerId ?? null,
        username: raw.username ?? null,
        displayName: raw.displayName ?? null,
      };
    }
    return null;
  }

  function describeSource(source) {
    if (!source) return '未设置';
    if (source.kind === 'group') return `群 #${source.name ?? displayGroup(source.groupId)}`;
    return `私聊 @${source.username ?? shortId(source.peerId ?? '')}`;
  }

  currentSource = normalizeSource(state.source);

  function persist() {
    state = {
      ...state,
      source: currentSource,
      updatedAt: new Date().toISOString(),
    };
    const snapshot = { ...state };
    persistChain = persistChain
      .then(() => store.set(snapshot))
      .catch((error) => {
        log.warn?.(`[dsh-im-tui] persist window failed: ${error.message}`);
      });
    return persistChain;
  }

  function setSource(next) {
    const normalized = normalizeSource(next);
    if (!normalized) return currentSource;
    const changed = JSON.stringify(normalized) !== JSON.stringify(currentSource);
    currentSource = normalized;
    state = { ...state, source: normalized };
    if (changed) void persist();
    return currentSource;
  }

  function rememberSource(source, message) {
    const key = sourceKey(source);
    if (key && message?.id) lastInbound.set(key, message.id);
  }

  async function refreshGroups({ join = false } = {}) {
    try {
      const groups = await client.listGroups();
      for (const group of groups) {
        groupCache.set(group.id, { name: group.name, memberCount: group.memberCount });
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

  function agentOptions(overrides = {}) {
    const provider = overrides.provider ?? state.provider ?? config.provider;
    const model = overrides.model ?? state.model ?? config.model;
    const reasoningEffort = overrides.reasoningEffort ?? state.reasoningEffort ?? config.reasoningEffort;
    if (!provider || !model) return undefined;
    return {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }

  function applyPermission(agent, preset) {
    if (!preset) return;
    try {
      ctx.permissionPresets.set(agent.session, preset);
    } catch (error) {
      log.warn?.(`[dsh-im-tui] permission preset ${preset} rejected: ${error.message}`);
    }
  }

  function isSessionOwnedError(error) {
    const text = `${error?.name ?? ''} ${error?.message ?? ''}`;
    return /SessionAlreadyOwned|already owned/i.test(text);
  }

  async function disposeRecord(record) {
    if (!record) return;
    if (sessionOwners.get(record.sessionId) === config.username) {
      sessionOwners.delete(record.sessionId);
    }
    try {
      await record.handle?.dispose();
    } catch (error) {
      log.warn?.(`[dsh-im-tui] dispose ${shortId(record.sessionId)} failed: ${error.message}`);
    }
  }

  function cancelAllInteractions() {
    cancellingInteractions = true;
    try {
      for (const entry of [...interactionQueue]) {
        entry.settle(entry.onCancel?.() ?? null);
      }
    } finally {
      cancellingInteractions = false;
    }
  }

  async function activateCreate() {
    const cwd = isDirectory(state.cwd ?? '') ? state.cwd : config.cwd;
    const sessionId = `im-${randomUUID()}`;
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: agentOptions(),
      setup: (agentCtx) => registerInteractionHandlers(agentCtx),
    });
    const old = active;
    active = { sessionId, handle, agent: handle.agent };
    sessionOwners.set(sessionId, config.username);
    cancelAllInteractions();
    if (old) await disposeRecord(old);
    state = { ...state, sessionId, cwd, lastError: null };
    applyPermission(handle.agent, state.permissionPreset ?? config.permissionPreset);
    return active;
  }

  async function activateResume(sessionId) {
    if (active?.sessionId === sessionId) return active;
    const owner = sessionOwners.get(sessionId);
    if (owner && owner !== config.username) {
      throw new Error(`会话 ${shortId(sessionId)} 正被窗口 ${owner} 使用`);
    }
    if (ctx.agents.get(sessionId)) {
      throw new Error(`会话 ${shortId(sessionId)} 已被其他窗口占用`);
    }

    sessionOwners.set(sessionId, config.username);
    let handle;
    try {
      handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: agentOptions(),
        setup: (agentCtx) => registerInteractionHandlers(agentCtx),
      });
    } catch (error) {
      if (sessionOwners.get(sessionId) === config.username) sessionOwners.delete(sessionId);
      if (isSessionOwnedError(error)) {
        throw new Error(`会话 ${shortId(sessionId)} 正被其他窗口/进程使用`);
      }
      throw error;
    }

    const old = active;
    active = { sessionId, handle, agent: handle.agent };
    cancelAllInteractions();
    if (old) await disposeRecord(old);

    let cwd = config.cwd;
    try {
      cwd = ctx.workingDirectory.get(handle.agent.session);
    } catch {
      cwd = state.cwd ?? config.cwd;
    }
    state = { ...state, sessionId, cwd, lastError: null };
    applyPermission(handle.agent, state.permissionPreset ?? config.permissionPreset);
    return active;
  }

  function ensureStarted() {
    if (!initPromise) {
      initPromise = (async () => {
        if (!state.sessionId) return;
        try {
          await activateResume(state.sessionId);
        } catch (error) {
          state = { ...state, lastError: error.message };
          log.warn?.(`[dsh-im-tui] resume ${shortId(state.sessionId)} failed: ${error.message}`);
        }
      })();
    }
    return initPromise;
  }

  async function sendTo(target, text, { replyTo } = {}) {
    if (!target || closed) return null;
    const chunks = chunkText(text, config.maxReplyChars);
    let first = null;
    for (const chunk of chunks) {
      try {
        const message = target.kind === 'dm'
          ? await client.sendDirect(target.conversationId, chunk, replyTo)
          : await client.sendMessage(target.groupId, chunk, replyTo);
        if (!first) first = message;
      } catch (error) {
        log.warn?.(`[dsh-im-tui] send failed: ${error.message}`);
        break;
      }
    }
    return first;
  }

  async function sendCurrent(text) {
    const target = currentSource;
    if (!target) {
      log.warn?.('[dsh-im-tui] no output source');
      return null;
    }
    return sendTo(target, text, { replyTo: lastInbound.get(sourceKey(target)) });
  }

  async function sendError(text) {
    await sendCurrent(`[错误] ${text}`);
  }

  function enqueueInteraction(item) {
    if (!currentSource) return Promise.resolve(item.onTimeout?.() ?? null);
    if (item.signal?.aborted) return Promise.resolve(item.onCancel?.() ?? null);
    return new Promise((resolvePromise) => {
      const entry = {
        ...item,
        settled: false,
        resolve: resolvePromise,
        timer: null,
        abort: null,
        settle: null,
      };
      const settle = (value) => {
        if (entry.settled) return;
        entry.settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.abort) item.signal?.removeEventListener('abort', entry.abort);
        const index = interactionQueue.indexOf(entry);
        if (index !== -1) interactionQueue.splice(index, 1);
        if (!cancellingInteractions && interactionQueue.length) {
          void sendCurrent(interactionQueue[0].prompt);
        }
        entry.resolve(value);
      };
      entry.settle = settle;
      interactionQueue.push(entry);
      if (interactionQueue.length === 1) void sendCurrent(entry.prompt);
      entry.timer = setTimeout(() => settle(entry.onTimeout?.() ?? null), config.interactionTimeoutMs);
      entry.timer.unref?.();
      if (item.signal) {
        entry.abort = () => settle(entry.onCancel?.() ?? null);
        item.signal.addEventListener('abort', entry.abort, { once: true });
      }
    });
  }

  function consumeInteraction(text) {
    const head = interactionQueue[0];
    if (!head) return false;
    if (text.trim() === '/cancel') {
      head.settle(head.onCancel?.() ?? null);
      return true;
    }
    let parsed = null;
    try {
      parsed = head.parse(text);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      void head.onInvalid?.();
      return true;
    }
    head.settle(parsed.value);
    return true;
  }

  function registerInteractionHandlers(agentCtx) {
    agentCtx.on('approval/request', async (request) => {
      const decision = await enqueueInteraction({
        kind: 'approval',
        prompt: formatApproval(request),
        parse: (text) => {
          if (YES.test(text)) return { value: 'allowed-once' };
          if (NO.test(text)) return { value: 'rejected' };
          return null;
        },
        onInvalid: () => sendCurrent('请回复「允许」或「拒绝」。'),
        onCancel: () => 'cancelled',
        onTimeout: () => 'cancelled',
        signal: request.signal,
      });
      return decision ?? 'unavailable';
    });

    agentCtx.on('user-questions/request', async (request) => {
      const answers = [];
      const asked = request.questions ?? [];
      for (let index = 0; index < asked.length; index += 1) {
        const question = asked[index];
        const answer = await enqueueInteraction({
          kind: 'question',
          prompt: formatQuestion(question, index, asked.length),
          parse: (text) => {
            const parsed = parseQuestionAnswer(text, question);
            return parsed ? { value: parsed } : null;
          },
          onInvalid: () => sendCurrent('这个回复不在选项里，请再回一次（序号或选项文字）。'),
          onCancel: () => ({ id: question.id, selected: [] }),
          onTimeout: () => ({ id: question.id, selected: [] }),
          signal: request.signal,
        });
        answers.push(answer ?? { id: question.id, selected: [] });
      }
      return { answers };
    });
  }

  function stripMention(text) {
    if (!account) return String(text ?? '');
    return String(text ?? '').replaceAll(`@${account.username}`, '').trim();
  }

  async function deliver(text) {
    if (!active) {
      const pending = state.sessionId
        ? `\n待恢复会话：${shortId(state.sessionId)}${state.lastError ? `（${state.lastError}）` : ''}`
        : '';
      await sendCurrent(`没有活动会话。发 /new 新建，或 /resume <会话id|序号> 恢复。${pending}`);
      return;
    }
    try {
      await active.agent.followup({
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      });
    } catch (error) {
      log.warn?.(`[dsh-im-tui] followup failed: ${error.message}`);
      await sendError(`把消息交给 DSH 失败：${error.message}`);
    }
  }

  async function onGroupMessage(message) {
    if (!account || closed || message.senderId === account.id) return;
    const sender = message.senderUsername ?? message.senderName;
    if (config.allowedUsers.length && !config.allowedUsers.includes(sender)) {
      log.info?.(`[dsh-im-tui] ignored message from ${sender} (not in allowedUsers)`);
      return;
    }

    const mentioned = Array.isArray(message.mentions) && message.mentions.includes(account.id);
    const replyToMe = message.replyTo?.senderId === account.id;
    if (!mentioned && !replyToMe && config.requireMention) return;

    const groupSource = normalizeSource({
      kind: 'group',
      groupId: message.groupId,
      name: groupCache.get(message.groupId)?.name ?? null,
    });
    // Every addressed group message is input and moves the output point:
    // mention, reply to the bot, or any message when requireMention is off.
    setSource(groupSource);
    rememberSource(groupSource, message);

    const text = stripMention(message.text);
    if (!text) return;
    if (consumeInteraction(text)) return;
    await ensureStarted();
    if (text.startsWith('/')) {
      await handleCommand(text);
      return;
    }
    await deliver(text);
  }

  async function onDirectMessage(data) {
    if (!account || closed) return;
    const conversation = data?.conversation;
    const message = data?.message;
    if (!conversation || !message || message.senderId === account.id) return;
    const sender = message.senderUsername ?? message.senderName;
    if (config.allowedUsers.length && !config.allowedUsers.includes(sender)) {
      log.info?.(`[dsh-im-tui] ignored DM from ${sender} (not in allowedUsers)`);
      return;
    }

    const dmSource = normalizeSource({
      kind: 'dm',
      conversationId: conversation.id,
      peerId: conversation.peer?.id ?? null,
      username: conversation.peer?.username ?? null,
      displayName: conversation.peer?.displayName ?? null,
    });
    setSource(dmSource);
    rememberSource(dmSource, message);

    const text = String(message.text ?? '').trim();
    if (!text) return;
    if (consumeInteraction(text)) return;
    await ensureStarted();
    if (text.startsWith('/')) {
      await handleCommand(text);
      return;
    }
    await deliver(text);
  }

  async function listSessions() {
    const records = await ctx.sessionQuery.listSessions();
    const ids = records.slice(0, 10).map((record) => record.header.id);
    let titles = [];
    try {
      titles = await ctx.sessionQuery.readTitleSnapshots(ids);
    } catch {
      titles = [];
    }
    let text = formatSessions(records, titles);
    if (active) text += `\n当前会话：${active.sessionId}`;
    else if (state.sessionId) {
      text += `\n待恢复会话：${state.sessionId}${state.lastError ? `（${state.lastError}）` : ''}`;
    }
    await sendCurrent(text);
  }

  function statusText() {
    const lines = [`窗口：@${config.username}`, `输出点：${describeSource(currentSource)}`];
    if (!active) {
      lines.push('会话：无');
      if (state.sessionId) {
        lines.push(`待恢复会话：${state.sessionId}${state.lastError ? `（${state.lastError}）` : ''}`);
      }
      lines.push('用 /new 新建，或 /resume <会话id|序号> 恢复。');
      return lines.join('\n');
    }

    let cwd = state.cwd ?? config.cwd;
    try {
      cwd = ctx.workingDirectory.get(active.agent.session);
    } catch {
      cwd = active.agent.session.meta?.cwd ?? config.cwd;
    }
    let permission = '未知';
    try {
      permission = String(ctx.permissionPresets.current(active.agent.session));
    } catch {
      permission = '未知';
    }
    lines.push(
      `会话：${active.sessionId}`,
      `工作区：${cwd}`,
      `模型：${formatModel(active.agent.model.current())}`,
      `权限：${permission}`,
      `状态：${active.agent.status ?? 'idle'}`,
      `占用：${sessionOwners.get(active.sessionId) ?? '未知'}`,
    );
    return lines.join('\n');
  }

  async function hostCommand(agent, line) {
    try {
      const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal);
      if (!execution) {
        await sendCurrent(`宿主没有注册这个命令：${line.split(/\s+/)[0]}（/help 查看）`);
        return;
      }
      const text = execution.result?.text;
      await sendCurrent(text || (execution.result?.kind === 'error' ? '命令失败' : '完成'));
    } catch (error) {
      await sendError(error.message);
    }
  }

  async function newSession() {
    try {
      const record = await activateCreate();
      await persist();
      await sendCurrent(`已新建会话 ${shortId(record.sessionId)}。之后所有输入都进入它。`);
    } catch (error) {
      log.warn?.(`[dsh-im-tui] new session failed: ${error.message}`);
      await sendError(`新建会话失败：${error.message}`);
    }
  }

  async function resumeFromCommand(argument) {
    if (!argument) {
      await sendCurrent('用法：/resume <会话id|序号>（/sessions 查看）');
      return;
    }
    let sessionId = argument;
    if (/^\d+$/.test(argument)) {
      const records = await ctx.sessionQuery.listSessions();
      const record = records[Number(argument) - 1];
      if (!record) {
        await sendCurrent('序号超出范围');
        return;
      }
      sessionId = record.header.id;
    }
    if (active?.sessionId === sessionId) {
      await sendCurrent(`当前已经是会话 ${shortId(sessionId)}`);
      return;
    }
    try {
      await activateResume(sessionId);
      await persist();
      await sendCurrent(`已切换到会话 ${shortId(sessionId)}。`);
    } catch (error) {
      log.warn?.(`[dsh-im-tui] resume ${shortId(sessionId)} failed: ${error.message}`);
      await sendError(`切换会话失败：${error.message}`);
    }
  }

  async function exitSession() {
    if (!active) {
      if (state.sessionId) {
        state = { ...state, sessionId: null, lastError: null };
        await persist();
        await sendCurrent('已清除待恢复会话。发 /new 新建，或 /resume <会话id|序号> 恢复。');
      } else {
        await sendCurrent('没有活动会话。');
      }
      return;
    }
    const old = active;
    active = null;
    cancelAllInteractions();
    await disposeRecord(old);
    state = { ...state, sessionId: null, lastError: null };
    await persist();
    await sendCurrent(`已退出会话 ${shortId(old.sessionId)}。发 /new 或 /resume 继续。`);
  }

  function handleCommand(line) {
    const task = commandChain.then(
      () => handleCommandNow(line),
      () => handleCommandNow(line),
    );
    commandChain = task.then(() => undefined, () => undefined);
    return task;
  }

  async function handleCommandNow(line) {
    const [rawName, ...rest] = line.slice(1).trim().split(/\s+/);
    const command = (rawName ?? '').toLowerCase();
    const argument = rest.join(' ').trim();
    try {
      if (command === 'help') return void (await sendCurrent(HELP_TEXT));
      if (command === 'whoami') {
        return void (await sendCurrent(`我是 @${account.username}（${account.displayName}），窗口 ${config.username}`));
      }
      if (command === 'new') return await newSession();
      if (command === 'resume') return await resumeFromCommand(argument);
      if (command === 'exit') return await exitSession();
      if (command === 'sessions' || command === 'list') return await listSessions();
      if (command === 'status') return void (await sendCurrent(statusText()));
      if (command === 'cancel') return void (await sendCurrent('没有待处理的审批/问答。'));

      if (!active) {
        return void (await sendCurrent('没有活动会话。发 /new 新建，或 /resume <会话id|序号> 恢复。'));
      }

      if (command === 'workspace' || command === 'ws') {
        if (!argument) {
          const cwd = ctx.workingDirectory.get(active.agent.session);
          return void (await sendCurrent(`当前工作区：${cwd}`));
        }
        const base = state.cwd ?? config.cwd;
        const path = isAbsolute(argument) ? argument : resolve(base, argument);
        if (!isDirectory(path)) return void (await sendCurrent(`目录不存在：${path}`));
        const cwd = await ctx.workingDirectory.set(active.agent, path);
        state = { ...state, cwd };
        await persist();
        return void (await sendCurrent(`工作区已切到：${cwd}`));
      }
      if (command === 'model') {
        if (!argument) return void (await sendCurrent(`当前模型：${formatModel(active.agent.model.current())}`));
        const current = active.agent.model.current();
        const slash = argument.indexOf('/');
        const provider = slash === -1 ? current?.provider ?? config.provider : argument.slice(0, slash);
        const model = slash === -1 ? argument : argument.slice(slash + 1);
        if (!provider || !model) {
          return void (await sendCurrent('用法：/model provider/model 或 /model <模型id>'));
        }
        const selection = {
          provider,
          model,
          ...(current?.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
        };
        active.agent.model.select(selection);
        state = {
          ...state,
          provider,
          model,
          reasoningEffort: selection.reasoningEffort ?? null,
        };
        await persist();
        return void (await sendCurrent(`模型已切换：${provider}/${model}`));
      }
      if (command === 'reasoning' || command === 'effort') {
        if (!argument) return void (await sendCurrent(`当前：${formatModel(active.agent.model.current())}`));
        const current = active.agent.model.current();
        if (!current) return void (await sendCurrent('还没有可用模型'));
        const effort = /^(default|auto|off|none)$/i.test(argument) ? undefined : argument;
        active.agent.model.select({
          provider: current.provider,
          model: current.model,
          ...(effort ? { reasoningEffort: effort } : {}),
        });
        state = { ...state, reasoningEffort: effort ?? null };
        await persist();
        return void (await sendCurrent(`推理强度已切换：${effort ?? '默认'}`));
      }
      if (command === 'permission' || command === 'perm') {
        if (!argument) {
          const current = String(ctx.permissionPresets.current(active.agent.session));
          return void (await sendCurrent(`当前权限：${current}`));
        }
        ctx.permissionPresets.set(active.agent.session, argument);
        state = { ...state, permissionPreset: argument };
        await persist();
        return void (await sendCurrent(`权限已切换：${argument}`));
      }
      if (command === 'stop') {
        active.agent.cancel('user requested via chat');
        return void (await sendCurrent('已中止当前任务。'));
      }
      if (command === 'goal' || command === 'plan' || command === 'compact') {
        await hostCommand(active.agent, line);
        return;
      }
      await sendCurrent(`未知命令：/${command}（/help 查看）`);
    } catch (error) {
      log.warn?.(`[dsh-im-tui] command ${command} failed: ${error.message}`);
      await sendError(error.message);
    }
  }

  client.on('ready', (nextAccount) => {
    account = nextAccount;
    log.info?.(`[dsh-im-tui] ready as @${account.username}; window ${config.username}`);
    void ensureStarted();
    void refreshGroups({ join: true });
  });
  client.on('auth-error', (error) => {
    log.warn?.(`[dsh-im-tui] auth failed: ${error.message}`);
  });
  client.on('message', (message) => {
    void onGroupMessage(message).catch((error) => {
      log.warn?.(`[dsh-im-tui] inbound group failed: ${error.message}`);
    });
  });
  client.on('dm-message', (data) => {
    void onDirectMessage(data).catch((error) => {
      log.warn?.(`[dsh-im-tui] inbound DM failed: ${error.message}`);
    });
  });
  client.on('group', () => {
    void refreshGroups();
  });

  ctx.on('session/event', (session, event) => {
    if (!active || session.id !== active.sessionId) return;
    if (event.type === 'assistant/message') {
      const text = assistantText(event.data?.message);
      if (text) void sendCurrent(text);
      return;
    }
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      const message = event.data.reason.error?.message ?? '未知错误';
      void sendCurrent(`[错误] ${message}`);
      return;
    }
    if (event.type === 'tool/call' && config.showToolCalls) {
      const tool = event.data?.name ?? 'tool';
      const args = String(event.data?.arguments ?? '').replace(/\s+/g, ' ').slice(0, 120);
      void sendCurrent(`[工具] ${tool} ${args}`.trim());
    }
  });

  if (activeWindowIds.has(config.username)) {
    throw new Error(`dsh-im-tui: window ${config.username} is already running in this process`);
  }
  activeWindowIds.add(config.username);

  ctx.effect(() => () => {
    closed = true;
    activeWindowIds.delete(config.username);
    cancelAllInteractions();
    client.stop();
    const record = active;
    active = null;
    if (record) {
      if (sessionOwners.get(record.sessionId) === config.username) {
        sessionOwners.delete(record.sessionId);
      }
      void record.handle?.dispose().catch((error) => {
        log.warn?.(`[dsh-im-tui] dispose on unload failed: ${error.message}`);
      });
    }
    // Keep state.sessionId so the next process start can resume it.
    void persist();
  });

  client.start();
}
