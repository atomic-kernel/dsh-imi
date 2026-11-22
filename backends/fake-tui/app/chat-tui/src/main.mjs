#!/usr/bin/env node
import { DEFAULT_HOST, DEFAULT_PORT, parseAddress } from '../../../src/protocol/index.mjs'
import { openSession } from './client.mjs'
import { renderScreen, sidebarEntries } from './render.mjs'
import { applyKey } from './keys.mjs'
import { drawFrame, enterFullscreen, leaveFullscreen, parseKeys } from './term.mjs'

function parseArgs(argv) {
  const args = {
    server: `${DEFAULT_HOST}:${DEFAULT_PORT}`,
    user: '',
    pass: '',
    register: false,
    display: '',
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    const value = argv[i + 1]
    if (item === '--server') {
      args.server = value
      i += 1
    } else if (item === '--user') {
      args.user = value
      i += 1
    } else if (item === '--pass') {
      args.pass = value
      i += 1
    } else if (item === '--display') {
      args.display = value
      i += 1
    } else if (item === '--register') {
      args.register = true
    } else if (item === '--help' || item === '-h') {
      args.help = true
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(`fake-tui chat client

Usage:
  node backends/fake-tui/app/chat-tui/src/main.mjs --server 127.0.0.1:7474 --user alice --pass pass1234
  node backends/fake-tui/app/chat-tui/src/main.mjs --register --user bob --display 鲍勃 --pass pass5678

Keys: Tab focus · ↑/↓ select · Enter send/open · r reply · Esc cancel reply · Ctrl+U clear · Ctrl+C quit
Commands: /dm <username> · /dms · /create <group> · /invite <username>
`)
  process.exit(0)
}

let address
try {
  address = parseAddress(args.server)
} catch {
  console.error(`无效的服务器地址：${args.server}（需要 host:port）`)
  process.exit(1)
}

let session
try {
  session = await openSession({
    server: args.server,
    user: args.user,
    pass: args.pass,
    register: args.register,
    displayName: args.display,
  })
} catch (error) {
  console.error(`\n登录失败：${error.message}`)
  process.exit(1)
}

const { connection, account } = session
const state = {
  account,
  address: `${address.host}:${address.port}`,
  groups: [],
  dms: [],
  focus: 'input',
  sidebarIndex: 0,
  current: null,
  messages: [],
  selectedIndex: 0,
  replyTarget: null,
  input: '',
  status: '已连接',
  statusLevel: 'info',
}

let closing = false
let renderQueued = false
let ready = false
let unsubscribeEvent = () => {}

function setStatus(text, level = 'info') {
  state.status = text
  state.statusLevel = level
  requestRender()
}

function requestRender() {
  if (renderQueued || closing || !ready) return
  renderQueued = true
  setImmediate(() => {
    renderQueued = false
    if (closing || !ready) return
    try {
      drawFrame(renderScreen(state, {
        columns: process.stdout.columns || 80,
        rows: process.stdout.rows || 24,
      }))
    } catch (error) {
      state.status = `渲染错误：${error.message}`
      state.statusLevel = 'error'
    }
  })
}

function clampSidebar() {
  const total = sidebarEntries(state).length
  if (total === 0) {
    state.sidebarIndex = 0
    return
  }
  state.sidebarIndex = Math.min(Math.max(0, state.sidebarIndex), total - 1)
}

function applyGroups(groups) {
  state.groups = (groups ?? []).filter((group) => group.joined)
  if (state.current?.kind === 'group') {
    const fresh = state.groups.find((group) => group.id === state.current.group.id)
    if (fresh) state.current = { ...state.current, group: { ...state.current.group, ...fresh } }
  }
  clampSidebar()
  requestRender()
}

function applyDms(conversations) {
  state.dms = conversations ?? []
  if (state.current?.kind === 'dm') {
    const fresh = state.dms.find((dm) => dm.id === state.current.direct.id)
    if (fresh) state.current = { ...state.current, direct: { ...state.current.direct, ...fresh } }
  }
  clampSidebar()
  requestRender()
}

async function refreshGroups() {
  try {
    const { groups } = await connection.request('groups.list')
    applyGroups(groups)
  } catch (error) {
    setStatus(`刷新群组失败：${error.message}`, 'error')
  }
}

async function refreshDms() {
  try {
    const { conversations } = await connection.request('dm.list')
    applyDms(conversations)
  } catch (error) {
    setStatus(`刷新私聊失败：${error.message}`, 'error')
  }
}

async function openGroup(group) {
  try {
    const data = await connection.request('groups.open', { groupId: group.id, limit: 100 })
    state.current = { kind: 'group', group: data.group }
    state.messages = data.messages ?? []
    state.selectedIndex = Math.max(0, state.messages.length - 1)
    state.replyTarget = null
    state.focus = 'input'
    setStatus(`已打开 #${data.group.name}`)
  } catch (error) {
    setStatus(`打开群组失败：${error.message}`, 'error')
  }
}

async function openDirect(payload) {
  try {
    const data = await connection.request('dm.open', { ...payload, limit: 100 })
    state.current = { kind: 'dm', direct: data.conversation }
    state.messages = data.messages ?? []
    state.selectedIndex = Math.max(0, state.messages.length - 1)
    state.replyTarget = null
    state.focus = 'input'
    setStatus(`私聊 ${data.conversation.peer.displayName} (@${data.conversation.peer.username})`)
  } catch (error) {
    setStatus(`打开私聊失败：${error.message}`, 'error')
  }
}

async function openSidebarEntry() {
  const entry = sidebarEntries(state)[state.sidebarIndex]
  if (!entry) {
    setStatus('面板为空：先用 /create 建群或用 /dm 开私聊', 'error')
    return
  }
  if (entry.kind === 'group') await openGroup(entry.data)
  else await openDirect({ conversationId: entry.id })
}

function appendMessage(message) {
  state.messages.push(message)
  state.follow = true
  state.selectedIndex = Math.max(0, state.messages.length - 1)
  requestRender()
}

function handleEvent(frame) {
  const data = frame.data ?? {}
  switch (frame.e) {
    case 'message.new':
      if (state.current?.kind === 'group' && data.message?.groupId === state.current.group.id) {
        appendMessage(data.message)
      } else {
        void refreshGroups()
      }
      return
    case 'dm.message':
      if (!data.conversation || !data.message) return
      if (state.current?.kind === 'dm' && data.conversation.id === state.current.direct.id) {
        state.current = { ...state.current, direct: { ...state.current.direct, ...data.conversation } }
        appendMessage(data.message)
      } else {
        void refreshDms()
      }
      return
    case 'group.created':
    case 'group.joined':
      void refreshGroups()
      return
    case 'presence.changed':
    default:
      return
  }
}

async function sendText(text) {
  if (!state.current) {
    setStatus('先打开群组或私聊', 'error')
    return
  }
  try {
    if (state.current.kind === 'dm') {
      await connection.request('dm.send', {
        conversationId: state.current.direct.id,
        text,
        replyTo: state.replyTarget?.id,
      })
      setStatus(`已发送给 @${state.current.direct.peer.username}`, 'ok')
    } else {
      await connection.request('messages.send', {
        groupId: state.current.group.id,
        text,
        replyTo: state.replyTarget?.id,
      })
      setStatus('已发送', 'ok')
    }
    state.replyTarget = null
    state.input = ''
    requestRender()
  } catch (error) {
    setStatus(`发送失败：${error.message}`, 'error')
  }
}

async function handleCommand(line) {
  const [name, ...rest] = line.trim().split(/\s+/)
  const argument = rest.join(' ').trim()
  if (name === '/dm') {
    if (!argument) {
      setStatus('用法：/dm <用户名>', 'error')
      return true
    }
    await openDirect({ username: argument.replace(/^@/, '') })
    return true
  }
  if (name === '/dms') {
    await refreshDms()
    setStatus('私聊列表已刷新')
    return true
  }
  if (name === '/create') {
    if (!argument) {
      setStatus('用法：/create <群名>', 'error')
      return true
    }
    try {
      const { group } = await connection.request('groups.create', { name: argument })
      await refreshGroups()
      await openGroup(group)
    } catch (error) {
      setStatus(`建群失败：${error.message}`, 'error')
    }
    return true
  }
  if (name === '/invite') {
    if (!argument) {
      setStatus('用法：/invite <用户名>', 'error')
      return true
    }
    if (state.current?.kind !== 'group') {
      setStatus('先打开一个群组', 'error')
      return true
    }
    try {
      await connection.request('groups.invite', {
        groupId: state.current.group.id,
        username: argument.replace(/^@/, ''),
      })
      await refreshGroups()
      await openGroup(state.current.group)
    } catch (error) {
      setStatus(`邀请失败：${error.message}`, 'error')
    }
    return true
  }
  return false
}

async function submitInput() {
  const line = state.input
  if (!line.trim()) return
  state.input = ''
  if (line.trim().startsWith('/') && (await handleCommand(line))) {
    requestRender()
    return
  }
  await sendText(line)
}

function cleanup() {
  if (closing) return
  closing = true
  unsubscribeEvent()
  try {
    process.stdin.setRawMode(false)
  } catch {
    // stdin may already be gone
  }
  process.stdin.pause()
  leaveFullscreen()
  connection.close('client exit')
}

function quit() {
  cleanup()
  process.exit(0)
}

function handleKey(key) {
  const action = applyKey(state, key)
  if (action === 'quit') quit()
  else if (action === 'open') void openSidebarEntry()
  else if (action === 'submit') void submitInput()
  else if (action === 'render') requestRender()
}

async function init() {
  ready = true
  enterFullscreen()
  process.stdin.setRawMode?.(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    for (const key of parseKeys(chunk)) handleKey(key)
  })
  unsubscribeEvent = connection.onEvent(handleEvent)
  connection.onClose((reason) => {
    if (closing) return
    cleanup()
    console.error(`\n连接断开：${reason}`)
    process.exit(1)
  })
  process.stdout.on('resize', requestRender)
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)

  requestRender()
  try {
    const [{ groups }, { conversations }] = await Promise.all([
      connection.request('groups.list'),
      connection.request('dm.list'),
    ])
    applyGroups(groups)
    applyDms(conversations)
    const firstGroup = state.groups[0]
    if (firstGroup) await openGroup(firstGroup)
    else if (state.dms[0]) await openDirect({ conversationId: state.dms[0].id })
    else setStatus('还没有群组或私聊：用 /create 建群，或用 /dm <用户名> 开私聊')
  } catch (error) {
    setStatus(`初始化失败：${error.message}`, 'error')
  }
}

await init()
