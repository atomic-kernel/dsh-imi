import { displayWidth, padEnd, truncate, wrap, style } from './term.mjs';

function fit(text, width) {
  return padEnd(text, width);
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function memberName(state, id) {
  const member = state.members.find((m) => m.id === id);
  return member?.displayName ?? String(id).slice(0, 8);
}

function messageLines(state, message, width, selected) {
  const mine = message.senderId === state.account?.id;
  const mentionMe = Array.isArray(message.mentions) && message.mentions.includes(state.account?.id);
  const marker = selected ? '› ' : '  ';
  const badge = mentionMe ? ' [@你]' : '';
  const head = `${marker}${formatTime(message.createdAt)}  ${message.senderName ?? '未知'}${mine ? ' (我)' : ''}${badge}`;
  const lines = [truncate(head, width)];
  if (message.replyTo) {
    const who = memberName(state, message.replyTo.senderId);
    lines.push(truncate(`    ↳ ${who}: ${message.replyTo.text}`, width));
  }
  const bodyWidth = Math.max(8, width - 4);
  for (const part of wrap(message.text ?? '', bodyWidth)) lines.push('    ' + part);
  return lines;
}

function sectionLines({ title, items, cursor, rows, width, renderItem, currentIndex, focused }) {
  const lines = [style.bold(fit(title, width))];
  const visible = Math.max(1, rows);
  if (!items.length) {
    lines.push(style.dim(fit('  （空）', width)));
  } else {
    let start = 0;
    if (items.length > visible) {
      start = Math.max(0, Math.min(cursor - Math.floor(visible / 2), items.length - visible));
    }
    for (let i = start; i < items.length && lines.length <= visible; i += 1) {
      const item = items[i];
      const fitted = fit(truncate(renderItem(item, i), width), width);
      if (focused && i === cursor) lines.push(style.reverse(fitted));
      else if (i === currentIndex) lines.push(style.bold(fitted));
      else if (item && item.joined === false) lines.push(style.dim(fitted));
      else lines.push(fitted);
    }
  }
  while (lines.length < rows + 1) lines.push(' '.repeat(width));
  return lines;
}

/**
 * Left sidebar: groups on top, one-to-one conversations below. The focused
 * section gets the larger share so keyboard navigation stays usable.
 */
function sidebarLines(state, height, width) {
  if (height < 4) return Array.from({ length: height }, () => ' '.repeat(width));
  const available = height - 2;
  let groupRows = state.focus === 'directs'
    ? Math.max(1, Math.floor(available * 0.35))
    : Math.max(1, Math.ceil(available * 0.65));
  groupRows = Math.min(groupRows, available - 1);
  const directRows = available - groupRows;

  const currentGroupIndex = state.currentGroup
    ? state.groups.findIndex((group) => group.id === state.currentGroup.id)
    : -1;
  const currentDirectIndex = state.currentDirect
    ? state.directs.findIndex((direct) => direct.id === state.currentDirect.id)
    : -1;

  const groupSection = sectionLines({
    title: ' 群聊',
    items: state.groups,
    cursor: state.groupIndex,
    rows: groupRows,
    width,
    currentIndex: currentGroupIndex,
    focused: state.focus === 'groups',
    renderItem: (group) => {
      const unread = state.unread?.[group.id] ?? 0;
      const prefix = group.joined ? '#' : '+';
      const badge = unread > 0 ? ` (${unread})` : '';
      return ` ${prefix} ${group.name} · ${group.memberCount}${badge}`;
    },
  });

  const directSection = sectionLines({
    title: ' 私聊',
    items: state.directs,
    cursor: state.directIndex,
    rows: directRows,
    width,
    currentIndex: currentDirectIndex,
    focused: state.focus === 'directs',
    renderItem: (direct) => {
      const unread = state.unreadDirects?.[direct.id] ?? 0;
      const badge = unread > 0 ? ` (${unread})` : '';
      return ` @${direct.peer?.username ?? '?'}${badge}`;
    },
  });

  return [...groupSection, ...directSection];
}

function rightLines(state, height, width) {
  const direct = state.kind === 'dm' ? state.currentDirect : null;
  const group = state.kind === 'group' ? state.currentGroup : null;
  if (!direct && !group) {
    const hints = [
      '',
      '  还没有打开会话',
      '',
      '  ↑/↓ 选择左侧群聊或私聊，Enter 打开',
      '  群聊：/create 建群，/invite 拉人，@ 提到成员',
      '  私聊：/dm <用户名>，直接发送即可（不支持 @）',
      '  输入 /help 查看全部命令',
    ];
    const fitted = hints.map((hint, i) => {
      const line = fit(hint, width);
      return i === 1 ? style.bold(line) : line;
    });
    return fitted.concat(Array(Math.max(0, height - fitted.length)).fill(' '.repeat(width)));
  }

  const title = direct
    ? `私聊 · 对 ${direct.peer.displayName} (@${direct.peer.username}) 说`
    : `# ${group.name} · ${state.members.length} 人`;
  const browsing = !state.follow ? `  ↑ 更早 ${state.messages.length - 1 - state.selectedIndex} 条` : '';
  const head = fit(truncate(` ${title}${browsing}`, width), width);
  const lines = [style.bold(head)];
  const room = Math.max(1, height - 1);

  const selected = state.focus === 'messages'
    ? Math.min(state.selectedIndex, state.messages.length - 1)
    : -1;
  const end = state.follow ? state.messages.length - 1 : state.selectedIndex;
  const blocks = [];
  for (let i = Math.min(end, state.messages.length - 1); i >= 0; i -= 1) {
    const block = messageLines(state, state.messages[i], width, i === selected);
    if (blocks.reduce((sum, lines) => sum + lines.length, 0) + block.length > room - 1) break;
    blocks.unshift(block);
  }
  const used = blocks.reduce((sum, lines) => sum + lines.length, 0);
  const filled = [];
  for (let i = 0; i < room - used; i += 1) filled.push(' '.repeat(width));
  const body = [...filled, ...blocks.flat()].map((line) => fit(line, width));
  return [head, ...body].slice(0, height);
}

function inputLines(state, width) {
  const prompt = ' > ';
  const inputWidth = Math.max(4, width - displayWidth(prompt) - 1);
  const visible = truncate(state.input, inputWidth);
  const cursor = state.focus === 'input' ? '▏' : ' ';
  const inputLine = style.cyan(fit(prompt + visible + cursor, width));
  const where = state.kind === 'dm' && state.currentDirect
    ? `给 @${state.currentDirect.peer.username}（私聊不支持 @）`
    : state.kind === 'group' && state.currentGroup
      ? `到 #${state.currentGroup.name}`
      : '';
  const hints = state.replyTarget
    ? ` 回复 ${memberName(state, state.replyTarget.senderId)}：${truncate(state.replyTarget.text, Math.max(8, width - 20))}（Esc 取消）`
    : ` Enter 发送${where} · Tab 切换 · ↑↓ 选择 · r 回复 · /help`;
  return [inputLine, style.dim(fit(truncate(hints, width), width))];
}

/**
 * Render the whole screen as exactly `rows` lines of exactly `columns` display
 * width each. Pure function: no I/O, easy to test.
 */
export function renderScreen(state, { columns, rows }) {
  const width = Math.max(40, columns);
  const height = Math.max(12, rows);
  const header = style.bold(
    fit(
      truncate(
        ` TUI Office Chat  ·  ${state.account?.displayName ?? ''} (${state.account?.username ?? ''})  ·  ${state.address ?? ''}  ·  ${state.focus}`,
        width,
      ),
      width,
    ),
  );

  const bodyRows = height - 4;
  const leftWidth = Math.min(28, Math.max(16, Math.floor(width * 0.26)));
  const rightWidth = width - leftWidth - 1;

  const left = sidebarLines(state, bodyRows, leftWidth);
  const right = rightLines(state, bodyRows, rightWidth);
  const body = [];
  for (let i = 0; i < bodyRows; i += 1) {
    body.push(`${left[i] ?? ' '.repeat(leftWidth)}│${right[i] ?? ' '.repeat(rightWidth)}`);
  }

  const [inputLine, hintLine] = inputLines(state, width);
  let statusLine = ' '.repeat(width);
  if (state.status) {
    const color = state.statusLevel === 'error' ? style.red : style.green;
    statusLine = color(fit(truncate(` ${state.status}`, width), width));
  }

  return [header, ...body, inputLine, hintLine, statusLine].slice(0, height);
}
