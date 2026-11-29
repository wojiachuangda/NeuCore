import { randomUUID } from 'node:crypto'
import { isDate, isDateTime } from './temporal.mjs'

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
  date: isDate,
  datetime: isDateTime,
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

function bounds(field, path, min, max, valid) {
  for (const key of [min, max]) {
    if (Object.hasOwn(field, key) && !valid(field[key])) throw new TypeError('Invalid ' + key + ': ' + path)
  }
  if (field[min] > field[max]) throw new TypeError(min + ' exceeds ' + max + ': ' + path)
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const constraintTypes = {
  minLength: 'string', maxLength: 'string', pattern: 'string',
  min: 'number', max: 'number', integer: 'number',
  items: 'list', minItems: 'list', maxItems: 'list', appendOnly: 'list',
}
const count = value => Number.isSafeInteger(value) && value >= 0

function compileField(field, path, resolveValue, entityIds, { embedded = false, item = false } = {}) {
  if (!record(field) || (embedded && !item && field.type === 'ref')) throw new TypeError('Invalid field: ' + path)
  if (field.type === 'ref' && Object.hasOwn(field, 'to') &&
      (typeof field.to !== 'string' || !entityIds.has(field.to))) {
    throw new TypeError('Unknown reference kind: ' + path + ' → ' + field.to)
  }

  for (const [key, type] of Object.entries(constraintTypes)) {
    if (Object.hasOwn(field, key) && field.type !== type) throw new TypeError(key + ' requires ' + type + ': ' + path)
  }
  let pattern
  let validateItem
  let validateValue
  const fail = (fieldPath, details) => {
    throw new FieldError('Invalid value: ' + fieldPath, fieldPath, 'invalidValue', { expected: field.type, ...details })
  }
  if (field.type === 'value') {
    validateValue = resolveValue(field.kind)
  } else {
    if (!Object.hasOwn(checks, field.type)) throw new TypeError('Unknown field type: ' + path + ' (' + field.type + ')')
    if (field.type === 'enum' && !Array.isArray(field.values)) throw new TypeError('Expected enum values: ' + path)
  }
  if (field.type === 'string') {
    bounds(field, path, 'minLength', 'maxLength', count)
    if (Object.hasOwn(field, 'pattern')) {
      try {
        if (typeof field.pattern !== 'string') throw new TypeError()
        pattern = new RegExp(field.pattern, 'u')
      } catch {
        throw new TypeError('Invalid pattern: ' + path)
      }
    }
  }
  if (field.type === 'number') {
    bounds(field, path, 'min', 'max', Number.isFinite)
    if (Object.hasOwn(field, 'integer') && typeof field.integer !== 'boolean') throw new TypeError('Invalid integer: ' + path)
  }
  if (field.type === 'list') {
    bounds(field, path, 'minItems', 'maxItems', count)
    if (Object.hasOwn(field, 'appendOnly') && typeof field.appendOnly !== 'boolean') {
      throw new TypeError('Invalid appendOnly: ' + path)
    }
    if (Object.hasOwn(field, 'items')) {
      validateItem = compileField(field.items, path + '.items', resolveValue, entityIds, { embedded, item: true })
    }
  }

  const validate = (value, fieldPath) => {
    if (value == null) {
      if (field.required) throw new FieldError('Invalid value: ' + fieldPath, fieldPath, 'required')
      if (item) fail(fieldPath)
      return
    }
    if (validateValue) return validateValue(value, fieldPath)
    if (!checks[field.type](value, field)) {
      fail(fieldPath, field.type === 'enum' ? { values: structuredClone(field.values) } : undefined)
    }
    if (field.type === 'string') {
      if (field.minLength !== undefined || field.maxLength !== undefined) {
        const actual = Array.from(segmenter.segment(value)).length
        if (actual < field.minLength) fail(fieldPath, { minLength: field.minLength, actual })
        if (actual > field.maxLength) fail(fieldPath, { maxLength: field.maxLength, actual })
      }
      if (pattern && !pattern.test(value)) fail(fieldPath, { pattern: field.pattern })
    }
    if (field.type === 'number') {
      if (field.integer && !Number.isInteger(value)) fail(fieldPath, { integer: true })
      if (value < field.min) fail(fieldPath, { min: field.min, actual: value })
      if (value > field.max) fail(fieldPath, { max: field.max, actual: value })
    }
    if (field.type === 'list') {
      const actual = value.length
      if (actual < field.minItems) fail(fieldPath, { minItems: field.minItems, actual })
      if (actual > field.maxItems) fail(fieldPath, { maxItems: field.maxItems, actual })
      if (validateItem) {
        for (let index = 0; index < actual; index++) validateItem(value[index], fieldPath + '.' + index)
      }
    }
  }
  if (Object.hasOwn(field, 'default')) {
    if (item) throw new TypeError('Set defaults on the containing list field: ' + path)
    if (embedded) throw new TypeError('Set defaults on the containing value field: ' + path)
    validate(field.default, path)
  }
  return validate
}

function fieldChecks(fields, label, resolveValue, errors, entityIds, embedded = false) {
  if (!record(fields)) throw new TypeError('Expected fields: ' + label)
  const validators = new Map()
  for (const [name, field] of Object.entries(fields)) {
    try {
      const path = label + '.' + name
      if (reserved.has(name)) throw new TypeError('Invalid field: ' + path)
      validators.set(name, compileField(field, path, resolveValue, entityIds, { embedded }))
    } catch (error) {
      errors.push(error)
    }
  }
  return validators
}

export function visitFields(fields, values, previous, visit, valueKinds = {}) {
  const visitField = (field, value, prior, path) => {
    visit(field, value, prior, path)
    if (value == null && prior == null) return
    if (field.type === 'value') {
      const parts = valueKinds[field.kind]?.fields ?? {}
      for (const [name, part] of Object.entries(parts)) visitField(part, value?.[name], prior?.[name], path + '.' + name)
    }
    if (field.type === 'list' && field.items) {
      const length = Math.max(Array.isArray(value) ? value.length : 0, Array.isArray(prior) ? prior.length : 0)
      for (let index = 0; index < length; index++) visitField(field.items, value?.[index], prior?.[index], path + '.' + index)
    }
  }
  for (const [name, field] of Object.entries(fields)) visitField(field, values?.[name], previous?.[name], name)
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

function valueValidators(definitions, errors, entityIds) {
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
      const validate = fieldValidator(fieldChecks(definitions[name]?.fields, name, resolve, errors, entityIds, true), name)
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
  const pending = new Map()
  if (!Array.isArray(definitions)) errors.push(new TypeError('kinds must be an array'))
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const id = definition?.id
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(id) || pending.has(id)) {
      errors.push(new Error('Invalid or duplicate kind: ' + id))
    } else pending.set(id, definition)
  }
  const ids = new Set(pending.keys())
  const valueKinds = structuredClone(values)
  const resolveValue = valueValidators(valueKinds, errors, ids)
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
        static visitFields(values, previous, visit) { visitFields(fields, values, previous, visit, valueKinds) }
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
