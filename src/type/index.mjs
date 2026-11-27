import { randomUUID } from 'node:crypto'

export class Registry {
  #types = new Map()

  register(Type) {
    if (typeof Type !== 'function' || !Object.hasOwn(Type, 'kind')) throw new TypeError('Expected a kind class')
    if (this.#types.has(Type.kind)) throw new Error('Duplicate kind: ' + Type.kind)
    this.#types.set(Type.kind, Type)
  }

  children(kind) {
    if (!this.#types.has(kind)) throw new Error('Unknown kind: ' + kind)
    const parent = this.#types.get(kind)
    return [...this.#types.values()].filter(Type => Object.getPrototypeOf(Type) === parent)
  }
}

const checks = {
  string: value => typeof value === 'string',
  number: Number.isFinite,
  enum: (value, field) => field.values.includes(value),
  list: Array.isArray,
  ref: value => typeof value === 'string' && value.length > 0,
  object: value => typeof value === 'object' && !Array.isArray(value),
  value: () => true,
}

export function defineKinds(definitions, registry = new Registry()) {
  const pending = new Map(definitions.map(definition => [definition.id, definition]))
  if (pending.size !== definitions.length) throw new Error('Duplicate kind')
  const types = new Map()
  for (const { id, extends: parent } of pending.values()) {
    if (!/^[a-z][a-z0-9_-]*$/i.test(id ?? '')) throw new Error('Invalid kind id: ' + id)
    if (parent && !pending.has(parent)) throw new Error('Unknown parent: ' + parent)
  }
  while (pending.size) {
    const count = pending.size
    for (const [id, definition] of pending) {
      const parent = definition.extends
      if (parent && !types.has(parent)) continue
      const Base = types.get(parent) ?? class {}
      const fields = structuredClone({ ...Base.fields, ...definition.fields })
      for (const [name, field] of Object.entries(fields)) {
        if (['id', 'kind', 'createdAt', 'updatedAt', '__proto__', 'constructor', 'prototype'].includes(name) ||
          !Object.hasOwn(checks, field?.type) || (field.type === 'enum' && !Array.isArray(field.values))) {
          throw new Error('Invalid field: ' + id + '.' + name)
        }
      }
      class Kind extends Base {
        static kind = id
        static get fields() { return structuredClone(fields) }

        static validate(values) {
          for (const name of Object.keys(values)) {
            if (!Object.hasOwn(fields, name)) throw new TypeError('Unknown field: ' + id + '.' + name)
          }
          for (const [name, field] of Object.entries(fields)) {
            const value = values[name]
            if (value == null ? field.required : !checks[field.type](value, field)) {
              throw new TypeError('Invalid value: ' + id + '.' + name)
            }
          }
        }
      }
      registry.register(Kind)
      types.set(id, Kind)
      pending.delete(id)
    }
    if (pending.size === count) throw new Error('Inheritance cycle: ' + [...pending.keys()].join(', '))
  }
  return types
}

export function newInstance(Type, values = {}) {
  const fields = Type.fields
  const defaults = Object.fromEntries(Object.entries(fields)
    .filter(([, field]) => Object.hasOwn(field, 'default'))
    .map(([name, field]) => [name, field.default]))
  const data = structuredClone({ ...defaults, ...values })
  const time = new Date().toISOString()
  const id = randomUUID()
  Type.validate(data)
  return Object.assign(new Type(), data, { id, kind: Type.kind, createdAt: time, updatedAt: time })
}
