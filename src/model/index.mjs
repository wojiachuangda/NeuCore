import { compileKinds } from '../type/index.mjs'
import { validateSourceKeys } from './source-keys.mjs'

export class SystemEntity {
  constructor(data) { Object.assign(this, data) }
}
export class SystemRoot extends SystemEntity {}
export class SubSystem extends SystemEntity {}
export class Module extends SystemEntity {}
export class Capability extends SystemEntity {}

export function buildSystemModel({ kind, mounts, business }, { messageType, crudMessages, types, reservedHandler }) {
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
            if (action === 'handles' && name === reservedHandler) throw new Error('Runtime-owned handler')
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
  for (const [entity, rules] of Object.entries(business ?? {})) {
    if (!owners.has(entity)) reject('Business entity has no owner: ' + entity)
    const path = 'business.json [' + entity + ']'
    if (!object(rules)) {
      reject('Invalid business rules: ' + path)
      continue
    }
    const entityFields = invalidKinds.has(entity) ? undefined : types?.get(entity)?.fields
    const fieldExists = (field, label) => {
      if (typeof field !== 'string' || !field) {
        reject(label + ': expected a field name')
        return false
      }
      if (entityFields && !Object.hasOwn(entityFields, field)) {
        reject(label + ': unknown field ' + JSON.stringify(field))
        return false
      }
      return true
    }
    const fields = (value, label) => {
      for (const field of array(value, label)) fieldExists(field, label)
    }
    if (rules.compare !== undefined) {
      const pathToRules = path + '.compare'
      for (const [index, comparison] of array(rules.compare, pathToRules).entries()) {
        const label = pathToRules + '[' + index + ']'
        if (!Array.isArray(comparison) || comparison.length !== 3) {
          reject(label + ': expected [left field, operator, right field]')
          continue
        }
        const [left, operator, right] = comparison
        const leftExists = fieldExists(left, label)
        const rightExists = fieldExists(right, label)
        if (!['<', '<=', '>', '>='].includes(operator)) reject(label + ': invalid comparison operator')
        if (entityFields && leftExists && rightExists) {
          const type = entityFields[left]?.type
          if (!['number', 'date', 'datetime'].includes(type) || type !== entityFields[right]?.type) {
            reject(label + ': comparison requires fields of the same number, date, or datetime type')
          }
        }
      }
    }
    const uniquePath = path + '.unique'
    if (rules.unique !== undefined) {
      for (const [index, rule] of array(rules.unique, uniquePath).entries()) {
        if (!Array.isArray(rule)) {
          fieldExists(rule, uniquePath)
          continue
        }
        const label = uniquePath + '[' + index + ']'
        if (rule.length < 2) reject(label + ': expected at least two fields')
        const seen = new Set()
        for (const field of rule) {
          fieldExists(field, label)
          if (typeof field === 'string' && seen.has(field)) {
            reject(label + ': duplicate field ' + JSON.stringify(field))
          }
          seen.add(field)
        }
      }
    }
    for (const [index, pair] of array(rules.exclusive ?? [], path + '.exclusive').entries()) {
      const label = path + '.exclusive[' + index + ']'
      if (!Array.isArray(pair) || pair.length !== 2) reject('Expected pair: ' + label)
      if (Array.isArray(pair)) fields(pair, label)
    }
    if (entityFields && rules.parent !== undefined && entityFields[rules.parent]?.type !== 'ref') {
      reject('Parent field must be a ref: ' + entity)
    }
    const referencePath = path + '.references'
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
    const lifecycle = rules.lifecycle
    const lifecyclePath = path + '.lifecycle'
    let enumValues
    if (lifecycle !== undefined) {
      if (!object(lifecycle)) reject(lifecyclePath + ': expected an object')
      else if (fieldExists(lifecycle.field, lifecyclePath + '.field') &&
          entityFields?.[lifecycle.field]?.type === 'enum') {
        const values = entityFields[lifecycle.field].values
        if (Array.isArray(values)) enumValues = values
      }
    }
    // Object keys in JSON are strings even when the enum uses numbers or booleans.
    const enumKeys = enumValues && new Set(enumValues.filter(value => value === null || typeof value !== 'object').map(String))
    const enumKey = (value, label) => {
      if (enumKeys && !enumKeys.has(value)) reject(label + ': unknown enum value ' + JSON.stringify(value))
    }
    const enumList = (value, label) => {
      for (const item of array(value, label)) {
        if (enumValues && !enumValues.includes(item)) {
          reject(label + ': unknown enum value ' + JSON.stringify(item))
        }
      }
    }
    for (const [state, rule] of Object.entries(rules.states ?? {})) {
      const label = path + '.states[' + state + ']'
      enumKey(state, label)
      if (!object(rule)) reject('Invalid state rule: ' + label)
      else {
        fields(rule.required ?? [], label + '.required')
        fields(rule.readOnly ?? [], label + '.readOnly')
      }
    }
    if (object(lifecycle)) {
      enumList(lifecycle.initial, lifecyclePath + '.initial')
      if (!object(lifecycle.transitions)) reject(lifecyclePath + '.transitions: expected an object')
      else {
        for (const [state, targets] of Object.entries(lifecycle.transitions)) {
          const label = lifecyclePath + '.transitions[' + state + ']'
          enumKey(state, label)
          enumList(targets, label)
        }
      }
    }
  }
  collectWebRoutes(mountEntries, reject)
  if (errors.length) throw new AggregateError(errors, 'Invalid system model')
  return { root, modules, subsystems, owners, types, mounts: structuredClone(mountEntries) }
}

export function mountTarget(entry) {
  if (entry?.module !== undefined) return { slot: entry.slot, module: entry.module }
  const [slot, module, ...extra] = typeof entry?.slot === 'string' ? entry.slot.split(':') : []
  return { slot, module: extra.length ? undefined : module }
}

export function webRouteKey(method, path) {
  return method + ' ' + path
}

export function collectWebRoutes(mounts, reject = message => { throw new Error(message) }) {
  const routes = new Map()
  for (const entry of mounts) {
    if (entry?.plug !== 'kind:web' || !Array.isArray(entry.deps?.routes)) continue
    const { slot, module } = mountTarget(entry)
    const owner = slot + ':' + module
    for (const route of entry.deps.routes) {
      if (typeof route?.method !== 'string' || typeof route?.path !== 'string') continue
      const key = webRouteKey(route.method, route.path)
      if (routes.has(key)) {
        reject('mounts.json: duplicate HTTP route ' + key + ' in ' + routes.get(key) + ' and ' + owner)
      } else routes.set(key, owner)
    }
  }
  return routes
}
