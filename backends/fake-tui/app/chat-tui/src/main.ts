#!/usr/bin/env node
// fake-tui chat client: a full-screen terminal client for the fake chat
// server. Logs in as one account, then lets the user chat with the bot.
//
//   node dist/backends/fake-tui/app/chat-tui/src/main.js --server 127.0.0.1:7474 --user alice --pass pass1234
//   node dist/backends/fake-tui/app/chat-tui/src/main.js --register --user bob --display 鲍勃 --pass pass5678
//
// Keys: Tab focus · ↑/↓ select · Enter send/open · r reply · Esc cancel reply · Ctrl+U clear · Ctrl+C quit
// Commands: /dm <username> · /create <group> · /invite <username> · /tui-help

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  errorReason,
  isRecord,
  parseAddress,
  type Account,
  type DirectConversation,
  type Group,
  type GroupMessage,
  type Message,
} from '../../../src/protocol/index.js'
import { ChatConnection } from '../../../src/protocol/connection.js'
import { applyKey, type Chat, type ViewState } from './keys.js'
import { renderScreen } from './render.js'
import { parseKeys } from './term.js'

interface Args {
  server: string
  user: string
  pass: string
  register: boolean
  display: string
  help: boolean
}

const USAGE = `fake-tui chat client

Usage:
  node dist/backends/fake-tui/app/chat-tui/src/main.js --server 127.0.0.1:7474 --user alice --pass pass1234
  node dist/backends/fake-tui/app/chat-tui/src/main.js --register --user bob --display 鲍勃 --pass pass5678

Keys: Tab focus · ↑/↓ select · Enter send/open · r reply · Esc cancel reply · Ctrl+U clear · Ctrl+C quit
Commands: /dm <username> · /create <group> · /invite <username> · /tui-help (the client's help; /help goes to the bot)`

function parseArgs(argv: string[]): Args {
  const args: Args = { server: `${DEFAULT_HOST}:${DEFAULT_PORT}`, user: '', pass: '', register: false, display: '', help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1]
    if (argv[i] === '--server' && value !== undefined) args.server = value
    else if (argv[i] === '--user' && value !== undefined) args.user = value
    else if (argv[i] === '--pass' && value !== undefined) args.pass = value
    else if (argv[i] === '--display' && value !== undefined) args.display = value
    else if (argv[i] === '--register') args.register = true
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true
  }
  return args
}

// ---- terminal I/O (the only place that touches the terminal) --------------

function enterFullscreen(): void {
  process.stdout.write('\x1b[?1049h\x1b[?25l')
}

function leaveFullscreen(): void {
  process.stdout.write('\x1b[?25h\x1b[?1049l')
}

function drawFrame(lines: string[]): void {
  process.stdout.write(`\x1b[H${lines.join('\n')}\x1b[J`)
}

function restoreTerminal(): void {
  try {
    process.stdin.setRawMode(false)
  } catch {
    // stdin may already be gone
  }
  process.stdin.pause()
  leaveFullscreen()
}

// ---- session state --------------------------------------------------------

let state: ViewState | null = null
let connection: ChatConnection | null = null
let quitting = false
let renderQueued = false

function requestRender(): void {
  if (renderQueued || quitting || state === null) return
  renderQueued = true
  setImmediate(() => {
    renderQueued = false
    if (quitting || state === null) return
    drawFrame(renderScreen(state, { columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 }))
  })
}

function setStatus(status: string, level: ViewState['statusLevel'] = 'info'): void {
  if (state === null) return
  state.status = status
  state.statusLevel = level
  requestRender()
}

function handleEvent(event: string, data: unknown): void {
  if (state === null || !isRecord(data)) return
  // Payload shapes come from our own server; they are read by field, as before.
  const message = data.message as Message | undefined
  const conversation = data.conversation as DirectConversation | undefined
  const group = data.group as Group | undefined
  try {
    if (event === 'message.new' && message !== undefined) {
      const groupId = (message as GroupMessage).groupId
      if (state.current?.kind === 'group' && groupId === state.current.id) appendMessage(message)
    } else if (event === 'dm.message' && conversation !== undefined && message !== undefined) {
      if (!state.chats.some((chat) => chat.id === conversation.id)) {
        state.chats.push({ kind: 'dm', id: conversation.id, peer: conversation.peer })
      }
      if (state.current?.kind === 'dm' && state.current.id === conversation.id) appendMessage(message)
    } else if ((event === 'group.created' || event === 'group.joined') && group !== undefined) {
      if (!state.chats.some((chat) => chat.id === group.id)) {
        state.chats.push({ kind: 'group', id: group.id, name: group.name })
      }
    } else {
      return
    }
    requestRender()
  } catch (error) {
    setStatus(`处理服务器事件失败：${errorReason(error)}`, 'error')
  }
}

function appendMessage(message: Message): void {
  if (state === null) return
  state.messages.push(message)
  state.messageIndex = Math.max(0, state.messages.length - 1)
}

async function openChat(chat: Chat | undefined): Promise<void> {
  if (state === null || connection === null) return
  if (chat === undefined) {
    setStatus('左侧列表是空的：先用 /create 建群或用 /dm 开私聊', 'error')
    return
  }
  try {
    const data =
      chat.kind === 'group'
        ? await connection.request<{ messages: Message[] }>('groups.open', { groupId: chat.id, limit: 100 })
        : await connection.request<{ messages: Message[] }>('dm.open', { conversationId: chat.id, limit: 100 })
    showChat(chat, data.messages ?? [])
  } catch (error) {
    setStatus(`打开会话失败：${errorReason(error)}`, 'error')
  }
}

/** Makes `chat` the current conversation; adds it to the list when it is new. */
function showChat(chat: Chat, messages: Message[]): void {
  if (state === null) return
  if (!state.chats.some((entry) => entry.id === chat.id)) state.chats.push(chat)
  state.current = chat
  state.messages = messages
  state.messageIndex = Math.max(0, messages.length - 1)
  state.replyTo = null
  state.focus = 'input'
  setStatus(chat.kind === 'group' ? `已打开 #${chat.name}` : `私聊 ${chat.peer.displayName} (@${chat.peer.username})`)
}

async function openDirect(username: string): Promise<void> {
  if (state === null || connection === null) return
  try {
    const data = await connection.request<{ conversation: DirectConversation; messages: Message[] }>('dm.open', { username, limit: 100 })
    showChat({ kind: 'dm', id: data.conversation.id, peer: data.conversation.peer }, data.messages ?? [])
  } catch (error) {
    setStatus(`打开私聊失败：${errorReason(error)}`, 'error')
  }
}

async function sendMessage(text: string): Promise<void> {
  if (state === null || connection === null) return
  const chat = state.current
  if (chat === null) {
    setStatus('先打开一个群或私聊', 'error')
    return
  }
  try {
    const replyTo = state.replyTo?.id
    if (chat.kind === 'dm') await connection.request('dm.send', { conversationId: chat.id, text, replyTo })
    else await connection.request('messages.send', { groupId: chat.id, text, replyTo })
    state.replyTo = null
    setStatus('已发送', 'ok')
  } catch (error) {
    setStatus(`发送失败：${errorReason(error)}`, 'error')
  }
}

/** Handles a `/command` line. Returns false when it is not a client command and should be sent as text. */
async function handleCommand(line: string): Promise<boolean> {
  if (state === null || connection === null) return false
  const [name, ...rest] = line.trim().split(/\s+/)
  const argument = rest.join(' ').replace(/^@/, '').trim()
  const usage = (text: string): boolean => {
    setStatus(text, 'error')
    return true
  }
  // The client's own commands are named so that they never shadow a DSH command:
  // /help must reach the bot, so the client's help is /tui-help.
  if (name === '/tui-help') {
    setStatus('命令：/dm <用户名> · /create <群名> · /invite <用户名> · /tui-help；按键：Tab 切换焦点，r 引用，Esc 取消引用，Ctrl+U 清空')
    return true
  }
  if (name === '/dm') {
    if (argument === '') return usage('用法：/dm <用户名>')
    await openDirect(argument)
    return true
  }
  if (name === '/create') {
    if (argument === '') return usage('用法：/create <群名>')
    try {
      const { group } = await connection.request<{ group: Group }>('groups.create', { name: argument })
      showChat({ kind: 'group', id: group.id, name: group.name }, [])
    } catch (error) {
      setStatus(`建群失败：${errorReason(error)}`, 'error')
    }
    return true
  }
  if (name === '/invite') {
    if (argument === '') return usage('用法：/invite <用户名>')
    if (state.current?.kind !== 'group') return usage('先打开一个群')
    try {
      await connection.request('groups.invite', { groupId: state.current.id, username: argument })
      setStatus(`已邀请 @${argument} 加入 #${state.current.name}`, 'ok')
    } catch (error) {
      setStatus(`邀请失败：${errorReason(error)}`, 'error')
    }
    return true
  }
  return false
}

async function submit(): Promise<void> {
  if (state === null) return
  const line = state.input
  if (line.trim() === '') return
  state.input = ''
  requestRender()
  if (line.trim().startsWith('/') && (await handleCommand(line))) return
  await sendMessage(line)
}

function handleKey(key: string): void {
  if (state === null) return
  const action = applyKey(state, key)
  if (action === 'quit') quit()
  else if (action === 'open') void openChat(state.chats[state.chatIndex])
  else if (action === 'submit') void submit()
  else if (action === 'render') requestRender()
}

function quit(): void {
  if (quitting) return
  quitting = true
  restoreTerminal()
  connection?.close('client exit')
  process.exit(0)
}

// ---- startup --------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }
  if (args.user === '' || args.pass === '' || (args.register && args.display === '')) {
    console.error(`参数不全：需要 --user 和 --pass（注册时还要 --display）\n\n${USAGE}`)
    process.exitCode = 1
    return
  }
  const address = parseAddressOrNull(args.server)
  if (address === null) {
    console.error(`无效的服务器地址：${args.server}（需要 host:port）`)
    process.exitCode = 1
    return
  }

  const conn = new ChatConnection(address.host, address.port, {
    onEvent: (event, data) => handleEvent(event, data),
    onClose: (reason) => {
      // Before the chat screen is up, a lost connection is reported by the login step instead.
      if (quitting || state === null) return
      restoreTerminal()
      console.error(`\n连接断开：${reason}`)
      process.exit(1)
    },
  })
  connection = conn

  let me: Account
  try {
    await conn.connect()
    const data = args.register
      ? await conn.request<{ account: Account }>('auth.register', { username: args.user, displayName: args.display, password: args.pass })
      : await conn.request<{ account: Account }>('auth.login', { username: args.user, password: args.pass })
    me = data.account
  } catch (error) {
    // The socket is still open: without closing it the process would never exit.
    conn.close('login failed')
    connection = null
    console.error(`登录失败：${errorReason(error)}`)
    process.exitCode = 1
    return
  }

  state = {
    me,
    server: `${address.host}:${address.port}`,
    chats: [],
    chatIndex: 0,
    current: null,
    messages: [],
    messageIndex: 0,
    replyTo: null,
    focus: 'input',
    input: '',
    status: '已连接',
    statusLevel: 'info',
  }
  quitting = false
  enterFullscreen()
  process.stdin.setRawMode?.(true)
  process.stdin.setEncoding('utf8')
  process.stdin.resume()
  process.stdin.on('data', (chunk: string) => {
    for (const key of parseKeys(chunk)) handleKey(key)
  })
  process.stdout.on('resize', requestRender)
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
  requestRender()

  try {
    const [groups, dms] = await Promise.all([
      conn.request<{ groups: Group[] }>('groups.list'),
      conn.request<{ conversations: DirectConversation[] }>('dm.list'),
    ])
    if (state === null) return
    state.chats = [
      ...groups.groups.map((group): Chat => ({ kind: 'group', id: group.id, name: group.name })),
      ...dms.conversations.map((conversation): Chat => ({ kind: 'dm', id: conversation.id, peer: conversation.peer })),
    ]
    const first = state.chats[0]
    if (first !== undefined) await openChat(first)
    else setStatus('还没有群或私聊：用 /create <群名> 建群，或用 /dm <用户名> 开私聊')
  } catch (error) {
    setStatus(`初始化失败：${errorReason(error)}`, 'error')
  }
}

function parseAddressOrNull(value: string): { host: string; port: number } | null {
  try {
    return parseAddress(value)
  } catch {
    return null
  }
}

main().catch((error) => {
  restoreTerminal()
  console.error(`fake-tui chat client: ${errorReason(error)}`)
  process.exitCode = 1
})
