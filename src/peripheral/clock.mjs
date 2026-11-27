import { Envelope } from '../message/envelope.mjs'
import { messageType } from '../message/messages.mjs'

const maxDate = 8.64e15
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const nextCycle = (scheduled, interval, now) =>
  scheduled + Math.max(1, Math.floor((now - scheduled) / interval) + 1) * interval

export class Clock {
  schedule({ at, everyMs, times, bus, event, makeEvent, skipPast = true }) {
    let scheduled = new Date(at).getTime()
    if (!Number.isFinite(scheduled)) throw new TypeError('Invalid clock time')
    if (everyMs !== undefined && !positiveInteger(everyMs)) throw new TypeError('Invalid everyMs')
    if (times !== undefined && !positiveInteger(times)) throw new TypeError('Invalid times')
    if (!makeEvent) {
      if (messageType(event?.name) !== 'event') throw new TypeError('Expected clock event')
      makeEvent = () => Envelope(event.name, event.payload, { sender: event.sender, cause: event.cause })
    }

    const now = Date.now()
    if (skipPast && everyMs !== undefined && scheduled < now) scheduled = nextCycle(scheduled, everyMs, now)
    let timer
    let stopped = false
    let sent = 0
    let resolve
    let reject
    const completion = new Promise((ok, fail) => { resolve = ok; reject = fail })
    const cancel = () => {
      stopped = true
      clearTimeout(timer)
      resolve()
    }
    const arm = () => {
      if (stopped) return
      if (scheduled > maxDate) return cancel()
      timer = setTimeout(tick, Math.max(0, Math.min(scheduled - Date.now(), 2 ** 31 - 1)))
    }
    const tick = async () => {
      if (stopped) return
      if (Date.now() < scheduled) return arm()
      try {
        const result = await bus.publish(makeEvent())
        if (stopped) return
        sent++
        if (everyMs === undefined || sent === times) {
          stopped = true
          resolve(result)
          return
        }
        scheduled = nextCycle(scheduled, everyMs, Date.now())
        arm()
      } catch (error) {
        stopped = true
        reject(error)
      }
    }
    arm()
    return { completion, cancel }
  }
}

export const plug = 'base:clock'

export function start({ bus, core, deps }) {
  const { schedules = [], ready, assertPublish } = deps
  if (!Array.isArray(schedules)) throw new TypeError('Expected clock schedules')
  const plans = schedules.map(({ name, at, afterMs, everyMs, times, payload }) => {
    if ((core.messageType ?? messageType)(name) !== 'event') throw new TypeError('Expected clock event: ' + name)
    if ((at === undefined) === (afterMs === undefined) ||
        (at !== undefined && (typeof at !== 'string' || !Number.isFinite(Date.parse(at)))) ||
        (afterMs !== undefined && (!Number.isSafeInteger(afterMs) || afterMs < 0 ||
          afterMs > maxDate - Date.now()))) throw new TypeError('Invalid at or afterMs: ' + name)
    if (everyMs !== undefined && !positiveInteger(everyMs)) throw new TypeError('Invalid everyMs: ' + name)
    if (times !== undefined && !positiveInteger(times)) throw new TypeError('Invalid times: ' + name)
    assertPublish?.(name)
    return { at: at === undefined ? undefined : Date.parse(at), afterMs, everyMs, times, name, payload }
  })

  const clock = new Clock()
  const pending = new Set()
  let stopped = false
  const report = error => process.emitWarning(error instanceof Error ? error : String(error), { code: 'NEUCORE_CLOCK' })
  Promise.resolve(ready).then(() => {
    if (stopped) return
    const startedAt = Date.now()
    for (const { name, at, afterMs, everyMs, times, payload } of plans) {
      if (at !== undefined && at < startedAt && everyMs === undefined) continue
      const timer = clock.schedule({
        at: at ?? startedAt + afterMs, everyMs, times, bus, skipPast: at !== undefined,
        makeEvent: () => core.envelope(name, payload),
      })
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
