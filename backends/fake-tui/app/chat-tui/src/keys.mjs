// Pure TUI key reducer. Mutates the small view state and returns one action for
// the async entry point to perform. Keeping this separate makes the `r` reply
// regression testable without a TTY.

export function applyKey(state, key) {
  if (key === 'ctrl-c') return 'quit'
  if (key === 'ctrl-u') {
    state.input = ''
    return 'render'
  }
  if (key === 'tab') {
    state.focus = state.focus === 'sidebar' ? 'messages' : state.focus === 'messages' ? 'input' : 'sidebar'
    return 'render'
  }
  if (key === 'escape') {
    if (state.replyTarget) {
      state.status = '已取消引用'
      state.statusLevel = 'info'
    }
    state.replyTarget = null
    return 'render'
  }
  if (key === 'up' || key === 'down') {
    const delta = key === 'up' ? -1 : 1
    if (state.focus === 'sidebar') {
      const total = (state.groups?.length ?? 0) + (state.dms?.length ?? 0)
      state.sidebarIndex = Math.max(0, Math.min(Math.max(0, total - 1), state.sidebarIndex + delta))
    } else if (state.focus === 'messages' && state.messages?.length) {
      state.selectedIndex = Math.max(0, Math.min(state.messages.length - 1, state.selectedIndex + delta))
    }
    return 'render'
  }
  if (key === 'enter') {
    if (state.focus === 'sidebar') return 'open'
    if (state.focus === 'messages') return null
    return 'submit'
  }
  if (key === 'r' && state.focus === 'messages') {
    const message = state.messages?.[state.selectedIndex]
    if (!message) return null
    state.replyTarget = message
    // Move to input immediately: otherwise the next typed "r..." is consumed
    // as another reply shortcut and the first character disappears.
    state.focus = 'input'
    state.status = `引用 ${message.senderName ?? ''}：${message.text ?? ''}`
    state.statusLevel = 'info'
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
