const part = /^[a-z][a-z0-9_-]*$/i
const irregular = new Set(['began', 'built', 'came', 'caught', 'chose', 'cut', 'did', 'fell', 'found',
  'gave', 'got', 'had', 'held', 'hit', 'kept', 'left', 'lost', 'made', 'met', 'paid', 'put', 'ran',
  'read', 'rose', 'said', 'saw', 'sent', 'set', 'shut', 'sold', 'spent', 'stood', 'took', 'went', 'won', 'wrote',
  'begun', 'broken', 'chosen', 'done', 'drawn', 'driven', 'eaten', 'fallen', 'flown', 'forgotten',
  'frozen', 'given', 'gone', 'grown', 'hidden', 'known', 'ridden', 'risen', 'seen', 'shaken',
  'shown', 'spoken', 'stolen', 'swum', 'taken', 'thrown', 'torn', 'worn', 'written'])
const baseForms = new Set(['need', 'feed', 'seed', 'speed', 'bleed', 'breed', 'exceed', 'proceed', 'succeed', 'embed'])

export const socketQuery = 'runtime.socket.query'
export const rejected = 'runtime.socket.rejected'

export function createMessageType(eventVerbs = []) {
  if (!Array.isArray(eventVerbs) || !eventVerbs.every(word => typeof word === 'string' && /^[a-z]+$/.test(word))) {
    throw new TypeError('kind.eventVerbs must be an array of lowercase words')
  }
  const extra = new Set(eventVerbs)
  return name => classify(name, extra)
}

export const messageType = createMessageType()

function classify(name, extra) {
  const segments = typeof name === 'string' ? name.split('.') : []
  const type = segments.at(-1) === 'requested' ? 'request' : segments.at(-1) === 'query' ? 'query' : 'event'
  if (segments.length < 3 || !segments.every(segment => part.test(segment))) {
    throw new TypeError('Invalid message name: ' + name)
  }
  const verb = segments.at(-1).split(/[-_]/).at(-1)
  if (type === 'event' && !extra.has(verb) && !irregular.has(verb) &&
      (baseForms.has(verb) || !/^[a-z]{2,}ed$/.test(verb))) {
    throw new TypeError('Event name requires a past-tense action: ' + name)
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
