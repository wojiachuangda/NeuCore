const part = /^[a-z][a-z0-9_-]*$/i
export const rejected = 'runtime.socket.rejected'

export function messageType(name) {
  const segments = typeof name === 'string' ? name.split('.') : []
  const type = segments.at(-1) === 'requested' ? 'request' : segments.at(-1) === 'query' ? 'query' : 'event'
  const length = type === 'request' ? 4 : 3
  if (segments.length !== length || !segments.every(segment => part.test(segment))) {
    throw new TypeError('Invalid message name: ' + name)
  }
  return type
}

export function crudMessages({ subsystem, entity }) {
  if (![subsystem, entity].every(value => typeof value === 'string' && part.test(value))) {
    throw new Error('Invalid entity ownership')
  }
  const prefix = subsystem + '.' + entity + '.'
  return Object.freeze({
    create: prefix + 'create.requested',
    update: prefix + 'update.requested',
    delete: prefix + 'delete.requested',
    query: prefix + 'query',
    created: prefix + 'created',
    updated: prefix + 'updated',
    deleted: prefix + 'deleted',
  })
}
