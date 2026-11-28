import { AsyncResource } from 'node:async_hooks'
import { RuntimeError } from '../message/error.mjs'
import { buildSystemModel, mountTarget } from '../model/index.mjs'
import { Envelope } from '../message/envelope.mjs'
import { crudMessages, createMessageType, messageType as defaultMessageType, rejected, socketQuery } from '../message/messages.mjs'
import { Bus } from '../bus/index.mjs'

export function validateSource(source, types) {
  let messageType = defaultMessageType
  const errors = []
  try {
    messageType = createMessageType(source.kind?.eventVerbs)
  } catch (error) {
    errors.push(error)
  }
  let model
  try {
    model = buildSystemModel(source, { messageType, crudMessages, types, reservedHandler: socketQuery })
  } catch (error) {
    errors.push(...(error instanceof AggregateError ? error.errors : [error]))
  }
  if (errors.length) throw new AggregateError(errors, 'Invalid system model')
  return { ...model, messageType }
}

export class Socket {
  #bus
  #attendance = []
  #mounts = new Map()
  #report = AsyncResource.bind(event => this.#bus.publish(event))
  #started = false

  get attendance() { return structuredClone(this.#attendance) }

  async unmount(slot, module) {
    const mount = this.#mounts.get(slot + ':' + module)
    if (!mount) throw new Error('Unknown mount: ' + slot + ':' + module)
    if (mount.record.state === 'stopping') return mount.stopping
    if (mount.record.state === 'starting') throw new Error('Plug is still starting: ' + slot + ':' + module)
    if (mount.record.state !== 'running') return structuredClone(mount.record)

    mount.record.state = 'stopping'
    for (const unsubscribe of mount.subscriptions.splice(0)) unsubscribe()
    mount.stopping = Promise.resolve().then(async () => {
      try {
        await mount.cleanup?.()
      } catch (error) {
        mount.record.error = error?.message ?? String(error)
        throw error
      } finally {
        mount.record.state = 'stopped'
        mount.cleanup = undefined
      }
      return structuredClone(mount.record)
    })
    return mount.stopping
  }

  async remount(slot, module) {
    const mount = this.#mounts.get(slot + ':' + module)
    if (!mount) throw new Error('Unknown mount: ' + slot + ':' + module)
    if (!['failed', 'stopped'].includes(mount.record.state)) {
      throw new Error('Cannot remount plug while ' + mount.record.state)
    }
    return this.#attach(mount)
  }

  async mount(source, { load, types, registry, dependencies = entry => structuredClone(entry.deps ?? {}), observe } = {}) {
    if (this.#started) throw new Error('Socket already mounted')
    const model = validateSource(source, types)
    const { modules, subsystems, owners, messageType } = model
    for (const Type of model.types.values()) registry?.register(Type)
    const entries = model.mounts
    this.#bus = new Bus(messageType)
    this.#bus.subscribe(socketQuery, ({ payload }) => this.#attendance
      .filter(({ slot, module }) => (payload?.slot === undefined || payload.slot === slot) &&
        (payload?.module === undefined || payload.module === module))
      .map(({ slot, module, plug, state, attempts, lastMountedAt, error, rejections }) => ({
        slot, module, plug, state, attempts, lastMountedAt,
        ...(error === undefined ? {} : { error }),
        rejectionCount: rejections.length,
      })))
    this.#started = true
    for (const name of new Set([rejected, ...Array.from(modules.values()).flatMap(module =>
      module.capabilities.filter(item => item.action === 'publishes').map(item => item.name))])) {
      if (observe) this.#bus.subscribe(name, event => observe(event, true))
    }

    for (const entry of entries) {
      const target = mountTarget(entry)
      const sender = target.slot + ':' + target.module
      const module = modules.get(sender)
      const record = { ...target, plug: entry.plug, attempts: 0, state: 'starting', lastMountedAt: null, rejections: [] }
      this.#attendance.push(record)
      const mount = {
        record, entry, sender, module, messageType, load, dependencies, observe, types: model.types,
        slot: Object.freeze({
          id: target.slot, subsystem: target.slot, module: target.module,
          layer: subsystems.get(target.slot).layer, kind: module.kind,
          entities: Object.freeze([...module.entities]),
        }),
        ownerOf: entity => modules.get(owners.get(entity))?.subsystem,
      }
      this.#mounts.set(sender, mount)
      await this.#attach(mount)
    }
    return this.attendance
  }

  async #attach(mount) {
    const { record, entry, sender, module, slot, messageType, load, dependencies, observe, ownerOf, types } = mount
    const subscriptions = []
    mount.subscriptions = subscriptions
    record.attempts++
    record.state = 'starting'
    delete record.error
    const active = () => mount.subscriptions === subscriptions &&
      (record.state === 'starting' || record.state === 'running')
    const can = (action, name) => module.capabilities.some(item => item.action === action && item.name === name)
    const envelope = (name, payload, metadata = {}) => Envelope(name, payload, { ...metadata, sender }, messageType)
    const authorize = (action, name) => {
      if (active() && can(action, name)) return
      const detail = { action, name, time: new Date().toISOString() }
      record.rejections.push(detail)
      void this.#report(envelope(rejected, detail))
      throw new RuntimeError('FORBIDDEN', 'Socket rejected ' + action + ': ' + name,
        { rule: 'forbidden', action, name: name ?? null, sender })
    }
    const send = async (operation, action, message) => {
      authorize(action, message?.name)
      if (typeof message.id !== 'string' || !Number.isFinite(Date.parse(message.time)) ||
          !Object.hasOwn(message, 'cause')) throw new TypeError('Expected an envelope')
      const outgoing = { ...structuredClone(message), sender }
      if (operation !== 'publish' && observe) {
        await observe(outgoing, false)
        if (!active()) authorize(action, outgoing.name)
      }
      return this.#bus[operation](outgoing)
    }
    const bus = Object.freeze({
      publish: message => send('publish', 'publishes', message),
      request: message => send('request', 'sends', message),
      query: message => send('query', 'sends', message),
      subscribe: (name, handler) => {
        authorize(messageType(name) === 'event' ? 'subscribes' : 'handles', name)
        if (typeof handler !== 'function') throw new TypeError('Expected handler')
        subscriptions.push(this.#bus.subscribe(name, message => {
          if (!active()) throw new RuntimeError('UNAVAILABLE', 'Plug is stopped: ' + sender)
          return handler(message)
        }))
      },
    })
    try {
      const plugin = await load(entry.file, { attempt: record.attempts })
      if (plugin.plug !== entry.plug || typeof plugin.start !== 'function') throw new Error('Invalid plug export')
      const deps = await dependencies(structuredClone(entry), slot, {
        ownerOf,
        types: new Map(types),
        assertPublish: name => authorize('publishes', name),
      })
      const cleanup = await plugin.start(Object.freeze({ bus, core: Object.freeze({ envelope, crudMessages, messageType }), deps, slot }))
      if (typeof cleanup === 'function') mount.cleanup = cleanup
      record.lastMountedAt = new Date().toISOString()
      record.state = 'running'
    } catch (error) {
      record.state = 'failed'
      record.error = error?.message ?? String(error)
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
    }
    return structuredClone(record)
  }
}
