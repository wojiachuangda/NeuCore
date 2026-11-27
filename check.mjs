import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Registry, defineKinds, newInstance } from './src/type/index.mjs'
import { buildSystemModel } from './src/model/index.mjs'
import { crudMessages, messageType } from './src/message/messages.mjs'
import { Envelope } from './src/message/envelope.mjs'
import { Bus } from './src/bus/index.mjs'
import { Socket } from './src/socket/index.mjs'
import { Archive, FileStore, MemoryStore } from './src/storage/index.mjs'
import { migrate } from './src/crud/index.mjs'
import { Clock } from './src/peripheral/index.mjs'
import { readSource, start } from './start.mjs'

const source = await readSource()
const scratch = await mkdtemp(join(tmpdir(), 'neucore-'))
try {
  const registry = new Registry()
  const types = defineKinds([...source.kind.kinds, { id: 'child', extends: 'task' }], registry)
  const instance = newInstance(types.get('child'), { name: 'child' })
  assert.equal(instance.status, 'open')
  assert.ok(instance instanceof types.get('task'))
  assert.deepEqual(registry.children('task'), [types.get('child')])
  assert.throws(() => registry.register(instance))
  assert.throws(() => buildSystemModel({
    kind: { id: '', kinds: [], subsystems: [] }, mounts: [{ slot: 'missing' }], business: { orphan: {} },
  }, { crudMessages, messageType }), error => error instanceof AggregateError && error.errors.length >= 3)

  assert.equal(messageType('runtime.timer.requested'), 'request')
  assert.equal(messageType('work.task.status.changed'), 'event')
  assert.equal(messageType('work.task.summary.query'), 'query')
  assert.throws(() => messageType('work.task.create'), /past-tense/)
  assert.throws(() => messageType('work..changed'), /Invalid message name/)
  const early = structuredClone(source)
  early.kind.subsystems[0].layer = 2
  assert.throws(() => buildSystemModel(early, { crudMessages, messageType }),
    error => error.errors.some(item => /Invalid or duplicate mount/.test(item.message)))
  const model = buildSystemModel(source, { crudMessages, messageType })
  assert.equal(model.types.get('task').fields.parent.type, 'ref')

  const names = crudMessages({ subsystem: 'work', entity: 'task' })
  const envelope = (name, payload) => Envelope(name, payload, { sender: 'check' })
  const bus = new Bus()
  await assert.rejects(bus.request(envelope(names.create)), /No handler/)
  bus.subscribe(names.query, () => bus.request(envelope(names.create)))
  assert.throws(() => bus.subscribe(names.query, () => {}), /Duplicate handler/)
  await assert.rejects(bus.query(envelope(names.query)), /Query cannot request/)
  bus.subscribe(names.created, () => { throw new Error('listener failed') })
  let heard = 0
  bus.subscribe(names.created, () => ++heard)
  const timer = new Clock().schedule({ at: Date.now(), bus, event: envelope(names.created) })
  const outcomes = await timer.completion
  assert.deepEqual(outcomes.map(result => result.status), ['rejected', 'fulfilled'])
  assert.equal(heard, 1)

  const socket = new Socket()
  const deniedSource = structuredClone(source)
  deniedSource.mounts = [source.mounts[1]]
  const observed = []
  const attendance = await socket.mount(deniedSource, {
    load: async () => ({
      plug: 'kind:web',
      async start(ctx) {
        assert.deepEqual(Object.keys(ctx), ['bus', 'core', 'deps', 'slot'])
        assert.equal(ctx.slot.id, 'work')
        assert.equal(ctx.slot.module, 'web')
        assert.equal(ctx.slot.layer, 3)
        await assert.rejects(ctx.bus.publish(ctx.core.envelope(names.created)), /Socket rejected/)
        await assert.rejects(ctx.bus.request(ctx.core.envelope('work.other.delete.requested')), /Socket rejected/)
      },
    }),
    observe: event => observed.push(event),
  })
  assert.equal(attendance[0].state, 'running')
  assert.equal(attendance[0].rejections.length, 2)
  assert.equal(observed.filter(event => event.name === 'runtime.socket.rejected').length, 2)

  for (const repository of [new MemoryStore(), new FileStore(join(scratch, 'files'))]) {
    const record = { ...newInstance(types.get('task'), { name: 'old' }) }
    repository.save(record)
    const settings = { repository, types, business: source.business }
    assert.throws(() => migrate({
      ...settings, steps: [{ kind: 'task', action: 'remove', field: 'name' }],
    }), /Invalid value/)
    assert.equal(repository.read(record.id).name, 'old')
    migrate({
      ...settings,
      steps: [{ kind: 'task', action: 'replace', field: 'name', from: 'old', value: 'new' }],
    })
    assert.equal(repository.read(record.id).name, 'new')
    assert.equal(repository.delete(record.id), true)
  }

  const storePath = join(scratch, 'files')
  await mkdir(join(storePath, 'records-legacy'))
  await writeFile(join(storePath, 'keep.txt'), 'unrelated')
  const fileStore = new FileStore(storePath)
  for (let count = 0; count < 5; count++) fileStore.save({ id: 'one', count })
  const entries = await readdir(storePath)
  assert.equal(entries.filter(name => name.startsWith('records-')).length, 1)
  assert.equal(entries.filter(name => name.startsWith('backup-')).length, 2)
  assert.ok(entries.includes('keep.txt'))
  assert.equal(fileStore.read('one').count, 4)
  const failed = { id: 'failure', value: 1n }
  assert.throws(() => fileStore.save(failed))
  assert.equal(fileStore.read('one').count, 4)
  assert.deepEqual(await readdir(storePath), entries)

  const directory = join(scratch, 'archive')
  const httpSource = structuredClone(source)
  const linkNames = crudMessages({ subsystem: 'related', entity: 'link' })
  httpSource.kind.kinds.push({
    id: 'link', fields: { target: { type: 'ref', required: true } },
  })
  httpSource.kind.subsystems.push({
    id: 'related', layer: 4, modules: [{ id: 'links', entities: ['link'], crud: true }],
  })
  const [work] = httpSource.kind.subsystems
  work.modules[0].publishes = [linkNames.deleted]
  work.modules[1].crudSends.link = ['create', 'query']
  httpSource.business.link = { references: { target: 'cascade' } }
  httpSource.mounts.push({ slot: 'related', module: 'links', plug: 'base:crud', file: './src/crud/index.mjs' })
  const web = httpSource.mounts[1]
  web.deps.routes.push(
    { method: 'POST', path: '/links', name: linkNames.create },
    { method: 'GET', path: '/links', name: linkNames.query },
  )
  web.deps.maxBodyBytes = 1024
  web.deps.routes.push({ method: 'POST', path: '/denied', name: 'work.other.delete.requested' })
  class TestRepository extends MemoryStore {
    fail = false
    list() {
      if (this.fail) throw new Error('private storage details')
      return super.list()
    }
  }
  const repository = new TestRepository()
  const runtime = await start({ source: httpSource, repository, archive: new Archive(directory) })
  assert.ok(runtime.attendance.every(entry => entry.state === 'running'))
  runtime.server.listen(0, '127.0.0.1')
  await once(runtime.server, 'listening')
  const url = 'http://127.0.0.1:' + runtime.server.address().port + '/tasks'
  const http = async (method, payload, status = 200) => {
    const response = await fetch(url, { method, body: payload === undefined ? undefined : JSON.stringify(payload) })
    assert.equal(response.status, status, await response.clone().text())
    return response.json()
  }
  let eventReader
  try {
    const stream = await fetch(new URL('/events', url), { signal: AbortSignal.timeout(5000) })
    assert.equal(stream.headers.get('content-type'), 'text/event-stream')
    eventReader = stream.body.getReader()
    const parent = await http('POST', { name: 'parent' })
    const { value } = await eventReader.read()
    const frame = new TextDecoder().decode(value)
    assert.ok(frame.startsWith('data: '))
    assert.equal(JSON.parse(frame.trim().slice(6)).payload.id, parent.id)
    await eventReader.cancel()
    eventReader = undefined
    const child = await http('POST', { name: 'child', parent: parent.id })
    await http('POST', { name: 'child' }, 400)
    await http('POST', { name: 'orphan', parent: 'missing' }, 400)
    await http('PATCH', { id: parent.id, changes: { parent: 'missing' } }, 400)
    await http('PATCH', { id: parent.id, changes: { parent: child.id } }, 400)
    await http('DELETE', { id: 'missing' }, 404)
    const missing = await fetch(url + '?id=missing')
    assert.equal(missing.status, 404)
    const denied = await fetch(new URL('/denied', url), { method: 'POST', body: '{}' })
    assert.equal(denied.status, 403)
    assert.equal((await denied.json()).code, 'FORBIDDEN')
    const malformed = await fetch(url, { method: 'POST', body: '{' })
    assert.equal(malformed.status, 400)
    await http('POST', { name: 'a'.repeat(1024) }, 413)
    const chunked = await fetch(url, {
      method: 'POST', duplex: 'half',
      body: new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(700))
        controller.enqueue(new Uint8Array(700))
        controller.close()
      } }),
    })
    assert.equal(chunked.status, 413)
    repository.fail = true
    assert.deepEqual(await http('GET', undefined, 500), { code: 'INTERNAL', error: 'Internal server error' })
    repository.fail = false
    await http('PATCH', { id: child.id, changes: { parent: child.id } }, 400)
    await http('PATCH', { id: child.id, changes: { status: 'done' } }, 400)
    await http('PATCH', { id: child.id, changes: { status: 'done', note: 'done' } })
    await http('PATCH', { id: child.id, changes: { name: 'other' } }, 400)
    await http('DELETE', { id: parent.id })
    const [remaining] = await http('GET')
    assert.equal(remaining.id, child.id)
    assert.equal(remaining.parent, null)
    const [file] = await readdir(directory)
    const events = (await readFile(join(directory, file), 'utf8')).trim().split('\n').map(JSON.parse)
    const facts = events.filter(event => event.sender === 'work:tasks')
    assert.deepEqual(facts.map(event => event.name), [names.created, names.created, names.updated, names.deleted, names.updated])
    assert.ok(facts.every(event => event.cause))
    assert.equal(facts.at(-1).payload.id, child.id)
    assert.equal(facts.at(-1).payload.parent, null)
    assert.equal(facts.at(-1).cause, facts.at(-2).cause)

    const links = new URL('/links', url)
    const target = await http('POST', { name: 'cascade target' })
    const createdLink = await fetch(links, { method: 'POST', body: JSON.stringify({ target: target.id }) })
    assert.equal(createdLink.status, 200)
    const link = await createdLink.json()
    await http('DELETE', { id: target.id })
    assert.deepEqual(await (await fetch(links)).json(), [])
    const [mainDeletion, cascade] = runtime.journal.recent.filter(event => messageType(event.name) === 'event').slice(-2)
    assert.equal(mainDeletion.name, names.deleted)
    assert.equal(cascade.name, linkNames.deleted)
    assert.equal(cascade.payload.id, link.id)
    assert.equal(cascade.cause, mainDeletion.cause)
  } finally {
    await eventReader?.cancel().catch(() => {})
    await new Promise((resolve, reject) => runtime.server.close(error => error ? reject(error) : resolve()))
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
console.log('NeuCore checks passed')
