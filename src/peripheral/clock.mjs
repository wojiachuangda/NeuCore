import { messageType } from '../message/messages.mjs'

export class Clock {
  schedule({ at, bus, event }) {
    const time = new Date(at).getTime()
    if (!Number.isFinite(time) || messageType(event.name) !== 'event') throw new Error('Invalid clock setting')
    let timer
    let resolve
    let reject
    const completion = new Promise((ok, fail) => { resolve = ok; reject = fail })
    const tick = () => {
      const delay = time - Date.now()
      if (delay > 0) {
        timer = setTimeout(tick, Math.min(delay, 2 ** 31 - 1))
        return
      }
      Promise.resolve()
        .then(() => bus.publish({ ...event, time: new Date().toISOString() }))
        .then(resolve, reject)
    }
    timer = setTimeout(tick, 0)
    return { completion, cancel() { clearTimeout(timer); resolve() } }
  }
}

export const plug = 'base:clock'

export function start({ bus, core, deps }) {
  const { schedules = [], ready, assertPublish } = deps
  if (!Array.isArray(schedules)) throw new TypeError('Expected clock schedules')
  for (const { name, at, afterMs } of schedules) {
    if (messageType(name) !== 'event' || (at === undefined) === (afterMs === undefined) ||
        (at !== undefined && (typeof at !== 'string' || !Number.isFinite(Date.parse(at)))) ||
        (afterMs !== undefined && (!Number.isSafeInteger(afterMs) || afterMs < 0 ||
          afterMs > 8.64e15 - Date.now()))) throw new TypeError('Invalid clock schedule: ' + name)
    assertPublish?.(name)
  }
  const clock = new Clock()
  const pending = new Set()
  let stopped = false
  const report = error => process.emitWarning(error instanceof Error ? error : String(error), { code: 'NEUCORE_CLOCK' })
  Promise.resolve(ready).then(() => {
    if (stopped) return
    const startedAt = Date.now()
    for (const { name, at, afterMs, payload } of schedules) {
      const timer = clock.schedule({ at: at ?? startedAt + afterMs, bus, event: core.envelope(name, payload) })
      pending.add(timer)
      void timer.completion.catch(report).finally(() => pending.delete(timer))
    }
  }).catch(report)

  return () => {
    stopped = true
    for (const timer of pending) timer.cancel()
    pending.clear()
  }
}
