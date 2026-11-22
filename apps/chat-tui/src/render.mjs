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

function groupLines(state, height, width) {
  const lines = [style.bold(fit(' 群组', width))];
  const visible = Math.max(1, height - 1);
  const groups = state.groups;
  let start = 0;
  if (groups.length > visible) {
    start = Math.max(0, Math.min(state.groupIndex - Math.floor(visible / 2), groups.length - visible));
  }
  for (let i = start; i < groups.length && lines.length < height; i += 1) {
    const group = groups[i];
    const unread = state.unread?.[group.id] ?? 0;
    const prefix = group.joined ? '#' : '+';
    const badge = unread > 0 ? ` (${unread})` : '';
    const text = ` ${prefix} ${group.name} · ${group.memberCount}${badge}`;
    const fitted = fit(truncate(text, width), width);
    if (i === state.groupIndex) lines.push(style.reverse(fitted));
    else if (!group.joined) lines.push(style.dim(fitted));
    else lines.push(fitted);
  }
  while (lines.length < height) lines.push(' '.repeat(width));
  return lines;
}

function rightLines(state, height, width) {
  if (!state.currentGroup) {
    const hints = [
      '',
      '  还没有打开群组',
      '',
      '  ← 用 ↑/↓ 选择群组，Enter 打开',
      '  没加入的群显示 +，Enter 会加入',
      '  输入框里 /help 查看命令',
    ];
    const fitted = hints.map((h, i) => {
      const line = fit(h, width);
      return i === 1 ? style.bold(line) : line;
    });
    return fitted.concat(Array(Math.max(0, height - fitted.length)).fill(' '.repeat(width)));
  }
  const title = `# ${state.currentGroup.name} · ${state.members.length} 人`;
  const browsing = !state.follow ? `  ↑ 更早 ${state.messages.length - 1 - state.selectedIndex} 条` : '';
  const head = fit(truncate(` ${title}${browsing}`, width), width);
  const lines = [style.bold(head)];
  const room = Math.max(1, height - 1);

  const selected = state.focus === 'messages'
    ? Math.min(state.selectedIndex, state.messages.length - 1)
    : -1;
  const end = state.follow ? state.messages.length - 1 : state.selectedIndex;
  const blocks = [];
  for (let i = end; i >= 0; i -= 1) {
    const block = messageLines(state, state.messages[i], width, i === selected);
    if (blocks.reduce((sum, b) => sum + b.length, 0) + block.length > room - 1) break;
    blocks.unshift(block);
  }
  const used = blocks.reduce((sum, b) => sum + b.length, 0);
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
  const hints = state.replyTarget
    ? ` 回复 ${memberName(state, state.replyTarget.senderId)}：${truncate(state.replyTarget.text, Math.max(8, width - 20))}（Esc 取消）`
    : ' Enter 发送 · Tab 切换 · ↑↓ 选择 · r 回复 · /help';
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

  const left = groupLines(state, bodyRows, leftWidth);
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
