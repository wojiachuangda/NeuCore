import { isDeepStrictEqual } from 'node:util'
import { compareDateTimes } from '../type/temporal.mjs'
import { newInstance, visitFields } from '../type/index.mjs'
import { RuntimeError } from '../message/error.mjs'
import { crudMessages } from '../message/messages.mjs'

export const plug = 'base:crud'

const present = value => value !== undefined && value !== null && value !== ''
const reserved = new Set(['id', 'kind', 'createdAt', 'updatedAt', '__proto__', 'constructor', 'prototype'])
const invalid = (message, details) => new RuntimeError('INVALID', message, details)
const missing = (entity, id) => new RuntimeError('NOT_FOUND', 'Unknown record: ' + id,
  { rule: 'notFound', entity, id: id ?? null })
const byId = records => new Map(records.map(record => [record.id, record]))
const fieldsOf = ({ id, kind, createdAt, updatedAt, ...fields }) => fields

const comparison = {
  '<': difference => difference < 0,
  '<=': difference => difference <= 0,
  '>': difference => difference > 0,
  '>=': difference => difference >= 0,
}

function normalizeCompareBlanks(values, rules) {
  const normalized = { ...values }
  for (const [left, , right] of rules?.compare ?? []) {
    for (const field of [left, right]) {
      if (normalized[field] === '') normalized[field] = null
    }
  }
  return normalized
}

function walkFields(Type, record, previous, check) {
  if (Type.visitFields) Type.visitFields(record, previous, check)
  else visitFields(Type.fields, record, previous, check)
}

function validateAppendOnly(Type, entity, record, previous) {
  walkFields(Type, record, previous, (definition, value, prior, field) => {
    if (definition.type !== 'list' || !definition.appendOnly || !Array.isArray(prior)) return
    if (value != null && !Array.isArray(value)) return
    const next = value ?? []
    const index = prior.findIndex((item, index) => index >= next.length || !isDeepStrictEqual(item, next[index]))
    if (index !== -1) {
      throw new RuntimeError('CONFLICT', 'Append-only list changed: ' + field,
        { rule: 'appendOnly', entity, field, index })
    }
  })
}

function validateReferences(Type, entity, record, records, listReferences) {
  const check = (definition, value, _prior, field) => {
    if (definition.type !== 'ref' || value == null) return
    const target = records.get(value)
    const details = { rule: 'reference', entity, field, target: value, to: definition.to ?? null }
    if (!target) throw invalid('Missing reference target: ' + field + ' → ' + value, details)
    if (definition.to !== undefined && target.kind !== definition.to) {
      throw invalid('Wrong reference kind: ' + field + ' requires ' + definition.to, details)
    }
  }
  if (listReferences) walkFields(Type, record, undefined, check)
  else {
    for (const [field, definition] of Object.entries(Type.fields)) check(definition, record[field], undefined, field)
  }
}

function validate(types, business, record, previous, records, { listReferences = true } = {}) {
  const entity = record.kind
  const rules = business[entity] ?? {}
  const { unique = [], states = {}, exclusive = [], lifecycle } = rules
  for (const rule of unique) {
    const fields = Array.isArray(rule) ? rule : [rule]
    if (!fields.every(field => present(record[field]))) continue
    for (const other of records.values()) {
      if (other.id !== record.id && other.kind === record.kind &&
          fields.every(field => other[field] === record[field])) {
        throw new RuntimeError('CONFLICT', 'Duplicate value: ' + fields.join(' + '),
          { rule: 'unique', entity, fields, conflictWith: other.id })
      }
    }
  }
  const state = lifecycle?.field ?? 'status'
  const prior = previous?.[state]
  const current = record[state]
  if (lifecycle) {
    const allowed = previous ? lifecycle.transitions?.[prior] ?? [] : lifecycle.initial
    if ((!previous || prior !== current) && !allowed.includes(current)) {
      throw invalid('Invalid lifecycle transition',
        { rule: 'lifecycle', entity, field: state, from: prior ?? null, to: current ?? null, allowed: [...allowed] })
    }
  }
  for (const field of states[current]?.required ?? []) {
    if (!present(record[field])) throw invalid('Required field: ' + field, { rule: 'required', entity, field, state: current ?? null })
  }
  const readOnly = new Set([...(states[prior]?.readOnly ?? []), ...(states[current]?.readOnly ?? [])])
  for (const field of readOnly) {
    if (previous && JSON.stringify(previous[field]) !== JSON.stringify(record[field])) {
      const lockedState = states[prior]?.readOnly?.includes(field) ? prior : current
      throw invalid('Read-only field: ' + field, { rule: 'readOnly', entity, field, state: lockedState ?? null })
    }
  }
  for (const pair of exclusive) {
    if (pair.filter(field => present(record[field])).length > 1) {
      throw invalid('Mutually exclusive fields: ' + pair.join(', '), { rule: 'exclusive', entity, fields: [...pair] })
    }
  }
  const Type = types.get(entity)
  const fieldTypes = Type.fields
  for (const [left, operator, right] of rules.compare ?? []) {
    const first = record[left]
    const second = record[right]
    if (!present(first) || !present(second)) continue
    const difference = fieldTypes[left].type === 'datetime'
      ? compareDateTimes(first, second)
      : first < second ? -1 : first > second ? 1 : 0
    if (!comparison[operator](difference)) {
      throw invalid('Field comparison failed: ' + left + ' ' + operator + ' ' + right,
        { rule: 'compare', entity, fields: [left, right], operator, values: [first, second] })
    }
  }
  validateReferences(Type, entity, record, records, listReferences)
  const visited = new Set()
  for (let cursor = record; cursor;) {
    const parent = business[cursor.kind]?.parent
    if (visited.has(cursor.id)) {
      throw invalid('Parent cycle: ' + cursor.id,
        { rule: 'parentCycle', entity, field: rules.parent ?? parent, id: cursor.id })
    }
    visited.add(cursor.id)
    cursor = parent ? records.get(cursor[parent]) : undefined
  }
}

function recordsAfterDeletion(records, { id, kind }, types, business) {
  const deleted = new Set([id])
  const referenceFields = new Map(Array.from(types, ([kind, Type]) =>
    [kind, Object.entries(Type.fields).filter(([, field]) => field.type === 'ref').map(([name]) => name)]))
  const links = record => (referenceFields.get(record.kind) ?? [])
    .filter(field => deleted.has(record[field]))
    .map(field => [field, business[record.kind]?.references?.[field] ?? 'restrict'])
  let changed
  do {
    changed = false
    for (const record of records) {
      if (!deleted.has(record.id) && links(record).some(([, action]) => action === 'cascade')) {
        deleted.add(record.id)
        changed = true
      }
    }
  } while (changed)
  const survivors = records.filter(record => !deleted.has(record.id))
  const blockers = new Map()
  for (const record of survivors) {
    for (const [field, action] of links(record)) {
      if (action !== 'restrict') continue
      const key = JSON.stringify([record.kind, field])
      if (!blockers.has(key)) blockers.set(key, { entity: record.kind, field, ids: [] })
      blockers.get(key).ids.push(record.id)
    }
  }
  if (blockers.size) {
    throw new RuntimeError('CONFLICT', 'Referenced record cannot be deleted',
      { rule: 'restrict', entity: kind, id, blockedBy: [...blockers.values()] })
  }
  const updated = []
  const remaining = survivors.map(original => {
    const record = { ...original }
    let cleared = false
    for (const [field, action] of links(record)) {
      if (action === 'clear') {
        record[field] = null
        cleared = true
      }
    }
    if (cleared) {
      record.updatedAt = new Date().toISOString()
      updated.push(record)
    }
    return record
  })
  return { deleted, remaining, updated }
}

export function migrate({ repository, types, business, steps }) {
  for (const step of steps) {
    if (!types.has(step.kind) || !['rename', 'add', 'remove', 'replace'].includes(step.action) ||
        typeof step.field !== 'string' || reserved.has(step.field) ||
        (step.action === 'rename' && (typeof step.to !== 'string' || reserved.has(step.to)))) {
      throw new Error('Invalid migration step')
    }
  }
  const records = repository.list()
  repository.backup()
  const migrated = records.map(record => {
    for (const { kind, action, field, to, from, value } of steps) {
      if (kind !== record.kind) continue
      switch (action) {
        case 'rename':
          if (Object.hasOwn(record, field)) {
            if (Object.hasOwn(record, to)) throw new Error('Migration destination already exists: ' + to)
            record[to] = record[field]
            delete record[field]
          }
          break
        case 'add':
          if (!Object.hasOwn(record, field)) record[field] = structuredClone(value)
          break
        case 'remove':
          delete record[field]
          break
        case 'replace':
          if (JSON.stringify(record[field]) === JSON.stringify(from)) record[field] = structuredClone(value)
          break
        default:
          throw new Error('Invalid migration action: ' + action)
      }
    }
    types.get(record.kind).validate(fieldsOf(record))
    return record
  })
  const index = byId(migrated)
  for (const record of migrated) validate(types, business, record, record, index)
  repository.replace(migrated)
  return migrated
}

function inputObject(value, entity, field = null) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('Expected an object', { rule: 'invalidValue', entity, field, expected: 'object' })
  }
  return value
}

function validateInput(action) {
  try {
    return action()
  } catch (error) {
    if (error instanceof TypeError && error.details) throw invalid(error.message, error.details)
    throw error
  }
}

export function start({ bus, core, deps: { repository, types, business, ownerOf = () => undefined, assertPublish = () => {} }, slot }) {
  for (const entity of slot.entities) {
    const Type = types.get(entity)
    const names = crudMessages({ subsystem: slot.subsystem, entity })
    const notify = (name, record, cause) => bus.publish(core.envelope(name, record, { cause }))
    const update = (records, record, previous) => {
      const index = byId(records)
      index.set(record.id, record)
      validate(types, business, record, previous, index)
      repository.replace([...index.values()])
    }
    bus.subscribe(names.create, async message => {
      const values = normalizeCompareBlanks(inputObject(message.payload, entity), business[entity])
      const record = { ...validateInput(() => newInstance(Type, values)) }
      update(repository.list(), record)
      await notify(names.created, record, message)
      return record
    })
    bus.subscribe(names.query, ({ payload }) => {
      const records = repository.list().filter(record => record.kind === entity)
      if (payload?.id === undefined) return records
      const record = records.find(record => record.id === payload.id)
      if (!record) throw missing(entity, payload.id)
      return record
    })
    bus.subscribe(names.update, async message => {
      const { id, changes } = inputObject(message.payload, entity)
      const records = repository.list()
      const previous = records.find(record => record.id === id && record.kind === entity)
      if (!previous) throw missing(entity, id)
      const fields = { ...fieldsOf(previous), ...normalizeCompareBlanks(inputObject(changes, entity, 'changes'), business[entity]) }
      validateAppendOnly(Type, entity, fields, previous)
      validateInput(() => Type.validate(fields))
      const record = { ...previous, ...fields, updatedAt: new Date().toISOString() }
      update(records, record, previous)
      await notify(names.updated, record, message)
      return record
    })
    bus.subscribe(names.delete, async message => {
      const { id } = inputObject(message.payload, entity)
      const records = repository.list()
      const record = records.find(item => item.id === id && item.kind === entity)
      if (!record) throw missing(entity, id)
      const { deleted, remaining, updated } = recordsAfterDeletion(records, record, types, business)
      const before = byId(records)
      const after = byId(remaining)
      for (const item of updated) {
        validateInput(() => types.get(item.kind).validate(fieldsOf(item)))
        validate(types, business, item, before.get(item.id), after, { listReferences: false })
      }
      const effects = [[names.deleted, { ...record, deletedIds: [...deleted] }]]
      const appendEffect = (item, action) => {
        const subsystem = item.kind === entity ? slot.subsystem : ownerOf(item.kind)
        effects.push([crudMessages({ subsystem, entity: item.kind })[action], item])
      }
      for (const item of updated) appendEffect(item, 'updated')
      for (const deletedId of deleted) if (deletedId !== id) appendEffect(before.get(deletedId), 'deleted')
      for (const [name] of effects) assertPublish(name)
      repository.replace(remaining)
      for (const [name, item] of effects) await notify(name, item, message)
      return record
    })
  }
}
