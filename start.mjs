import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Registry } from './src/type/index.mjs'
import { collectWebRoutes, webRouteKey } from './src/model/index.mjs'
import { createMessageType } from './src/message/messages.mjs'
import { Socket } from './src/socket/index.mjs'
import { Archive, MemoryStore } from './src/storage/index.mjs'
import { Journal, Outlet } from './src/peripheral/index.mjs'

export async function readSource(directory = new URL('./', import.meta.url)) {
  const names = ['kind', 'mounts', 'business']
  const files = await Promise.allSettled(names.map(async name =>
    JSON.parse(await readFile(new URL(name + '.json', directory), 'utf8'))))
  const errors = files.flatMap((result, index) => result.status === 'rejected'
    ? [new Error(names[index] + '.json: ' + result.reason.message)] : [])
  if (errors.length) throw new AggregateError(errors, 'Cannot read source')
  return Object.fromEntries(names.map((name, index) => [name, files[index].value]))
}

export function printErrors(error) {
  const causes = item => item instanceof AggregateError ? item.errors.flatMap(causes) : [item]
  for (const [index, item] of causes(error).entries()) {
    const reason = String(item?.message ?? item).replace(/\s*\r?\n\s*/g, ' ')
    console.error((index + 1) + '. ' + reason)
  }
}

export async function start({
  directory = new URL('./', import.meta.url), source, repository = new MemoryStore(), archive,
} = {}) {
  source ??= await readSource(directory)
  source = structuredClone(source)
  let messageType
  const classify = name => (messageType ??= createMessageType(source.kind?.eventVerbs))(name)
  const registry = new Registry()
  const socket = new Socket()
  const journal = new Journal({ archive, classify })
  const outlet = new Outlet(classify)
  const gateways = new Map()
  let activate
  const ready = new Promise(resolve => { activate = resolve })
  await socket.mount(source, {
    registry,
    load(file, { attempt }) {
      const url = new URL(file, directory)
      if (attempt > 1) url.searchParams.set('neucore-attempt', randomUUID())
      return import(url)
    },
    dependencies(entry, slot, { ownerOf, assertPublish, types }) {
      const params = structuredClone(entry.deps ?? {})
      if (entry.plug === 'base:crud') {
        return { ...params, repository, types, ownerOf, assertPublish, business: structuredClone(source.business) }
      }
      if (entry.plug === 'base:clock') return { ...params, ready, assertPublish }
      if (entry.plug === 'kind:web') {
        const owner = slot.id + ':' + slot.module
        return { ...params, attach(value) {
          if (gateways.has(owner)) throw new Error('Gateway already attached: ' + owner)
          gateways.set(owner, value)
          return () => {
            if (gateways.get(owner) !== value) return
            gateways.delete(owner)
            if (!gateways.size) outlet.close()
          }
        } }
      }
      return params
    },
    observe(message, actualEvent) {
      try {
        journal.record(message, { actualEvent })
      } finally {
        if (actualEvent) outlet.push(message)
      }
    },
  })
  const routes = collectWebRoutes(source.mounts)
  const server = source.mounts.some(entry => entry.plug === 'kind:web') ? createServer((request, response) => {
    if (!gateways.size) {
      response.writeHead(503).end()
      return
    }
    let path
    try {
      path = new URL(request.url, 'http://localhost').pathname
    } catch {
      response.writeHead(400).end()
      return
    }
    if (request.method === 'GET' && path === '/events') {
      outlet.connect(response)
      return
    }
    const owner = routes.get(webRouteKey(request.method, path))
    if (owner === undefined) {
      response.writeHead(404).end()
      return
    }
    const gateway = gateways.get(owner)
    if (!gateway) {
      response.writeHead(503).end()
      return
    }
    gateway.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  }) : undefined
  activate()
  return { socket, registry, journal, server, get attendance() { return socket.attendance } }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const serve = process.argv.includes('--serve')
    const archive = serve ? new Archive(fileURLToPath(new URL('./.neucore/archive/', import.meta.url))) : undefined
    const runtime = await start({ archive })
    const failures = runtime.attendance.filter(entry => entry.state === 'failed')
    if (failures.length) {
      printErrors(new AggregateError(failures.map(entry => new Error(entry.slot + ':' + entry.module + ' ' + entry.error))))
    } else console.log(JSON.stringify(runtime.attendance, null, 2))
    if (serve && runtime.server) {
      runtime.server.listen(3000, '127.0.0.1', () => console.log('Listening on 127.0.0.1:3000'))
    } else if (failures.length) {
      process.exitCode = 1
      await Promise.allSettled(runtime.attendance
        .filter(entry => entry.state === 'running')
        .map(({ slot, module }) => runtime.socket.unmount(slot, module)))
    }
  } catch (error) {
    printErrors(error)
    process.exitCode = 1
  }
}
