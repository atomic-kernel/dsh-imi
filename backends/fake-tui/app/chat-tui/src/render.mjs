// Pure TUI renderer. Returns exactly `rows` lines of exactly `columns` display
// width (ANSI color codes excluded), so tests and terminal drawing agree.

import { ansi, displayWidth, fitLine } from './term.mjs'

export function sidebarEntries(state) {
  const entries = []
  for (const group of state.groups ?? []) {
    entries.push({ kind: 'group', id: group.id, label: `# ${group.name}`, data: group })
  }
  for (const dm of state.dms ?? []) {
    entries.push({
      kind: 'dm',
      id: dm.id,
      label: `@${dm.peer?.username ?? '?'}`,
      data: dm,
    })
  }
  return entries
}

function currentTitle(state) {
  if (!state.current) return '还没有打开会话'
  if (state.current.kind === 'group') {
    return `# ${state.current.group?.name ?? '群'}`.trim()
  }
  const peer = state.current.direct?.peer
  return `私聊 · 对 ${peer?.displayName ?? '?'} (@${peer?.username ?? '?'}) 说`
}

function renderMessage(message) {
  const reply = message.replyTo?.text ? `  ↳ ${message.replyTo.text}` : ''
  return `${message.senderName ?? message.senderId ?? '?'}: ${message.text ?? ''}${reply}`
}

function rightLines(state, bodyRows) {
  const lines = [{ plain: currentTitle(state), bold: true }]
  if (!state.current) {
    lines.push({ plain: '用面板选择群/私聊，或在下方输入' })
    lines.push({ plain: '/dm <用户名> 打开私聊' })
    lines.push({ plain: '/create <群名> 建群' })
    while (lines.length < bodyRows) lines.push({ plain: '' })
    return lines.slice(0, bodyRows)
  }
  const messages = state.messages ?? []
  const visible = Math.max(1, bodyRows - 1)
  const start = Math.max(0, messages.length - visible)
  for (let index = start; index < messages.length && lines.length < bodyRows; index += 1) {
    lines.push({
      plain: renderMessage(messages[index]),
      selected: state.focus === 'messages' && index === state.selectedIndex,
    })
  }
  while (lines.length < bodyRows) lines.push({ plain: '' })
  return lines
}

function leftLines(state, bodyRows) {
  const entries = sidebarEntries(state)
  const lines = [{ plain: '群聊', dim: true }]
  let dmTitleAdded = false
  for (let i = 0; i < entries.length && lines.length < bodyRows; i += 1) {
    const entry = entries[i]
    if (entry.kind === 'dm' && !dmTitleAdded) {
      lines.push({ plain: '私聊', dim: true })
      dmTitleAdded = true
      if (lines.length >= bodyRows) break
    }
    const selected = state.focus === 'sidebar' && i === state.sidebarIndex
    lines.push({
      plain: `${selected ? '> ' : '  '}${entry.label}`,
      selected,
    })
  }
  while (lines.length < bodyRows) lines.push({ plain: '' })
  return lines
}

function decorate(line, width) {
  const fitted = fitLine(line.plain, width)
  if (line.selected) return ansi.inverse(fitted)
  if (line.dim) return ansi.dim(fitted)
  if (line.bold) return ansi.bold(fitted)
  return fitted
}

export function renderScreen(state, { columns, rows }) {
  const width = Math.max(20, Math.floor(columns) || 20)
  const height = Math.max(6, Math.floor(rows) || 6)
  const bodyRows = Math.max(1, height - 3)
  const sidebarWidth = Math.max(8, Math.min(28, Math.floor(width / 3)))
  const messageWidth = Math.max(1, width - sidebarWidth - 1)

  const header = fitLine(
    ` fake-tui · @${state.account?.username ?? '?'} · ${state.address ?? ''}`,
    width,
  )
  const output = [ansi.cyan(header)]

  const left = leftLines(state, bodyRows)
  const right = rightLines(state, bodyRows)
  for (let i = 0; i < bodyRows; i += 1) {
    output.push(decorate(left[i], sidebarWidth) + '│' + decorate(right[i], messageWidth))
  }

  let status = state.status ?? '已连接'
  if (state.replyTarget) status += ' · 正在引用（Esc 取消）'
  if (state.current?.kind === 'dm') status += ' · 私聊不支持 @'
  const statusColor = state.statusLevel === 'error' ? ansi.red : state.statusLevel === 'ok' ? ansi.green : ansi.dim
  output.push(statusColor(fitLine(` ${status}`, width)))

  output.push(fitLine(state.input ? `> ${state.input}` : '> ', width))

  while (output.length < height) output.push(' '.repeat(width))
  return output.slice(0, height)
}

export { displayWidth }
