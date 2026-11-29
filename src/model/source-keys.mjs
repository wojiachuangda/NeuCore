const descriptions = (...keys) => [...keys, 'description']

const schema = {
  root: descriptions('id', 'kinds', 'values', 'subsystems', 'eventVerbs'),
  kind: descriptions('id', 'extends', 'fields'),
  field: descriptions('type', 'required', 'default', 'values', 'kind', 'to',
    'minLength', 'maxLength', 'pattern', 'min', 'max', 'integer', 'items', 'minItems', 'maxItems', 'appendOnly'),
  value: ['fields'],
  subsystem: descriptions('id', 'layer', 'modules'),
  module: descriptions('id', 'kind', 'entities', 'crud', 'crudSends', 'handles', 'publishes', 'subscribes', 'sends'),
  business: ['compare', 'unique', 'states', 'exclusive', 'parent', 'lifecycle', 'references'],
  state: ['required', 'readOnly'],
  lifecycle: ['field', 'initial', 'transitions'],
  mount: descriptions('slot', 'module', 'plug', 'file', 'deps'),
  'base:clock': ['schedules'],
  'kind:web': ['routes', 'maxBodyBytes'],
  'base:crud': [],
  schedule: ['name', 'payload', 'at', 'afterMs', 'everyMs', 'times'],
  route: ['method', 'path', 'name', 'subsystem', 'entity', 'operation'],
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const entries = value => isObject(value) ? Object.entries(value) : []
const items = value => Array.isArray(value) ? value : []
const at = (path, item, index) => path + '[' + (typeof item?.id === 'string' ? item.id : index) + ']'

export function validateSourceKeys({ kind, business, mounts }, reject) {
  function check(value, path, type) {
    let valid = true
    for (const [key, field] of entries(value)) {
      if (!schema[type].includes(key)) {
        reject(path + ': unknown key ' + JSON.stringify(key))
        valid = false
      } else if (key === 'description' && typeof field !== 'string') {
        reject(path + '.description: expected a string')
        valid = false
      }
    }
    return valid
  }

  const checkField = (field, path) => {
    check(field, path, 'field')
    if (isObject(field?.items)) checkField(field.items, path + '.items')
  }
  const fields = (value, path) => {
    for (const [name, field] of entries(value)) checkField(field, path + '[' + name + ']')
  }
  const invalidKinds = new Set()
  const invalidMounts = new Set()

  check(kind, 'kind.json', 'root')
  for (const [index, entity] of items(kind?.kinds).entries()) {
    const path = at('kind.json kinds', entity, index)
    if (!check(entity, path, 'kind') && !Object.hasOwn(entity, 'fields')) invalidKinds.add(entity.id)
    fields(entity?.fields, path + '.fields')
  }
  for (const [name, value] of entries(kind?.values)) {
    const path = 'kind.json values[' + name + ']'
    check(value, path, 'value')
    fields(value?.fields, path + '.fields')
  }
  for (const [index, subsystem] of items(kind?.subsystems).entries()) {
    const path = at('kind.json subsystems', subsystem, index)
    check(subsystem, path, 'subsystem')
    for (const [position, module] of items(subsystem?.modules).entries()) {
      check(module, at(path + '.modules', module, position), 'module')
    }
  }
  for (const [entity, rules] of entries(business)) {
    const path = 'business.json [' + entity + ']'
    check(rules, path, 'business')
    check(rules?.lifecycle, path + '.lifecycle', 'lifecycle')
    for (const [state, rule] of entries(rules?.states)) check(rule, path + '.states[' + state + ']', 'state')
  }
  for (const [index, mount] of items(mounts).entries()) {
    const path = 'mounts.json [' + index + ']'
    if (!check(mount, path, 'mount')) invalidMounts.add(index)
    const plug = mount?.plug
    const deps = mount?.deps
    if (!['base:clock', 'kind:web', 'base:crud'].includes(plug)) continue
    check(deps, path + '.deps', plug)
    if (plug === 'base:clock') {
      for (const [position, plan] of items(deps?.schedules).entries()) {
        check(plan, path + '.deps.schedules[' + position + ']', 'schedule')
      }
    }
    if (plug === 'kind:web') {
      for (const [position, route] of items(deps?.routes).entries()) {
        check(route, path + '.deps.routes[' + position + ']', 'route')
      }
    }
  }
  return { invalidKinds, invalidMounts }
}
