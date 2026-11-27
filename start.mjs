import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineKinds, Registry } from './src/type/index.mjs'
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

export async function start({
  directory = new URL('./', import.meta.url), source, repository = new MemoryStore(), archive,
} = {}) {
  source ??= await readSource(directory)
  const registry = new Registry()
  const types = defineKinds(source.kind.kinds, registry, source.kind.values)
  const socket = new Socket()
  const journal = new Journal({ archive })
  const outlet = new Outlet()
  let gateway
  let activate
  const ready = new Promise(resolve => { activate = resolve })
  await socket.mount(source, {
    types,
    load: file => import(new URL(file, directory)),
    dependencies(entry, _slot, { ownerOf, assertPublish }) {
      const params = structuredClone(entry.deps ?? {})
      if (entry.plug === 'base:crud') {
        return { ...params, repository, types: new Map(types), ownerOf, assertPublish, business: structuredClone(source.business) }
      }
      if (entry.plug === 'base:clock') return { ...params, ready, assertPublish }
      if (entry.plug === 'kind:web') {
        return { ...params, attach(value) {
          if (gateway) throw new Error('Gateway already attached')
          gateway = value
          return () => {
            gateway = undefined
            outlet.close()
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
  const server = gateway && createServer((request, response) => {
    if (!gateway) {
      response.writeHead(503).end()
      return
    }
    if (request.method === 'GET' && request.url === '/events') outlet.connect(response)
    else gateway.handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  activate()
  return { socket, registry, journal, server, get attendance() { return socket.attendance } }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const serve = process.argv.includes('--serve')
    const archive = serve ? new Archive(fileURLToPath(new URL('./.neucore/archive/', import.meta.url))) : undefined
    const runtime = await start({ archive })
    console.log(JSON.stringify(runtime.attendance, null, 2))
    if (runtime.attendance.some(entry => entry.state === 'failed')) {
      process.exitCode = 1
      await Promise.allSettled(runtime.attendance
        .filter(entry => entry.state === 'running')
        .map(({ slot, module }) => runtime.socket.unmount(slot, module)))
    }
    else if (serve && runtime.server) {
      runtime.server.listen(3000, '127.0.0.1', () => console.log('Listening on 127.0.0.1:3000'))
    }
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
