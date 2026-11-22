// FIFO 数组与 flush timer helper。timer 句柄在 machine.fifo.timer；clock 由 machine 注入。

export function push(fifo, item) {
  fifo.items.push(item)
}

export function isEmpty(fifo) {
  return fifo.items.length === 0
}

export function spliceAll(fifo) {
  return fifo.items.splice(0)
}

export function cancelTimer(machine) {
  if (machine.fifo.timer === null) return
  machine.deps.clock.clearTimeout(machine.fifo.timer)
  machine.fifo.timer = null
}

/** 已有 timer 不因新块重置；callback 用 handle 身份校验，旧 callback 只能 no-op。 */
export function ensureTimer(machine, sec, onFire) {
  if (machine.fifo.timer !== null) return
  const handle = machine.deps.clock.setTimeout(() => {
    if (machine.fifo.timer !== handle) return
    machine.fifo.timer = null
    onFire()
  }, sec * 1000)
  machine.fifo.timer = handle
}
