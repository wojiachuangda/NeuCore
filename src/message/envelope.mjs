import { randomUUID } from 'node:crypto'
import { messageType } from './messages.mjs'

export function Envelope(name, payload, { sender, time = new Date().toISOString(), cause = null }, classify = messageType) {
  classify(name)
  if (typeof sender !== 'string' || !sender || !Number.isFinite(Date.parse(time))) {
    throw new TypeError('Envelope requires sender and valid time')
  }
  return Object.freeze({ id: randomUUID(), name, sender, time, cause: cause?.id ?? cause, payload: structuredClone(payload) })
}
