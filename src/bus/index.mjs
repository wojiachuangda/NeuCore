import { AsyncLocalStorage } from 'node:async_hooks'
import { RuntimeError } from '../message/error.mjs'
import { messageType } from '../message/messages.mjs'

export class Bus {
  #listeners = new Map()
  #handlers = new Map()
  #readOnly = new AsyncLocalStorage()

  #messageType

  constructor(classify = messageType) { this.#messageType = classify }

  #assertType(message, expected) {
    if (this.#messageType(message?.name) !== expected) throw new Error('Expected ' + expected)
  }

  subscribe(name, handler) {
    if (this.#readOnly.getStore()) throw new Error('Query cannot subscribe')
    if (typeof handler !== 'function') throw new TypeError('Expected handler')
    const listeners = this.#messageType(name) === 'event' ? this.#listeners : this.#handlers
    const entries = listeners.get(name) ?? new Set()
    if (listeners === this.#handlers && entries.size) throw new Error('Duplicate handler: ' + name)
    const entry = message => handler(message)
    entries.add(entry)
    listeners.set(name, entries)
    return () => entries.delete(entry)
  }

  async publish(event) {
    this.#assertType(event, 'event')
    if (this.#readOnly.getStore()) throw new Error('Query cannot publish')
    return Promise.allSettled(Array.from(this.#listeners.get(event.name) ?? [], async handler =>
      handler(structuredClone(event))))
  }

  async #dispatch(message) {
    const [handler] = this.#handlers.get(message.name) ?? []
    if (!handler) throw new RuntimeError('UNAVAILABLE', 'No handler: ' + message.name)
    return handler(structuredClone(message))
  }

  async request(message) {
    this.#assertType(message, 'request')
    if (this.#readOnly.getStore()) throw new Error('Query cannot request')
    return this.#dispatch(message)
  }

  async query(message) {
    this.#assertType(message, 'query')
    return this.#readOnly.run(true, () => this.#dispatch(message))
  }
}
