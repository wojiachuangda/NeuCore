import { RuntimeError } from '../message/error.mjs'
import { messageType } from '../message/messages.mjs'

export class Journal {
  #recent = []
  #archive
  #limit
  #messageType

  constructor({ archive, limit = 100, classify = messageType } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid journal limit')
    this.#archive = archive
    this.#limit = limit
    this.#messageType = classify
  }

  get recent() { return structuredClone(this.#recent) }

  record(message, { actualEvent = false } = {}) {
    this.#recent.push(structuredClone(message))
    if (this.#recent.length > this.#limit) this.#recent.shift()
    if (actualEvent && this.#messageType(message.name) === 'event') this.#archive?.append(message)
  }
}

export { Clock } from './clock.mjs'

export class Outlet {
  #clients = new Set()
  #messageType

  constructor(classify = messageType) { this.#messageType = classify }

  connect(response) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    response.flushHeaders()
    this.#clients.add(response)
    response.once('close', () => this.#clients.delete(response))
  }

  close() {
    for (const client of this.#clients) client.end()
    this.#clients.clear()
  }

  push(event) {
    if (this.#messageType(event.name) !== 'event') throw new Error('Expected event')
    const frame = 'data: ' + JSON.stringify(event) + '\n\n'
    for (const client of this.#clients) client.write(frame)
  }
}

const httpStatus = new Map([
  ['INVALID', 400], ['FORBIDDEN', 403], ['NOT_FOUND', 404], ['CONFLICT', 409],
  ['BODY_TOO_LARGE', 413], ['UNAVAILABLE', 503],
])

async function readJson(request, limit) {
  const oversized = () => new RuntimeError('BODY_TOO_LARGE', 'Request body too large')
  if (Number(request.headers['content-length']) > limit) throw oversized()
  let bytes = 0
  const chunks = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > limit) throw oversized()
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
  } catch {
    throw new RuntimeError('INVALID', 'Invalid JSON body')
  }
}

function respondError(request, response, error) {
  const status = error instanceof RuntimeError ? httpStatus.get(error.code) ?? 500 : 500
  const headers = { 'Content-Type': 'application/json' }
  if (status === 413) {
    headers.Connection = 'close'
    request.resume()
  }
  response.writeHead(status, headers)
  response.end(JSON.stringify({
    code: status === 500 ? 'INTERNAL' : error.code,
    error: status === 500 ? 'Internal server error' : error.message,
    ...(status !== 500 && error.details !== undefined ? { details: error.details } : {}),
  }))
}

export class Gateway {
  #routes
  #bus
  #core
  #maxBodyBytes

  constructor({ routes, bus, core, maxBodyBytes = 64 * 1024 }) {
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new RangeError('Invalid body limit')
    this.#maxBodyBytes = maxBodyBytes
    this.#routes = structuredClone(routes)
    this.#bus = bus
    this.#core = core
  }

  async handle(request, response) {
    const url = new URL(request.url, 'http://localhost')
    const route = this.#routes.find(entry => entry.method === request.method && entry.path === url.pathname)
    if (!route) {
      response.writeHead(404).end()
      return
    }
    try {
      const payload = request.method === 'GET'
        ? Object.fromEntries(url.searchParams)
        : await readJson(request, this.#maxBodyBytes)
      const operation = (this.#core.messageType ?? messageType)(route.name)
      const message = this.#core.envelope(route.name, payload)
      const reply = await this.#bus[operation === 'event' ? 'publish' : operation](message)
      const body = JSON.stringify(operation === 'event' ? null : reply ?? null)
      response.writeHead(operation === 'event' ? 202 : 200, { 'Content-Type': 'application/json' })
      response.end(body)
    } catch (error) {
      respondError(request, response, error)
    }
  }
}

export const plug = 'kind:web'

export function start({ bus, core, deps, slot }) {
  if (slot.kind !== plug) throw new Error('Gateway requires kind:web')
  const classify = core.messageType ?? messageType
  const routes = deps.routes.map(route => {
    if (route.name !== undefined) {
      classify(route.name)
      return route
    }
    const names = core.crudMessages({ subsystem: route.subsystem, entity: route.entity })
    if (!Object.hasOwn(names, route.operation)) throw new Error('Unknown route operation: ' + route.operation)
    return { ...route, name: names[route.operation] }
  })
  return deps.attach(new Gateway({ routes, bus, core, maxBodyBytes: deps.maxBodyBytes }))
}
