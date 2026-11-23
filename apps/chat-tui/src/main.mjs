#!/usr/bin/env node
import { StringDecoder } from 'node:string_decoder';
import { parseAddress } from '../../../packages/protocol/index.mjs';
import { openSession } from './client.mjs';
import { renderScreen } from './render.mjs';
import { drawFrame, enterFullscreen, leaveFullscreen, parseKeys } from './term.mjs';

function parseArgs(argv) {
  const args = { server: '127.0.0.1:7474', user: '', pass: '', register: false, display: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const value = argv[i + 1];
    if (item === '--server') { args.server = value; i += 1; }
    else if (item === '--user') { args.user = value; i += 1; }
    else if (item === '--pass') { args.pass = value; i += 1; }
    else if (item === '--display') { args.display = value; i += 1; }
    else if (item === '--register') { args.register = true; }
    else if (item === '--help' || item === '-h') { args.help = true; }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`TUI office chat client

Usage:
  node apps/chat-tui/src/main.mjs --server 127.0.0.1:7474 --user alice --pass pass1234
  node apps/chat-tui/src/main.mjs --register --user bob --display 鲍勃 --pass pass5678

Flags:
  --server <host:port>   chat server (default 127.0.0.1:7474)
  --user <name>          skip the username prompt
  --pass <password>      skip the password prompt
  --display <name>       display name for --register
  --register             create the account instead of logging in

Keys:
  Tab focus · ↑/↓ select · Enter send/open · r reply · Ctrl+U clear input · Esc cancel reply · Ctrl+C quit
Commands:
  /help /groups /create <name> /join <id|#> /invite <user> /open <#>
  /dm <user> /dms /members /whoami /clear /quit
`);
  process.exit(0);
}

const address = parseAddress(args.server);

let session;
try {
  session = await openSession({
    address,
    user: args.user,
    pass: args.pass,
    register: args.register,
    displayName: args.display,
  });
} catch (error) {
  console.error(`\n登录失败：${error.message}`);
  process.exit(1);
}

const { connection, account } = session;
const state = {
  account,
  address: `${address.host}:${address.port}`,
  groups: [],
  groupIndex: 0,
  currentGroup: null,
  directs: [],
  directIndex: 0,
  currentDirect: null,
  kind: null,
  members: [],
  messages: [],
  selectedIndex: 0,
  follow: true,
  unread: {},
  unreadDirects: {},
  input: '',
  replyTarget: null,
  focus: 'input',
  status: '已连接',
  statusLevel: 'info',
  sentHistory: [],
  historyIndex: -1,
};

let stdoutColumns = process.stdout.columns || 80;
let stdoutRows = process.stdout.rows || 24;
let renderQueued = false;
let closing = false;
let ready = false;
let systemSeq = 0;

function setStatus(text, level = 'info') {
  state.status = text;
  state.statusLevel = level;
  requestRender();
}

function refreshLayoutSize() {
  stdoutColumns = process.stdout.columns || 80;
  stdoutRows = process.stdout.rows || 24;
}

function requestRender() {
  if (renderQueued || closing || !ready) return;
  renderQueued = true;
  setImmediate(() => {
    renderQueued = false;
    if (closing) return;
    try {
      drawFrame(renderScreen(state, { columns: stdoutColumns, rows: stdoutRows }));
    } catch (error) {
      // A render failure must never kill the chat.
      setStatus(`渲染错误：${error.message}`, 'error');
    }
  });
}

function pushSystem(text) {
  systemSeq += 1;
  state.messages.push({
    id: `local-${systemSeq}`,
    senderId: 'system',
    senderName: '系统',
    text,
    mentions: [],
    replyTo: null,
    createdAt: new Date().toISOString(),
  });
  state.follow = true;
  state.selectedIndex = state.messages.length - 1;
  requestRender();
}

function applyGroups(groups, { keepCurrent = true } = {}) {
  const currentId = keepCurrent ? state.currentGroup?.id : null;
  state.groups = groups;
  if (currentId) {
    const index = groups.findIndex((g) => g.id === currentId);
    if (index !== -1) state.groupIndex = index;
    else state.groupIndex = Math.min(state.groupIndex, Math.max(0, groups.length - 1));
    const current = groups.find((g) => g.id === currentId);
    if (current) state.currentGroup = { ...state.currentGroup, ...current };
  } else if (state.groupIndex >= groups.length) {
    state.groupIndex = Math.max(0, groups.length - 1);
  }
  requestRender();
}

async function refreshGroups() {
  try {
    const { groups } = await connection.request('groups.list');
    applyGroups(groups);
  } catch (error) {
    setStatus(`刷新群组失败：${error.message}`, 'error');
  }
}

function applyDirects(directs, { keepCurrent = true } = {}) {
  const currentId = keepCurrent ? state.currentDirect?.id : null;
  state.directs = directs;
  if (currentId) {
    const index = directs.findIndex((d) => d.id === currentId);
    if (index !== -1) {
      state.directIndex = index;
      state.currentDirect = { ...state.currentDirect, ...directs[index] };
    } else {
      state.directIndex = Math.min(state.directIndex, Math.max(0, directs.length - 1));
    }
  } else if (state.directIndex >= directs.length) {
    state.directIndex = Math.max(0, directs.length - 1);
  }
  requestRender();
}

async function refreshDirects() {
  try {
    const { conversations } = await connection.request('dm.list');
    applyDirects(conversations);
  } catch (error) {
    setStatus(`刷新私聊失败：${error.message}`, 'error');
  }
}

function upsertDirect(conversation) {
  if (!conversation) return -1;
  const index = state.directs.findIndex((d) => d.id === conversation.id);
  if (index === -1) {
    state.directs.push(conversation);
    return state.directs.length - 1;
  }
  state.directs[index] = { ...state.directs[index], ...conversation };
  return index;
}

async function openGroup(group) {
  if (!group) return;
  try {
    let target = group;
    if (!target.joined) {
      const joined = await connection.request('groups.join', { groupId: target.id });
      target = joined.group;
    }
    const data = await connection.request('groups.open', {
      groupId: target.id,
      limit: 100,
    });
    state.currentGroup = data.group;
    state.currentDirect = null;
    state.kind = 'group';
    state.members = data.members;
    state.messages = data.messages;
    state.selectedIndex = Math.max(0, data.messages.length - 1);
    state.follow = true;
    state.unread[target.id] = 0;
    state.replyTarget = null;
    const index = state.groups.findIndex((g) => g.id === target.id);
    if (index !== -1) state.groups[index] = { ...state.groups[index], ...data.group, joined: true };
    setStatus(`已打开 #${target.name}`);
  } catch (error) {
    setStatus(`打开群组失败：${error.message}`, 'error');
  }
}

/**
 * Open (or create) a one-to-one conversation. The server accepts a username,
 * an account id, or an existing conversation id.
 */
async function openDirect(target) {
  if (!target) return;
  try {
    const payload = target.conversationId
      ? { conversationId: target.conversationId }
      : target.username
        ? { username: String(target.username).replace(/^@/, '') }
        : { accountId: target.accountId ?? target.peer?.id };
    const data = await connection.request('dm.open', { ...payload, limit: 100 });
    const conversation = data.conversation;
    state.currentDirect = conversation;
    state.currentGroup = null;
    state.kind = 'dm';
    state.members = [conversation.peer, state.account];
    state.messages = data.messages;
    state.selectedIndex = Math.max(0, data.messages.length - 1);
    state.follow = true;
    state.unreadDirects[conversation.id] = 0;
    state.replyTarget = null;
    const index = upsertDirect(conversation);
    if (index !== -1) state.directIndex = index;
    setStatus(`私聊 ${conversation.peer.displayName} (@${conversation.peer.username})`);
    requestRender();
  } catch (error) {
    setStatus(`打开私聊失败：${error.message}`, 'error');
  }
}

async function inviteToGroup(username) {
  if (!state.currentGroup) {
    setStatus('先打开一个群组', 'error');
    return;
  }
  const name = String(username ?? '').replace(/^@/, '').trim();
  if (!name) {
    setStatus('用法：/invite <用户名>', 'error');
    return;
  }
  try {
    const { group } = await connection.request('groups.invite', {
      groupId: state.currentGroup.id,
      username: name,
    });
    state.currentGroup = { ...state.currentGroup, ...group };
    const data = await connection.request('groups.open', { groupId: group.id, limit: 100 });
    state.currentGroup = data.group;
    state.members = data.members;
    setStatus(`已把 @${name} 加入 #${group.name}（${group.memberCount} 人）`);
    await refreshGroups();
  } catch (error) {
    setStatus(`邀请失败：${error.message}`, 'error');
  }
}

async function sendMessage(text) {
  if (state.kind === 'dm' && state.currentDirect) {
    try {
      await connection.request('dm.send', {
        conversationId: state.currentDirect.id,
        text,
        replyTo: state.replyTarget?.id,
      });
      state.input = '';
      state.replyTarget = null;
      state.follow = true;
      state.selectedIndex = Math.max(0, state.messages.length - 1);
      setStatus(`已发送给 @${state.currentDirect.peer.username}`);
    } catch (error) {
      setStatus(`发送失败：${error.message}`, 'error');
    }
    return;
  }
  if (!state.currentGroup) {
    setStatus('先打开一个群组或私聊', 'error');
    return;
  }
  try {
    await connection.request('messages.send', {
      groupId: state.currentGroup.id,
      text,
      replyTo: state.replyTarget?.id,
    });
    state.input = '';
    state.replyTarget = null;
    state.follow = true;
    state.selectedIndex = Math.max(0, state.messages.length - 1);
    setStatus('已发送');
  } catch (error) {
    setStatus(`发送失败：${error.message}`, 'error');
  }
}

function mentionCompletion() {
  const match = state.input.match(/@([a-z0-9_-]*)$/);
  if (!match) return false;
  const partial = match[1];
  const candidates = state.members.filter((m) => m.username.startsWith(partial));
  if (candidates.length === 0) {
    setStatus('没有匹配的成员', 'error');
    return true;
  }
  if (candidates.length === 1) {
    state.input = state.input.slice(0, match.index) + '@' + candidates[0].username + ' ';
    setStatus(`补全 @${candidates[0].username}`);
    return true;
  }
  setStatus('候选：' + candidates.slice(0, 6).map((m) => '@' + m.username).join(' '));
  return true;
}

async function handleCommand(line) {
  const [name, ...rest] = line.slice(1).trim().split(/\s+/);
  const argument = rest.join(' ');
  switch (name) {
    case 'help':
      pushSystem(
        '命令：/groups 群列表 · /create <群名> · /join <序号|id> · /invite <用户名> · /open <序号>\n' +
          '      /dm <用户名> 开私聊 · /dms 私聊列表 · /members · /whoami · /clear · /quit\n' +
          '私聊：每句话都只发给对方，不能 @；发送或按 r 引用回复即可。\n' +
          '群聊：至少 2 人，可以用 @用户名 提到成员，也可以引用回复。\n' +
          '按键：Tab 切换焦点 · ↑↓ 选择 · Enter 发送/打开 · r 回复 · Esc 取消 · Ctrl+U 清空输入 · Ctrl+C 退出\n' +
          '发以 / 开头的普通消息请写 //开头',
      );
      return;
    case 'groups':
      await refreshGroups();
      setStatus('群组已刷新');
      return;
    case 'dms':
      await refreshDirects();
      setStatus('私聊已刷新');
      return;
    case 'dm': {
      if (!argument) return setStatus('用法：/dm <用户名>', 'error');
      await openDirect({ username: argument });
      return;
    }
    case 'create':
      if (!argument) return setStatus('用法：/create <群名>', 'error');
      try {
        const { group } = await connection.request('groups.create', { name: argument });
        await refreshGroups();
        await openGroup({ ...group, joined: true });
        setStatus(`已建群 #${group.name}；用 /invite <用户名> 拉人后即可聊天`);
      } catch (error) {
        setStatus(`建群失败：${error.message}`, 'error');
      }
      return;
    case 'join': {
      if (!argument) return setStatus('用法：/join <序号|群id>', 'error');
      const byIndex = state.groups[Number(argument) - 1];
      const group = byIndex ?? state.groups.find((g) => g.id === argument);
      if (!group) return setStatus('找不到这个群', 'error');
      await openGroup(group);
      return;
    }
    case 'invite':
      await inviteToGroup(argument);
      return;
    case 'open': {
      const group = state.groups[Number(argument) - 1];
      if (!group) return setStatus('用法：/open <群组序号>', 'error');
      await openGroup(group);
      return;
    }
    case 'members':
      if (state.kind === 'dm' && state.currentDirect) {
        pushSystem(`私聊：${state.account.displayName} (@${state.account.username}) ↔ ${state.currentDirect.peer.displayName} (@${state.currentDirect.peer.username})`);
        return;
      }
      if (!state.currentGroup) return setStatus('先打开一个群组', 'error');
      pushSystem(state.members.map((m) => `${m.displayName} (@${m.username})`).join('、'));
      return;
    case 'whoami':
      pushSystem(`${account.displayName} (@${account.username}) · ${state.address}`);
      return;
    case 'clear':
      state.messages = [];
      state.selectedIndex = 0;
      state.follow = true;
      setStatus('本地视图已清空（服务器历史仍保留）');
      return;
    case 'quit':
    case 'exit':
      quit();
      return;
    default:
      setStatus(`未知命令：/${name}（/help 查看）`, 'error');
  }
}

async function submit() {
  const text = state.input.trim();
  if (!text) return;
  if (text.startsWith('//')) {
    await sendMessage(text.slice(1));
    return;
  }
  if (text.startsWith('/')) {
    state.input = '';
    state.sentHistory.push(text);
    state.historyIndex = -1;
    await handleCommand(text);
    return;
  }
  state.sentHistory.push(text);
  state.historyIndex = -1;
  await sendMessage(text);
}

function cycleFocus() {
  const order = state.kind ? ['input', 'messages', 'groups', 'directs'] : ['input', 'groups', 'directs'];
  const index = order.indexOf(state.focus);
  state.focus = order[(index + 1) % order.length];
  if (state.focus === 'messages' && state.follow) state.selectedIndex = Math.max(0, state.messages.length - 1);
  if (state.focus === 'groups' && state.groups.length) {
    state.groupIndex = Math.min(state.groupIndex, state.groups.length - 1);
  }
  if (state.focus === 'directs' && state.directs.length) {
    state.directIndex = Math.min(state.directIndex, state.directs.length - 1);
  }
  requestRender();
}

function handleKey(key) {
  if (key.type === 'ctrl' && key.key === 'c') {
    quit();
    return;
  }
  if (key.type === 'esc') {
    if (state.replyTarget) {
      state.replyTarget = null;
      setStatus('已取消回复');
    } else {
      state.focus = 'input';
      requestRender();
    }
    return;
  }
  if (key.type === 'tab') {
    if (state.focus === 'input') {
      if (state.kind === 'group' && state.input.includes('@') && mentionCompletion()) {
        requestRender();
        return;
      }
      if (state.kind === 'dm' && /@([a-z0-9_-]*)$/.test(state.input)) {
        setStatus('私聊不需要 @，直接发送就会发给对方', 'info');
      }
    }
    cycleFocus();
    return;
  }

  if (state.focus === 'input') {
    if (key.type === 'ctrl' && key.key === 'u') {
      state.input = '';
      requestRender();
      return;
    }
    if (key.type === 'char') {
      state.input += key.value;
      requestRender();
      return;
    }
    if (key.type === 'backspace') {
      state.input = Array.from(state.input).slice(0, -1).join('');
      requestRender();
      return;
    }
    if (key.type === 'enter') {
      submit().catch((error) => setStatus(error.message, 'error'));
      return;
    }
    if (key.type === 'up' || key.type === 'down') {
      if (!state.sentHistory.length) return;
      const delta = key.type === 'up' ? 1 : -1;
      state.historyIndex = Math.max(-1, Math.min(state.sentHistory.length - 1, state.historyIndex + delta));
      state.input = state.historyIndex === -1
        ? ''
        : state.sentHistory[state.sentHistory.length - 1 - state.historyIndex];
      requestRender();
      return;
    }
    return;
  }

  if (state.focus === 'messages') {
    const last = state.messages.length - 1;
    if (last < 0) return;
    if (key.type === 'up') {
      if (state.follow) {
        state.follow = false;
        state.selectedIndex = last;
      } else {
        state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      }
      requestRender();
      return;
    }
    if (key.type === 'down') {
      if (!state.follow) {
        state.selectedIndex = Math.min(last, state.selectedIndex + 1);
        if (state.selectedIndex === last) state.follow = true;
      }
      requestRender();
      return;
    }
    if (key.type === 'pageup') {
      const base = state.follow ? last : state.selectedIndex;
      state.follow = false;
      state.selectedIndex = Math.max(0, base - 10);
      requestRender();
      return;
    }
    if (key.type === 'pagedown') {
      state.selectedIndex = Math.min(last, state.selectedIndex + 10);
      if (state.selectedIndex === last) state.follow = true;
      requestRender();
      return;
    }
    if (key.type === 'char' && key.value === 'r') {
      const message = state.messages[state.selectedIndex];
      if (message) {
        state.replyTarget = message;
        state.focus = 'input';
        setStatus(`回复 ${message.senderName}`);
      }
      return;
    }
    if (key.type === 'char' && key.value === 'i') {
      state.focus = 'input';
      requestRender();
      return;
    }
    if (key.type === 'enter') {
      state.focus = 'input';
      requestRender();
    }
    return;
  }

  if (state.focus === 'groups') {
    if (key.type === 'up') {
      state.groupIndex = Math.max(0, state.groupIndex - 1);
      requestRender();
      return;
    }
    if (key.type === 'down') {
      state.groupIndex = Math.min(Math.max(0, state.groups.length - 1), state.groupIndex + 1);
      requestRender();
      return;
    }
    if (key.type === 'enter') {
      const group = state.groups[state.groupIndex];
      openGroup(group).catch((error) => setStatus(error.message, 'error'));
      return;
    }
    if (key.type === 'char' && key.value === 'i') {
      state.focus = 'input';
      requestRender();
    }
    return;
  }

  if (state.focus === 'directs') {
    if (key.type === 'up') {
      state.directIndex = Math.max(0, state.directIndex - 1);
      requestRender();
      return;
    }
    if (key.type === 'down') {
      state.directIndex = Math.min(Math.max(0, state.directs.length - 1), state.directIndex + 1);
      requestRender();
      return;
    }
    if (key.type === 'enter') {
      const conversation = state.directs[state.directIndex];
      if (conversation) {
        openDirect({ conversationId: conversation.id }).catch((error) => setStatus(error.message, 'error'));
      } else {
        setStatus('还没有私聊；用 /dm <用户名> 打开一个', 'info');
      }
      return;
    }
    if (key.type === 'char' && key.value === 'i') {
      state.focus = 'input';
      requestRender();
    }
  }
}

const unsubscribeEvent = connection.onEvent((frame) => {
  const data = frame.data;
  switch (frame.e) {
    case 'message.new': {
      const message = data.message;
      if (state.currentGroup && message.groupId === state.currentGroup.id) {
        state.messages.push(message);
        if (state.follow) state.selectedIndex = state.messages.length - 1;
        const mentionsMe = message.mentions?.includes(account.id);
        if (mentionsMe) setStatus(`${message.senderName} 提到了你`, 'info');
        else requestRender();
      } else {
        state.unread[message.groupId] = (state.unread[message.groupId] ?? 0) + 1;
        refreshGroups();
      }
      return;
    }
    case 'dm.message': {
      const conversation = data.conversation;
      const message = data.message;
      if (!conversation || !message) return;
      upsertDirect(conversation);
      if (state.kind === 'dm' && state.currentDirect?.id === conversation.id) {
        state.currentDirect = { ...state.currentDirect, ...conversation };
        state.messages.push(message);
        if (state.follow) state.selectedIndex = state.messages.length - 1;
        requestRender();
      } else {
        state.unreadDirects[conversation.id] = (state.unreadDirects[conversation.id] ?? 0) + 1;
        refreshDirects();
      }
      return;
    }
    case 'group.created':
    case 'group.joined':
      refreshGroups();
      if (state.currentGroup && data?.group?.id === state.currentGroup.id) {
        state.currentGroup = { ...state.currentGroup, ...data.group };
        connection.request('members.list', { groupId: state.currentGroup.id })
          .then(({ members }) => {
            state.members = members;
            requestRender();
          })
          .catch(() => {});
      }
      return;
    case 'presence.changed':
      return;
    default:
      return;
  }
});

connection.onClose((reason) => {
  if (closing) return;
  cleanup();
  console.error(`\n连接断开：${reason}`);
  process.exit(1);
});

function cleanup() {
  if (closing) return;
  closing = true;
  try {
    process.stdin.setRawMode(false);
  } catch {
    // stdin may already be gone
  }
  process.stdin.pause();
  leaveFullscreen();
  unsubscribeEvent();
  connection.close('client exit');
}

function quit() {
  cleanup();
  process.exit(0);
}

process.on('SIGTERM', quit);
process.on('SIGINT', () => quit());
process.stdout.on('resize', () => {
  refreshLayoutSize();
  requestRender();
});

// Load groups and direct conversations, then pick the first joined group.
try {
  const [{ groups }, { conversations }] = await Promise.all([
    connection.request('groups.list'),
    connection.request('dm.list'),
  ]);
  applyGroups(groups, { keepCurrent: false });
  applyDirects(conversations, { keepCurrent: false });
  const firstJoined = groups.find((g) => g.joined);
  if (firstJoined) {
    await openGroup(firstJoined);
  } else if (conversations.length) {
    await openDirect({ conversationId: conversations[0].id });
  } else {
    state.focus = 'groups';
    setStatus('还没有群组。输入 /create <群名> 建群，或 /dm <用户名> 开私聊');
  }
} catch (error) {
  console.error(`初始化失败：${error.message}`);
  process.exit(1);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('TUI 需要交互式终端（TTY）。请在真实终端里运行。');
  connection.close('not a tty');
  process.exit(1);
}

refreshLayoutSize();
enterFullscreen();
ready = true;
process.stdin.setRawMode(true);
process.stdin.resume();
const decoder = new StringDecoder('utf8');
process.stdin.on('data', (chunk) => {
  const text = decoder.write(chunk);
  for (const key of parseKeys(text)) handleKey(key);
});

requestRender();
