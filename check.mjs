import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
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

  const directory = join(scratch, 'archive')
  const runtime = await start({ source, archive: new Archive(directory) })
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
    assert.deepEqual(events.map(event => event.name), [names.created, names.created, names.updated, names.deleted])
    assert.ok(events.every(event => event.cause && event.sender === 'work:tasks'))
  } finally {
    await eventReader?.cancel().catch(() => {})
    await new Promise((resolve, reject) => runtime.server.close(error => error ? reject(error) : resolve()))
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
console.log('NeuCore checks passed')
