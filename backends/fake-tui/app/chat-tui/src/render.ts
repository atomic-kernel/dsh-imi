// Pure renderer for the chat client: the view state as one screen of text.
// Every frame has exactly `rows` lines, each exactly `columns` display
// columns wide (ANSI color codes excluded), so the frame never wraps or
// smears in the terminal and tests can check it without a TTY.

import type { Message } from '../../../src/protocol/index.js'
import type { Chat, ViewState } from './keys.js'
import { ansi, displayWidth, fitLine, fitTail, wrapText } from './term.js'

type Style = 'plain' | 'dim' | 'selected' | 'bold'

interface Row {
  text: string
  style: Style
}

const PLAIN: Row = { text: '', style: 'plain' }

export function renderScreen(state: ViewState, size: { columns: number; rows: number }): string[] {
  const width = Math.max(20, Math.floor(size.columns) || 20)
  const height = Math.max(6, Math.floor(size.rows) || 6)
  const bodyRows = Math.max(1, height - 3)
  const sidebarWidth = Math.max(8, Math.min(28, Math.floor(width / 3)))
  const paneWidth = Math.max(1, width - sidebarWidth - 1)

  const lines = [ansi.cyan(fitLine(` fake-tui · @${state.me.username} · ${state.server}`, width))]
  const left = sidebarRows(state, bodyRows)
  const right = paneRows(state, bodyRows, paneWidth)
  for (let i = 0; i < bodyRows; i += 1) {
    lines.push(`${decorate(left[i], sidebarWidth)}│${decorate(right[i], paneWidth)}`)
  }

  let status = state.status
  if (state.replyTo !== null) status += ' · 引用中（Esc 取消）'
  const statusColor = state.statusLevel === 'error' ? ansi.red : state.statusLevel === 'ok' ? ansi.green : ansi.dim
  lines.push(statusColor(fitLine(` ${status}`, width)))
  // Only the tail of the input fits: keep what is being typed in view.
  lines.push(fitLine(`> ${fitTail(state.input, width - 2)}`, width))
  return lines
}

function decorate(row: Row | undefined, width: number): string {
  const { text, style } = row ?? PLAIN
  const fitted = fitLine(text, width)
  if (style === 'selected') return ansi.inverse(fitted)
  if (style === 'dim') return ansi.dim(fitted)
  if (style === 'bold') return ansi.bold(fitted)
  return fitted
}

function pad(rows: Row[], count: number): Row[] {
  const filled = rows.slice(0, count)
  while (filled.length < count) filled.push(PLAIN)
  return filled
}

/** The chat list: a 群聊 section followed by a 私聊 section; scrolls only to keep the selected chat visible. */
function sidebarRows(state: ViewState, count: number): Row[] {
  const rows: Row[] = [{ text: '群聊', style: 'dim' }]
  let privateSection = false
  state.chats.forEach((chat, index) => {
    if (chat.kind === 'dm' && !privateSection) {
      rows.push({ text: '私聊', style: 'dim' })
      privateSection = true
    }
    const selected = state.focus === 'chats' && index === state.chatIndex
    rows.push({ text: `${selected ? '> ' : '  '}${chatLabel(chat)}`, style: selected ? 'selected' : 'plain' })
  })
  const selectedRow = rows.findIndex((row) => row.style === 'selected')
  // When the selected chat is below the fold, show the window that ends with it.
  if (selectedRow >= count) return pad(rows.slice(selectedRow + 1 - count, selectedRow + 1), count)
  return pad(rows, count)
}

function chatLabel(chat: Chat): string {
  return chat.kind === 'group' ? `# ${chat.name}` : `@${chat.peer.username}`
}

function titleOf(chat: Chat | null): string {
  if (chat === null) return '还没有打开会话'
  if (chat.kind === 'group') return `# ${chat.name}`
  return `私聊 · 对 ${chat.peer.displayName} (@${chat.peer.username}) 说`
}

/** The message pane: a title line, then as many of the newest message lines as fit. */
function paneRows(state: ViewState, count: number, width: number): Row[] {
  const rows: Row[] = [{ text: titleOf(state.current), style: 'bold' }]
  if (state.current === null) {
    rows.push(
      { text: '从左侧列表打开群或私聊，或在下方输入命令', style: 'plain' },
      { text: '/dm <用户名> 打开私聊', style: 'plain' },
      { text: '/create <群名> 建群', style: 'plain' },
    )
    return pad(rows, count)
  }
  const selected = state.focus === 'messages' ? state.messageIndex : -1
  const messageRows = state.messages.flatMap((message, index) =>
    messageLines(message, width - 1).map((text) => ({ text: ` ${text}`, style: index === selected ? ('selected' as const) : ('plain' as const) })),
  )
  // Newest lines win; the selection is not scrolled into view.
  rows.push(...messageRows.slice(Math.max(0, messageRows.length - (count - 1))))
  return pad(rows, count)
}

/** One message as screen lines: an optional reply hint, then its text wrapped under the sender's name. */
function messageLines(message: Message, width: number): string[] {
  const lines: string[] = []
  if (message.replyTo !== null) lines.push(fitLine(`↳ ${flatten(message.replyTo.text)}`, width))
  const prefix = `${message.senderName}: `
  const indent = ' '.repeat(Math.min(displayWidth(prefix), Math.max(0, width - 1)))
  const [first = '', ...rest] = wrapText(message.text, Math.max(1, width - displayWidth(prefix)))
  lines.push(fitLine(prefix + first, width))
  for (const line of rest) lines.push(fitLine(indent + line, width))
  return lines
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
