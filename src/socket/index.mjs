import { AsyncResource } from 'node:async_hooks'
import { RuntimeError } from '../message/error.mjs'
import { buildSystemModel, mountTarget } from '../model/index.mjs'
import { Envelope } from '../message/envelope.mjs'
import { crudMessages, messageType, rejected } from '../message/messages.mjs'
import { Bus } from '../bus/index.mjs'

export class Socket {
  #bus = new Bus()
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

  async mount(source, { load, types, dependencies = entry => structuredClone(entry.deps ?? {}), observe } = {}) {
    if (this.#started) throw new Error('Socket already mounted')
    const { modules, subsystems, owners } = buildSystemModel(source, { messageType, crudMessages, types })
    this.#started = true
    for (const name of new Set([rejected, ...Array.from(modules.values()).flatMap(module =>
      module.capabilities.filter(item => item.action === 'publishes').map(item => item.name))])) {
      if (observe) this.#bus.subscribe(name, event => observe(event, true))
    }

    for (const entry of source.mounts) {
      const target = mountTarget(entry)
      const module = modules.get(target.slot + ':' + target.module)
      const sender = target.slot + ':' + target.module
      const record = { ...target, plug: entry.plug, state: 'starting', rejections: [] }
      this.#attendance.push(record)
      const subscriptions = []
      const mount = { record, subscriptions }
      this.#mounts.set(sender, mount)
      const active = () => record.state === 'starting' || record.state === 'running'
      const can = (action, name) => module.capabilities.some(item => item.action === action && item.name === name)
      const envelope = (name, payload, metadata = {}) => Envelope(name, payload, { ...metadata, sender })
      const authorize = (action, name) => {
        if (active() && can(action, name)) return
        const detail = { action, name, time: new Date().toISOString() }
        record.rejections.push(detail)
        void this.#report(envelope(rejected, detail))
        throw new RuntimeError('FORBIDDEN', 'Socket rejected ' + action + ': ' + name)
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
        const plugin = await load(entry.file)
        if (plugin.plug !== entry.plug || typeof plugin.start !== 'function') throw new Error('Invalid plug export')
        const slot = Object.freeze({
          id: target.slot, subsystem: target.slot, module: target.module,
          layer: subsystems.get(target.slot).layer, kind: module.kind,
          entities: Object.freeze([...module.entities]),
        })
        const deps = await dependencies(entry, slot, {
          ownerOf: entity => modules.get(owners.get(entity))?.subsystem,
          assertPublish: name => authorize('publishes', name),
        })
        const cleanup = await plugin.start(Object.freeze({ bus, core: Object.freeze({ envelope, crudMessages }), deps, slot }))
        if (typeof cleanup === 'function') mount.cleanup = cleanup
        record.state = 'running'
      } catch (error) {
        record.state = 'failed'
        record.error = error?.message ?? String(error)
        for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
      }
    }
    return this.attendance
  }
}
