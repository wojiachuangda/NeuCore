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
  boolean: value => typeof value === 'boolean',
  enum: (value, field) => field.values.includes(value),
  list: Array.isArray,
  ref: value => typeof value === 'string' && value.length > 0,
  object: value => typeof value === 'object' && !Array.isArray(value),
}

const reserved = new Set(['id', 'kind', 'createdAt', 'updatedAt', '__proto__', 'constructor', 'prototype'])
const record = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))

class FieldError extends TypeError {
  constructor(message, path, rule, extra) {
    super(message)
    const [entity, ...parts] = path.split('.')
    this.details = { rule, entity, field: parts.join('.') || null, ...extra }
  }
}

function fieldChecks(fields, label, resolveValue, errors, entityIds = null) {
  if (!record(fields)) throw new TypeError('Expected fields: ' + label)
  const validators = new Map()
  for (const [name, field] of Object.entries(fields)) {
    try {
      const path = label + '.' + name
      if (reserved.has(name) || !record(field) || (!entityIds && field.type === 'ref')) {
        throw new TypeError('Invalid field: ' + path)
      }
      if (field.type === 'ref' && Object.hasOwn(field, 'to') &&
          (typeof field.to !== 'string' || !entityIds.has(field.to))) {
        throw new TypeError('Unknown reference kind: ' + path + ' → ' + field.to)
      }
      let check
      if (field.type === 'value') {
        const validate = resolveValue(field.kind)
        check = (value, path) => {
          validate(value, path)
          return true
        }
      } else {
        if (!Object.hasOwn(checks, field.type)) throw new TypeError('Unknown field type: ' + path + ' (' + field.type + ')')
        if (field.type === 'enum' && !Array.isArray(field.values)) {
          throw new TypeError('Expected enum values: ' + path)
        }
        check = value => checks[field.type](value, field)
      }
      const validateField = (value, path) => {
        if (value == null) {
          if (field.required) throw new FieldError('Invalid value: ' + path, path, 'required')
          return
        }
        if (!check(value, path)) {
          const extra = { expected: field.type }
          if (field.type === 'enum') extra.values = structuredClone(field.values)
          throw new FieldError('Invalid value: ' + path, path, 'invalidValue', extra)
        }
      }
      if (Object.hasOwn(field, 'default')) {
        if (!entityIds) throw new TypeError('Set defaults on the containing value field: ' + path)
        validateField(field.default, path)
      }
      validators.set(name, validateField)
    } catch (error) {
      errors.push(error)
    }
  }
  return validators
}

function fieldValidator(validators, label) {
  return (values, path = label) => {
    if (!record(values)) throw new FieldError('Invalid value: ' + path, path, 'invalidValue', { expected: 'object' })
    for (const name of Object.keys(values)) {
      if (!validators.has(name)) {
        const field = path + '.' + name
        throw new FieldError('Unknown field: ' + field, field, 'unknownField')
      }
    }
    for (const [name, validate] of validators) validate(values[name], path + '.' + name)
  }
}

function valueValidators(definitions, errors) {
  if (!record(definitions)) {
    errors.push(new TypeError('Expected named value definitions'))
    definitions = {}
  }
  const pending = new Set()
  const validators = new Map()
  const resolve = name => {
    if (typeof name !== 'string' || !Object.hasOwn(definitions, name)) throw new Error('Unknown value kind: ' + name)
    if (pending.has(name)) throw new Error('Value kind cycle: ' + name)
    if (validators.has(name)) return validators.get(name)
    pending.add(name)
    try {
      const validate = fieldValidator(fieldChecks(definitions[name]?.fields, name, resolve, errors), name)
      validators.set(name, validate)
      return validate
    } finally {
      pending.delete(name)
    }
  }
  for (const name of Object.keys(definitions)) {
    try {
      resolve(name)
    } catch (error) {
      errors.push(error)
    }
  }
  return resolve
}

export function compileKinds(definitions, values = {}) {
  const errors = []
  const resolveValue = valueValidators(structuredClone(values), errors)
  const pending = new Map()
  if (!Array.isArray(definitions)) errors.push(new TypeError('kinds must be an array'))
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const id = definition?.id
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(id) || pending.has(id)) {
      errors.push(new Error('Invalid or duplicate kind: ' + id))
    } else pending.set(id, definition)
  }
  const ids = new Set(pending.keys())
  const types = new Map()
  const checksByKind = new Map()
  for (const [id, definition] of pending) {
    if (definition.extends != null && !ids.has(definition.extends)) {
      errors.push(new Error('Unknown parent: ' + id + ' → ' + definition.extends))
    }
    try {
      const fields = structuredClone(definition.fields ?? {})
      checksByKind.set(id, fieldChecks(fields, id, resolveValue, errors, ids))
    } catch (error) {
      errors.push(error)
    }
  }
  while (pending.size) {
    const count = pending.size
    for (const [id, definition] of pending) {
      const parent = definition.extends
      if (pending.has(parent)) continue
      const Base = types.get(parent) ?? class {}
      const fields = structuredClone({ ...Base.fields, ...definition.fields })
      const checks = new Map([...(checksByKind.get(parent) ?? []), ...(checksByKind.get(id) ?? [])])
      checksByKind.set(id, checks)
      const validate = fieldValidator(checks, id)
      class Kind extends Base {
        static kind = id
        static description = definition.description
        static get fields() { return structuredClone(fields) }
        static validate(values) { validate(values) }
      }
      types.set(id, Kind)
      pending.delete(id)
    }
    if (pending.size === count) {
      errors.push(new Error('Inheritance cycle: ' + [...pending.keys()].join(', ')))
      break
    }
  }
  return { types, errors }
}

export function defineKinds(definitions, registry = new Registry(), values = {}) {
  const { types, errors } = compileKinds(definitions, values)
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '))
  for (const Type of types.values()) registry.register(Type)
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
