import { compileKinds } from '../type/index.mjs'
import { validateSourceKeys } from './source-keys.mjs'

export class SystemEntity {
  constructor(data) { Object.assign(this, data) }
}
export class SystemRoot extends SystemEntity {}
export class SubSystem extends SystemEntity {}
export class Module extends SystemEntity {}
export class Capability extends SystemEntity {}

export function buildSystemModel({ kind, mounts, business }, { messageType, crudMessages, types }) {
  const errors = []
  const reject = message => errors.push(new Error(message))
  const { invalidKinds, invalidMounts } = validateSourceKeys({ kind, mounts, business }, reject)
  const array = (value, label) => {
    if (Array.isArray(value)) return value
    reject(label + ' must be an array')
    return []
  }
  const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value)
  const root = new SystemRoot({ id: kind?.id, description: kind?.description, subsystems: [] })
  if (!identifier(root.id)) reject('Invalid system id')
  const entities = new Set()
  for (const entity of array(kind?.kinds, 'kinds')) {
    if (!identifier(entity?.id) || entities.has(entity.id)) reject('Invalid or duplicate entity: ' + entity?.id)
    else entities.add(entity.id)
  }
  if (!types) {
    const compiled = compileKinds(kind?.kinds ?? [], kind?.values)
    types = compiled.types
    errors.push(...compiled.errors)
  }
  const definitions = array(kind?.subsystems, 'subsystems')
  const subsystems = new Map()
  const modules = new Map()
  const owners = new Map()
  for (const definition of definitions) {
    const id = definition?.id
    if (!identifier(id) || subsystems.has(id)) {
      reject('Invalid or duplicate subsystem: ' + id)
      continue
    }
    const layer = definition.layer ?? 3
    if (!Number.isSafeInteger(layer) || layer < 1) reject('Invalid subsystem layer: ' + id)
    const subsystem = new SubSystem({ id, layer, description: definition.description, modules: [] })
    subsystems.set(id, subsystem)
    root.subsystems.push(subsystem)
    for (const entry of array(definition.modules, id + '.modules')) {
      const key = id + ':' + entry?.id
      if (!identifier(entry?.id) || modules.has(key)) {
        reject('Invalid or duplicate module: ' + key)
        continue
      }
      const module = new Module({
        id: entry.id, subsystem: id, kind: entry.kind, description: entry.description, entities: [], capabilities: [],
      })
      modules.set(key, module)
      subsystem.modules.push(module)
      for (const entity of array(entry.entities ?? [], key + '.entities')) {
        if (!entities.has(entity) || owners.has(entity)) reject('Invalid or duplicate entity owner: ' + entity)
        owners.set(entity, key)
        module.entities.push(entity)
      }
      for (const action of ['handles', 'publishes', 'subscribes', 'sends']) {
        for (const name of array(entry[action] ?? [], key + '.' + action)) {
          try {
            const isEvent = messageType(name) === 'event'
            if (isEvent !== ['publishes', 'subscribes'].includes(action)) throw new Error('Wrong message type')
            module.capabilities.push(new Capability({ action, name }))
          } catch (error) {
            reject(key + '.' + action + ': ' + name + ' (' + error.message + ')')
          }
        }
      }
    }
  }
  for (const subsystem of definitions) {
    for (const entry of Array.isArray(subsystem?.modules) ? subsystem.modules : []) {
      const module = modules.get(subsystem.id + ':' + entry?.id)
      if (!module) continue
      if (entry.crud === true) {
        for (const entity of module.entities) {
          if (owners.get(entity) !== subsystem.id + ':' + entry.id) continue
          try {
            const names = crudMessages({ subsystem: subsystem.id, entity })
            for (const name of Object.values(names)) {
              module.capabilities.push(new Capability({ action: messageType(name) === 'event' ? 'publishes' : 'handles', name }))
            }
          } catch (error) { reject(error.message) }
        }
      }
      for (const [entity, actions] of Object.entries(entry.crudSends ?? {})) {
        const owner = modules.get(owners.get(entity))
        if (!owner) {
          reject('Unknown CRUD target: ' + entity)
          continue
        }
        try {
          const names = crudMessages({ subsystem: owner.subsystem, entity })
          for (const action of array(actions, entity + '.crudSends')) {
            if (!Object.hasOwn(names, action) || messageType(names[action]) === 'event') {
              reject('Invalid CRUD send: ' + action)
              continue
            }
            module.capabilities.push(new Capability({ action: 'sends', name: names[action] }))
          }
        } catch (error) { reject(error.message) }
      }
    }
  }
  const mounted = new Set()
  const mountEntries = array(mounts, 'mounts')
  for (const [index, entry] of mountEntries.entries()) {
    const { slot, module } = mountTarget(entry)
    const key = slot + ':' + module
    const unresolved = invalidMounts.has(index) && (slot === undefined || module === undefined)
    if (!unresolved) {
      if (!(subsystems.get(slot)?.layer >= 3) || !modules.has(key) || mounted.has(key)) reject('Invalid or duplicate mount: ' + key)
      mounted.add(key)
    }
    if (entry?.plug === 'base:crud' && modules.has(key)) {
      const module = modules.get(key)
      for (const entity of module.entities) {
        try {
          for (const name of Object.values(crudMessages({ subsystem: module.subsystem, entity }))) {
            const action = messageType(name) === 'event' ? 'publishes' : 'handles'
            if (!module.capabilities.some(item => item.action === action && item.name === name)) {
              reject('CRUD capability missing: ' + key + ' ' + name)
            }
          }
        } catch (error) { reject(error.message) }
      }
    }
    if (!unresolved && entry?.plug === 'kind:web' && modules.get(key)?.kind !== 'kind:web') reject('Invalid web slot: ' + key)
    if (typeof entry?.plug !== 'string' || typeof entry?.file !== 'string' || !entry.file.endsWith('.mjs')) {
      reject('Mount requires plug and .mjs file: ' + key)
    }
  }
  if (!business || typeof business !== 'object' || Array.isArray(business)) reject('business must be an object')
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const fields = (value, label) => {
    for (const field of array(value, label)) if (typeof field !== 'string' || !field) reject('Invalid field: ' + label)
  }
  for (const [entity, rules] of Object.entries(business ?? {})) {
    if (!owners.has(entity)) reject('Business entity has no owner: ' + entity)
    if (!object(rules)) {
      reject('Invalid business rules: ' + entity)
      continue
    }
    if (rules.unique !== undefined) fields(rules.unique, entity + '.unique')
    for (const pair of array(rules.exclusive ?? [], entity + '.exclusive')) {
      if (!Array.isArray(pair) || pair.length !== 2) reject('Expected pair: ' + entity + '.exclusive')
      else fields(pair, entity + '.exclusive')
    }
    const entityFields = invalidKinds.has(entity) ? undefined : types?.get(entity)?.fields
    if (entityFields && rules.parent !== undefined && entityFields[rules.parent]?.type !== 'ref') {
      reject('Parent field must be a ref: ' + entity)
    }
    const referencePath = 'business.json [' + entity + '].references'
    if (rules.references !== undefined && !object(rules.references)) {
      reject(referencePath + ': expected an object')
    } else {
      for (const [field, action] of Object.entries(rules.references ?? {})) {
        if (entityFields && (!Object.hasOwn(entityFields, field) || entityFields[field].type !== 'ref')) {
          reject(referencePath + ': unknown key ' + JSON.stringify(field) + ' (expected a ref field)')
        } else if (!['clear', 'cascade', 'restrict'].includes(action)) {
          reject(referencePath + '[' + field + ']: invalid reference action')
        }
      }
    }
    for (const [state, rule] of Object.entries(rules.states ?? {})) {
      const label = entity + '.states.' + state
      if (!object(rule)) reject('Invalid state rule: ' + label)
      else {
        fields(rule.required ?? [], label + '.required')
        fields(rule.readOnly ?? [], label + '.readOnly')
      }
    }
    if (rules.lifecycle !== undefined) {
      const lifecycle = rules.lifecycle
      if (!object(lifecycle) || !identifier(lifecycle.field) || !object(lifecycle.transitions)) {
        reject('Invalid lifecycle: ' + entity)
      } else {
        array(lifecycle.initial, entity + '.lifecycle.initial')
        for (const [state, targets] of Object.entries(lifecycle.transitions)) {
          array(targets, entity + '.lifecycle.transitions.' + state)
        }
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Invalid system model')
  return { root, modules, subsystems, owners, types, mounts: structuredClone(mountEntries) }
}

export function mountTarget(entry) {
  if (entry?.module !== undefined) return { slot: entry.slot, module: entry.module }
  const [slot, module, ...extra] = typeof entry?.slot === 'string' ? entry.slot.split(':') : []
  return { slot, module: extra.length ? undefined : module }
}
