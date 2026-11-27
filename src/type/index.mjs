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
}

const reserved = new Set(['id', 'kind', 'createdAt', 'updatedAt', '__proto__', 'constructor', 'prototype'])
const record = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))

function fieldValidator(fields, label, resolveValue, embedded = false) {
  if (!record(fields)) throw new TypeError('Expected fields: ' + label)
  const validators = new Map()
  for (const [name, field] of Object.entries(fields)) {
    const path = label + '.' + name
    if (reserved.has(name) || !record(field) || (embedded && field.type === 'ref')) {
      throw new TypeError('Invalid field: ' + path)
    }
    let check
    if (field.type === 'value') {
      const validate = resolveValue(field.kind)
      check = (value, path) => {
        validate(value, path)
        return true
      }
    } else {
      if (!Object.hasOwn(checks, field.type) || (field.type === 'enum' && !Array.isArray(field.values))) {
        throw new TypeError('Invalid field: ' + path)
      }
      check = value => checks[field.type](value, field)
    }
    const validateField = (value, path) => {
      if (value == null ? field.required : !check(value, path)) throw new TypeError('Invalid value: ' + path)
    }
    if (Object.hasOwn(field, 'default')) {
      if (embedded) throw new TypeError('Set defaults on the containing value field: ' + path)
      validateField(field.default, path)
    }
    validators.set(name, validateField)
  }
  return (values, path = label) => {
    if (!record(values)) throw new TypeError('Invalid value: ' + path)
    for (const name of Object.keys(values)) {
      if (!validators.has(name)) throw new TypeError('Unknown field: ' + path + '.' + name)
    }
    for (const [name, validate] of validators) validate(values[name], path + '.' + name)
  }
}

function valueValidators(definitions) {
  if (!record(definitions)) throw new TypeError('Expected named value definitions')
  const pending = new Set()
  const validators = new Map()
  const resolve = name => {
    if (typeof name !== 'string' || !Object.hasOwn(definitions, name)) throw new Error('Unknown value kind: ' + name)
    if (pending.has(name)) throw new Error('Value kind cycle: ' + name)
    if (validators.has(name)) return validators.get(name)
    pending.add(name)
    const validate = fieldValidator(definitions[name]?.fields, name, resolve, true)
    pending.delete(name)
    validators.set(name, validate)
    return validate
  }
  for (const name of Object.keys(definitions)) resolve(name)
  return resolve
}

export function defineKinds(definitions, registry = new Registry(), values = {}) {
  const resolveValue = valueValidators(structuredClone(values))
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
      const validate = fieldValidator(fields, id, resolveValue)
      class Kind extends Base {
        static kind = id
        static get fields() { return structuredClone(fields) }
        static validate(values) { validate(values) }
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
