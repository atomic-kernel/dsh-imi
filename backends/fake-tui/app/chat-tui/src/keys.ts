// Pure key reducer for the chat client: one key in, a small view-state change
// plus at most one action for the async entry point to perform. Keeping this
// free of I/O is what makes the keys testable without a TTY.

import type { Account, Message } from '../../../src/protocol/index.js'

export type Chat = { kind: 'group'; id: string; name: string } | { kind: 'dm'; id: string; peer: Account }

export type Focus = 'chats' | 'messages' | 'input'

export interface ViewState {
  me: Account
  /** `host:port`, shown in the title bar. */
  server: string
  chats: Chat[]
  /** Selected entry of the chat list on the left. */
  chatIndex: number
  current: Chat | null
  messages: Message[]
  /** Selected message in the message pane. */
  messageIndex: number
  /** The message the next send replies to; null when not replying. */
  replyTo: Message | null
  focus: Focus
  input: string
  status: string
  statusLevel: 'info' | 'ok' | 'error'
}

/** What the caller must do after the state change: `render` is returned for every visible change. */
export type Action = 'quit' | 'open' | 'submit' | 'render'

export function applyKey(state: ViewState, key: string): Action | null {
  if (key === 'ctrl-c') return 'quit'
  if (key === 'ctrl-u') {
    state.input = ''
    return 'render'
  }
  if (key === 'tab') {
    state.focus = state.focus === 'chats' ? 'messages' : state.focus === 'messages' ? 'input' : 'chats'
    return 'render'
  }
  if (key === 'escape') {
    if (state.replyTo !== null) setStatus(state, '已取消引用', 'info')
    state.replyTo = null
    return 'render'
  }
  if (key === 'up' || key === 'down') {
    const delta = key === 'up' ? -1 : 1
    if (state.focus === 'chats') state.chatIndex = clamp(state.chatIndex + delta, state.chats.length)
    else if (state.focus === 'messages') state.messageIndex = clamp(state.messageIndex + delta, state.messages.length)
    return 'render'
  }
  if (key === 'enter') {
    if (state.focus === 'chats') return 'open'
    if (state.focus === 'messages') return null
    return 'submit'
  }
  if (key === 'r' && state.focus === 'messages') {
    const message = state.messages[state.messageIndex]
    if (message === undefined) return null
    state.replyTo = message
    // Move to the input right away: otherwise the next typed "r…" would be
    // taken for another reply and the first character would disappear.
    state.focus = 'input'
    setStatus(state, `引用 ${message.senderName}：${message.text}`, 'info')
    return 'render'
  }
  if (key === 'backspace') {
    state.input = Array.from(state.input).slice(0, -1).join('')
    return 'render'
  }
  if (key.length === 1 && key >= ' ') {
    state.focus = 'input'
    state.input += key
    return 'render'
  }
  return null
}

function clamp(index: number, length: number): number {
  return Math.max(0, Math.min(Math.max(0, length - 1), index))
}

function setStatus(state: ViewState, status: string, level: ViewState['statusLevel']): void {
  state.status = status
  state.statusLevel = level
}
