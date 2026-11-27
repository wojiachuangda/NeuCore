import { newInstance } from '../type/index.mjs'
import { crudMessages } from '../message/messages.mjs'

export const plug = 'base:crud'

const present = value => value !== undefined && value !== null && value !== ''
const reserved = new Set(['id', 'kind', 'createdAt', 'updatedAt', '__proto__', 'constructor', 'prototype'])
const fieldsOf = ({ id, kind, createdAt, updatedAt, ...fields }) => fields

function validate(rules, record, previous, records) {
  const { unique = [], states = {}, exclusive = [], parent, lifecycle } = rules
  for (const field of unique) {
    if (present(record[field]) && records.some(other =>
      other.id !== record.id && other.kind === record.kind && other[field] === record[field])) {
      throw new Error('Duplicate value: ' + field)
    }
  }
  const state = lifecycle?.field ?? 'status'
  const prior = previous?.[state]
  const current = record[state]
  if (lifecycle && (previous
    ? prior !== current && !lifecycle.transitions?.[prior]?.includes(current)
    : !lifecycle.initial.includes(current))) throw new Error('Invalid lifecycle transition')
  for (const field of states[current]?.required ?? []) {
    if (!present(record[field])) throw new Error('Required field: ' + field)
  }
  const readOnly = new Set([...(states[prior]?.readOnly ?? []), ...(states[current]?.readOnly ?? [])])
  for (const field of readOnly) {
    if (previous && JSON.stringify(previous[field]) !== JSON.stringify(record[field])) throw new Error('Read-only field: ' + field)
  }
  for (const pair of exclusive) {
    if (pair.filter(field => present(record[field])).length > 1) throw new Error('Mutually exclusive fields: ' + pair.join(', '))
  }
  if (parent && record[parent] === record.id) throw new Error('Cannot parent to self')
}

function recordsAfterDeletion(records, id, business) {
  const deleted = new Set([id])
  const links = record => Object.entries(business[record.kind]?.references ?? {})
    .filter(([field]) => deleted.has(record[field]))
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
  const remaining = records.filter(record => !deleted.has(record.id)).map(original => {
    const record = { ...original }
    for (const [field, action] of links(record)) {
      if (action === 'restrict') throw new Error('Referenced record cannot be deleted')
      if (action === 'clear') {
        record[field] = null
        record.updatedAt = new Date().toISOString()
      }
    }
    return record
  })
  return { deleted, remaining }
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
  for (const record of migrated) validate(business[record.kind] ?? {}, record, record, migrated)
  repository.replace(migrated)
  return migrated
}

export function start({ bus, core, deps: { repository, types, business }, slot }) {
  for (const entity of slot.entities) {
    const Type = types.get(entity)
    const rules = business[entity] ?? {}
    const names = crudMessages({ subsystem: slot.subsystem, entity })
    const notify = (name, record, cause) => bus.publish(core.envelope(name, record, { cause }))
    const update = (records, record, previous) => {
      validate(rules, record, previous, records)
      repository.replace([...records.filter(item => item.id !== record.id), record])
    }
    bus.subscribe(names.create, async message => {
      const record = { ...newInstance(Type, message.payload) }
      update(repository.list(), record)
      await notify(names.created, record, message)
      return record
    })
    bus.subscribe(names.query, ({ payload }) => {
      const records = repository.list().filter(record => record.kind === entity)
      return payload?.id === undefined ? records : records.find(record => record.id === payload.id)
    })
    bus.subscribe(names.update, async message => {
      const { id, changes } = message.payload
      const records = repository.list()
      const previous = records.find(record => record.id === id && record.kind === entity)
      if (!previous) throw new Error('Unknown record: ' + id)
      const fields = { ...fieldsOf(previous), ...changes }
      Type.validate(fields)
      const record = { ...previous, ...fields, updatedAt: new Date().toISOString() }
      update(records, record, previous)
      await notify(names.updated, record, message)
      return record
    })
    bus.subscribe(names.delete, async message => {
      const { id } = message.payload
      const records = repository.list()
      const record = records.find(item => item.id === id && item.kind === entity)
      if (!record) throw new Error('Unknown record: ' + id)
      const { deleted, remaining } = recordsAfterDeletion(records, id, business)
      for (const item of remaining) {
        const original = records.find(candidate => candidate.id === item.id)
        if (JSON.stringify(item) === JSON.stringify(original)) continue
        types.get(item.kind)?.validate(fieldsOf(item))
        validate(business[item.kind] ?? {}, item, original, remaining)
      }
      repository.replace(remaining)
      await notify(names.deleted, { ...record, deletedIds: [...deleted] }, message)
      return record
    })
  }
}
