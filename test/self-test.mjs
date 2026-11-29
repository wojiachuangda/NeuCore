import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Registry, defineKinds, newInstance } from '../src/type/index.mjs'
import { buildSystemModel } from '../src/model/index.mjs'
import { crudMessages, messageType, socketQuery } from '../src/message/messages.mjs'
import { Envelope } from '../src/message/envelope.mjs'
import { Bus } from '../src/bus/index.mjs'
import { Socket, validateSource } from '../src/socket/index.mjs'
import { Archive, FileStore, MemoryStore } from '../src/storage/index.mjs'
import { migrate, start as startCrud } from '../src/crud/index.mjs'
import { Clock } from '../src/peripheral/index.mjs'
import { readSource, start } from '../start.mjs'

const source = await readSource(new URL('./fixtures/', import.meta.url))
const scratch = await mkdtemp(join(tmpdir(), 'neucore-'))
try {
  const registry = new Registry()
  const types = defineKinds([...source.kind.kinds, { id: 'child', extends: 'task' }], registry, source.kind.values)
  const instance = newInstance(types.get('child'), { name: 'child' })
  assert.equal(instance.status, 'open')
  const estimate = { amount: 2, unit: 'days' }
  const withValue = newInstance(types.get('child'), { name: 'estimated', estimate })
  assert.deepEqual(withValue.estimate, estimate)
  assert.notEqual(withValue.estimate, estimate)
  assert.throws(() => newInstance(types.get('task'), { name: 'bad', estimate: { amount: '2', unit: 'days' } }), /estimate.amount/)
  assert.throws(() => newInstance(types.get('task'), { name: 'bad', estimate: { ...estimate, id: 'owned' } }), /estimate.id/)
  assert.throws(() => newInstance(types.get('task'), { name: 'bad', estimate: { amount: 2 } }), /estimate.unit/)
  assert.throws(() => defineKinds(source.kind.kinds), /Unknown value kind/)
  assert.throws(() => defineKinds([], registry, { nested: { fields: { child: { type: 'value', kind: 'nested' } } } }), /Value kind cycle/)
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
  for (const verb of ['need', 'feed', 'seed', 'speed', 'bleed', 'breed', 'exceed', 'proceed', 'succeed', 'embed']) {
    assert.throws(() => messageType('work.task.' + verb), /past-tense/)
  }
  for (const verb of ['seen', 'done', 'written', 'gone', 'created', 'fired', 'rejected']) {
    assert.equal(messageType('work.task.' + verb), 'event')
  }
  assert.throws(() => messageType('work..changed'), /Invalid message name/)
  const early = structuredClone(source)
  early.kind.subsystems[0].layer = 2
  assert.throws(() => buildSystemModel(early, { crudMessages, messageType }),
    error => error.errors.some(item => /Invalid or duplicate mount/.test(item.message)))
  const model = buildSystemModel(source, { crudMessages, messageType })
  assert.equal(model.types.get('task').fields.parent.type, 'ref')

  const task = config => config.kind.kinds.find(kind => kind.id === 'task')
  const workSystem = config => config.kind.subsystems.find(system => system.id === 'work')
  const taskModule = config => workSystem(config).modules.find(module => module.id === 'tasks')
  const rename = (object, key, typo) => {
    object[typo] = object[key]
    delete object[key]
  }
  const typos = [
    ['kind.json subsystems[work].modules[tasks]', 'handels', config => { taskModule(config).handels = [] }],
    ['kind.json kinds[task].fields[name]', 'requird', config => rename(task(config).fields.name, 'required', 'requird')],
    ['kind.json kinds[task]', 'feilds', config => rename(task(config), 'fields', 'feilds')],
    ['kind.json', 'descripton', config => { config.kind.descripton = 'typo' }],
    ['business.json [task]', 'uniqe', config => rename(config.business.task, 'unique', 'uniqe')],
    ['business.json [task].states[done]', 'requird', config => rename(config.business.task.states.done, 'required', 'requird')],
    ['mounts.json [0]', 'modlue', config => rename(config.mounts[0], 'module', 'modlue')],
  ]
  const unknown = (path, key) => path + ': unknown key ' + JSON.stringify(key)
  const hasErrors = expected => error => {
    assert.deepEqual(error.errors.map(item => item.message), expected)
    return true
  }
  const combined = structuredClone(source)
  for (const [path, key, mutate] of typos) {
    const config = structuredClone(source)
    mutate(config)
    assert.throws(() => validateSource(config), hasErrors([unknown(path, key)]))
    // Keep both misspellings reachable in the combined case by using a second entity.
    if (key === 'feilds') combined.kind.kinds.push({ id: 'memo', feilds: {} })
    else mutate(combined)
  }
  await assert.rejects(start({ source: combined }), error => {
    const expected = typos.map(([path, key]) => unknown(key === 'feilds' ? 'kind.json kinds[memo]' : path, key))
    assert.deepEqual(error.errors.map(item => item.message).sort(), expected.sort())
    return true
  })

  const nested = structuredClone(source)
  workSystem(nested).statsu = 'typo'
  nested.kind.values.estimate.unit = 'extra'
  nested.business.task.lifecycle.inital = ['open']
  nested.business.task.references.parnt = 'clear'
  const clockMount = nested.mounts.findIndex(entry => entry.plug === 'base:clock')
  nested.mounts[clockMount].deps.schedules[0].everyMS = 50
  assert.throws(() => validateSource(nested), hasErrors([
    unknown('kind.json values[estimate]', 'unit'),
    unknown('kind.json subsystems[work]', 'statsu'),
    unknown('business.json [task].lifecycle', 'inital'),
    unknown('mounts.json [' + clockMount + '].deps.schedules[0]', 'everyMS'),
    unknown('business.json [task].references', 'parnt') + ' (expected a ref field)',
  ]))

  const businessCases = [
    [rules => { rules.unique = ['nmae'] }, '.unique: unknown field "nmae"'],
    [rules => { rules.exclusive = [['name', 'nott']] }, '.exclusive[0]: unknown field "nott"'],
    [rules => { rules.states.done.required = ['nott'] }, '.states[done].required: unknown field "nott"'],
    [rules => { rules.states.done.readOnly = ['nmae'] }, '.states[done].readOnly: unknown field "nmae"'],
    [rules => { rules.lifecycle.field = 'stat' }, '.lifecycle.field: unknown field "stat"'],
    [rules => { rules.lifecycle.initial = ['opened'] }, '.lifecycle.initial: unknown enum value "opened"'],
    [rules => { rules.lifecycle.transitions.open = ['finished'] }, '.lifecycle.transitions[open]: unknown enum value "finished"'],
    [rules => { rules.lifecycle.transitions.closed = ['done'] }, '.lifecycle.transitions[closed]: unknown enum value "closed"'],
    [rules => { rules.states.finished = {} }, '.states[finished]: unknown enum value "finished"'],
  ]
  for (const [mutate, diagnostic] of businessCases) {
    const config = structuredClone(source)
    mutate(config.business.task)
    assert.throws(() => validateSource(config), hasErrors(['business.json [task]' + diagnostic]))
  }
  const uniquePath = 'business.json [task].unique[0]'
  for (const [group, diagnostic] of [
    [['name', 'typo'], ': unknown field "typo"'],
    [['name'], ': expected at least two fields'],
    [['name', 'name'], ': duplicate field "name"'],
  ]) {
    const config = structuredClone(source)
    config.business.task.unique = [group]
    assert.throws(() => validateSource(config), hasErrors([uniquePath + diagnostic]))
  }
  const invalidRules = structuredClone(source)
  const combinedCases = businessCases.filter(([, diagnostic]) => !diagnostic.startsWith('.lifecycle.field'))
  for (const [mutate] of combinedCases) mutate(invalidRules.business.task)
  await assert.rejects(start({ source: invalidRules }), error => {
    assert.deepEqual(
      error.errors.map(item => item.message).sort(),
      combinedCases.map(([, diagnostic]) => 'business.json [task]' + diagnostic).sort(),
    )
    return true
  })

  const inheritedRules = structuredClone(source)
  const taskKind = task(inheritedRules)
  inheritedRules.kind.kinds.push({ id: 'taskbase', fields: taskKind.fields })
  taskKind.extends = 'taskbase'
  taskKind.fields = {}
  assert.doesNotThrow(() => validateSource(inheritedRules))

  const described = structuredClone(source)
  described.kind.description = 'root'
  workSystem(described).description = 'subsystem'
  taskModule(described).description = 'module'
  task(described).description = 'kind'
  task(described).fields.name.description = 'field'
  described.mounts[0].description = 'mount'
  const documented = validateSource(described)
  assert.equal(documented.root.description, 'root')
  assert.equal(documented.subsystems.get('work').description, 'subsystem')
  assert.equal(documented.modules.get('work:tasks').description, 'module')
  assert.equal(documented.types.get('task').description, 'kind')
  assert.equal(documented.types.get('task').fields.name.description, 'field')
  assert.equal(documented.mounts[0].description, 'mount')
  described.kind.description = false
  assert.throws(() => validateSource(described), hasErrors(['kind.json.description: expected a string']))

  const custom = structuredClone(source)
  custom.mounts = [{
    slot: 'work', module: 'tasks', file: './greeting.mjs', plug: 'example:greeting',
    deps: { greeting: 'hi', custom: { extra: true } },
  }]
  const customSocket = new Socket()
  let received
  await customSocket.mount(custom, {
    load: async () => ({ plug: 'example:greeting', start({ deps }) { received = deps } }),
  })
  assert.deepEqual(received, custom.mounts[0].deps)
  assert.equal(customSocket.attendance[0].state, 'running')

  const malformedSource = structuredClone(source)
  const badTask = malformedSource.kind.kinds.find(kind => kind.id === 'task')
  badTask.fields.active = { type: 'bool' }
  badTask.fields.parent.to = 'unknown-kind'
  malformedSource.mounts.push({ slot: 'missing', module: 'missing', plug: 'other', file: './other.mjs' })
  const isCombined = error => error instanceof AggregateError &&
    ['task.active', 'task.parent', 'missing:missing'].every(path =>
      error.errors.some(item => item.message.includes(path)))
  assert.throws(() => validateSource(malformedSource), isCombined)
  await assert.rejects(start({ source: malformedSource }), isCombined)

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
  deniedSource.mounts = [source.mounts.find(entry => entry.plug === 'kind:web')]
  const webModule = deniedSource.kind.subsystems[0].modules.find(module => module.id === 'web')
  webModule.publishes = ['work.web.fired']
  webModule.subscribes = ['work.web.fired']
  const observed = []
  let stopped = 0
  let access
  let starts = 0
  let dependencyCalls = 0
  let delivered = 0
  const attendance = await socket.mount(deniedSource, {
    dependencies() { dependencyCalls++; return {} },
    load: async () => ({
      plug: 'kind:web',
      async start(ctx) {
        access = ctx
        ctx.bus.subscribe('work.web.fired', () => { delivered++ })
        if (starts++ > 0) {
          await ctx.bus.publish(ctx.core.envelope('work.web.fired'))
          return
        }
        assert.deepEqual(Object.keys(ctx), ['bus', 'core', 'deps', 'slot'])
        assert.equal(ctx.slot.id, 'work')
        assert.equal(ctx.slot.module, 'web')
        assert.equal(ctx.slot.layer, 3)
        await assert.rejects(ctx.bus.publish(ctx.core.envelope(names.created)), /Socket rejected/)
        await assert.rejects(ctx.bus.request(ctx.core.envelope('work.other.delete.requested')), /Socket rejected/)
        return async () => { stopped++ }
      },
    }),
    observe: event => observed.push(event),
  })
  assert.equal(attendance[0].state, 'running')
  assert.equal(attendance[0].rejections.length, 2)
  assert.equal(observed.filter(event => event.name === 'runtime.socket.rejected').length, 2)

  const oldAccess = access
  await assert.rejects(socket.remount('work', 'web'), /while running/)
  const results = await Promise.all([socket.unmount('work', 'web'), socket.unmount('work', 'web')])
  assert.deepEqual(results.map(entry => entry.state), ['stopped', 'stopped'])
  assert.equal(stopped, 1)
  await assert.rejects(access.bus.query(access.core.envelope(names.query)), /Socket rejected/)

  assert.equal((await socket.remount('work', 'web')).attempts, 2)
  assert.equal(dependencyCalls, 2)
  assert.notEqual(oldAccess.bus, access.bus)
  await assert.rejects(oldAccess.bus.publish(oldAccess.core.envelope('work.web.fired')), /Socket rejected/)
  assert.equal(socket.attendance[0].rejections.length, 4)
  assert.equal(observed.filter(event => event.name === 'work.web.fired').length, 1)
  for (let cycle = 0; cycle < 2; cycle++) {
    await socket.unmount('work', 'web')
    await socket.remount('work', 'web')
  }
  assert.equal(delivered, 3)
  assert.equal(socket.attendance[0].attempts, 4)

  const clockSource = structuredClone(source)
  clockSource.mounts = [clockSource.mounts.find(entry => entry.plug === 'base:clock')]
  clockSource.mounts[0].deps.schedules.push({ name: 'work.clock.started', afterMs: 100, payload: 'cancelled' })
  const clockRuntime = await start({ source: clockSource })
  for (let attempt = 0; attempt < 50 && !clockRuntime.journal.recent.length; attempt++) await delay(2)
  const [tick] = clockRuntime.journal.recent
  assert.equal(tick?.name, 'work.clock.started')
  assert.equal(tick.sender, 'work:clock')
  await clockRuntime.socket.unmount('work', 'clock')
  await delay(110)
  assert.equal(clockRuntime.journal.recent.length, 1)
  assert.equal(clockRuntime.attendance[0].state, 'stopped')
  clockSource.mounts[0].deps.schedules = [{ name: 'work.clock.denied', afterMs: 0 }]
  const invalidClock = await start({ source: clockSource })
  assert.equal(invalidClock.attendance[0].state, 'failed')
  assert.deepEqual(invalidClock.journal.recent.map(message => message.name), ['runtime.socket.rejected'])

  const repeating = structuredClone(clockSource)
  repeating.kind.eventVerbs = ['orbital']
  repeating.kind.subsystems[0].modules.find(module => module.id === 'clock').publishes = ['work.clock.orbital']
  const plan = { name: 'work.clock.orbital', afterMs: 0, everyMs: 50, times: 3 }
  repeating.mounts[0].deps.schedules = [plan]
  const repeatingRuntime = await start({ source: repeating })
  await delay(155)
  assert.equal(repeatingRuntime.journal.recent.length, 3)
  assert.equal(new Set(repeatingRuntime.journal.recent.map(event => event.id)).size, 3)
  assert.equal(new Set(repeatingRuntime.journal.recent.map(event => event.time)).size, 3)
  assert.throws(() => messageType(plan.name), /past-tense/)
  await repeatingRuntime.socket.unmount('work', 'clock')
  await delay(60)
  assert.equal(repeatingRuntime.journal.recent.length, 3)
  await repeatingRuntime.socket.remount('work', 'clock')
  await delay(155)
  assert.equal(repeatingRuntime.journal.recent.length, 6)

  for (const bad of [{ everyMs: 0 }, { everyMs: '5' }, { times: -1 }]) {
    repeating.mounts[0].deps.schedules = [{ ...plan, ...bad }]
    const invalid = await start({ source: repeating })
    assert.equal(invalid.attendance[0].state, 'failed')
    assert.match(invalid.attendance[0].error, /Invalid (everyMs|times)/)
  }

  let cadence = 0
  const periodic = new Clock().schedule({
    at: Date.now(), everyMs: 50, skipPast: false, event: envelope('work.clock.fired'),
    bus: { async publish() { cadence++; await delay(8) } },
  })
  await delay(1000)
  periodic.cancel()
  assert.ok(cadence >= 19 && cadence <= 21, 'Unexpected event count: ' + cadence)

  const past = Date.now() - 2500
  const seenAt = []
  const anchored = new Clock().schedule({
    at: past, everyMs: 1000, times: 1, event: envelope('work.clock.fired'),
    bus: { async publish() { seenAt.push(Date.now()) } },
  })
  await delay(30)
  assert.equal(seenAt.length, 0)
  await anchored.completion
  assert.equal(seenAt.length, 1)
  assert.ok(seenAt[0] >= past + 3000)

  const stalled = []
  const skipped = new Clock().schedule({
    at: Date.now(), everyMs: 50, times: 2, skipPast: false, event: envelope('work.clock.fired'),
    bus: { async publish() {
      stalled.push(Date.now())
      if (stalled.length === 1) await delay(165)
    } },
  })
  await skipped.completion
  assert.ok(stalled[1] - stalled[0] >= 165, 'Missed ticks must not pile up')

  const brokenWebFile = pathToFileURL(join(scratch, 'web.mjs'))
  const webSource = structuredClone(source)
  webSource.mounts = webSource.mounts.filter(entry => entry.plug !== 'base:clock')
  webSource.mounts.find(entry => entry.plug === 'kind:web').file = brokenWebFile.href
  await writeFile(brokenWebFile, "throw new Error('broken plug')\n")
  const recovery = await start({ source: webSource })
  assert.equal(recovery.attendance.find(entry => entry.plug === 'kind:web').state, 'failed')
  recovery.server.listen(0, '127.0.0.1')
  await once(recovery.server, 'listening')
  const recoveryUrl = 'http://127.0.0.1:' + recovery.server.address().port + '/tasks'
  try {
    assert.equal((await fetch(recoveryUrl)).status, 503)
    const gatewayModule = new URL('../src/peripheral/index.mjs', import.meta.url)
    await writeFile(brokenWebFile, 'export { plug, start } from ' + JSON.stringify(gatewayModule.href))
    assert.equal((await recovery.socket.remount('work', 'web')).state, 'running')
    assert.equal((await fetch(recoveryUrl)).status, 200)
  } finally {
    await new Promise(resolve => recovery.server.close(resolve))
  }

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
  const taskFields = task(httpSource).fields
  Object.assign(taskFields, {
    title: { type: 'string', minLength: 1, maxLength: 255 },
    badge: { type: 'string', maxLength: 1 },
    suffix: { type: 'string', pattern: '^\\.[a-z0-9]+$' },
    order: { type: 'number', integer: true },
    maxRounds: { type: 'number', integer: true, min: 1, max: 10 },
    startDate: { type: 'date' }, dueDate: { type: 'date' },
    openedAt: { type: 'datetime' }, closedAt: { type: 'datetime' },
    low: { type: 'number' }, high: { type: 'number' },
    materials: { type: 'list', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 2 },
    revisions: { type: 'list', items: { type: 'value', kind: 'revision' }, minItems: 2, appendOnly: true },
    deliveredFiles: { type: 'list', items: { type: 'ref', to: 'task' } },
  })
  httpSource.kind.values.quality = { fields: { score: { type: 'number', max: 10 } } }
  httpSource.kind.values.revision = { fields: {
    size: { type: 'number', required: true, min: 0 },
    at: { type: 'datetime' },
    date: { type: 'date' },
    quality: { type: 'value', kind: 'quality' },
  } }
  httpSource.business.task.compare = [
    ['startDate', '<=', 'dueDate'], ['openedAt', '<', 'closedAt'], ['high', '>=', 'low'], ['low', '<', 'high'],
  ]
  const badConstraints = structuredClone(httpSource)
  task(badConstraints).fields.suffix.pattern = '('
  task(badConstraints).fields.materials.items.minLenght = 2
  badConstraints.business.task.compare.push(['name', '<', 'note'], ['startDate', '<', 'closedAt'])
  assert.throws(() => validateSource(badConstraints), error => {
    assert.equal(error.errors.length, 4)
    assert.ok(error.errors.some(item => /Invalid pattern: task.suffix/.test(item.message)))
    assert.ok(error.errors.some(item => /materials.*items: unknown key "minLenght"/.test(item.message)))
    assert.equal(error.errors.filter(item => /comparison requires fields of the same/.test(item.message)).length, 2)
    return true
  })
  task(httpSource).fields.tenantId = { type: 'string' }
  task(httpSource).fields.folderId = { type: 'string' }
  task(httpSource).fields.guard = { type: 'ref', to: 'task' }
  task(httpSource).fields.alternative = { type: 'string' }
  task(httpSource).fields.status.values.push('registered', 'assigned', 'working', 'cancelled')
  httpSource.business.task.lifecycle.initial.push('registered')
  httpSource.business.task.lifecycle.transitions.registered = ['assigned', 'cancelled']
  httpSource.business.task.exclusive = [['note', 'alternative']]
  httpSource.business.task.references.guard = 'restrict'
  httpSource.business.task.unique.push(['tenantId', 'folderId'])
  const linkNames = crudMessages({ subsystem: 'related', entity: 'link' })
  httpSource.kind.kinds.push({
    id: 'link', fields: {
      target: { type: 'ref', to: 'task', required: true },
      pinned: { type: 'boolean', default: false },
    },
  })
  httpSource.kind.subsystems.push({
    id: 'related', layer: 4, modules: [{ id: 'links', entities: ['link'], crud: true }],
  })
  const [work] = httpSource.kind.subsystems
  work.modules[0].publishes = [linkNames.deleted]
  const workWeb = work.modules.find(module => module.id === 'web')
  workWeb.crudSends.link = ['create', 'query']
  workWeb.sends = [socketQuery]
  httpSource.business.link = { references: { target: 'cascade' } }
  httpSource.mounts.push({ slot: 'related', module: 'links', plug: 'base:crud', file: './src/crud/index.mjs' })
  const web = httpSource.mounts.find(entry => entry.plug === 'kind:web')
  web.deps.routes.push(
    { method: 'POST', path: '/links', name: linkNames.create },
    { method: 'GET', path: '/links', name: linkNames.query },
    { method: 'GET', path: '/attendance', name: socketQuery },
  )
  web.deps.maxBodyBytes = 1024
  web.deps.routes.push({ method: 'POST', path: '/denied', name: 'work.other.delete.requested' })
  for (const [id, maxBodyBytes] of [['doc', 64], ['project', 1024]]) {
    httpSource.kind.subsystems.push({
      id, modules: [{ id: 'web', kind: 'kind:web', crudSends: { task: ['query', 'create'] } }],
    })
    httpSource.mounts.push({
      slot: id, module: 'web', plug: 'kind:web', file: web.file,
      deps: { maxBodyBytes, routes: [
        { method: 'GET', path: '/' + id + '/tasks', name: names.query },
        { method: 'POST', path: '/' + id + '/tasks', name: names.create },
      ] },
    })
  }
  const docMount = httpSource.mounts.find(entry => entry.slot === 'doc')
  docMount.deps.routes.push(
    { method: 'POST', path: '/doc/denied', name: names.delete },
    { method: 'GET', path: '/doc/attendance', name: socketQuery },
  )
  const failingFile = pathToFileURL(join(scratch, 'failing-plug.mjs'))
  await writeFile(failingFile, "throw new Error('plug failed to start')")
  work.modules.push({ id: 'failure' })
  httpSource.mounts.push({
    slot: 'work', module: 'failure', plug: 'test:failure', file: failingFile.href,
    deps: { secret: 'fixture-private-parameter' },
  })
  const conflicting = structuredClone(httpSource)
  for (const owner of ['doc', 'project']) {
    conflicting.mounts.find(entry => entry.slot === owner).deps.routes.push({
      method: 'POST', path: '/x', name: names.create,
    })
  }
  assert.throws(() => validateSource(conflicting), hasErrors([
    'mounts.json: duplicate HTTP route POST /x in doc:web and project:web',
  ]))
  class TestRepository extends MemoryStore {
    fail = false
    list() {
      if (this.fail) throw new Error('private storage details')
      return super.list()
    }
  }
  const repository = new TestRepository()
  const runtime = await start({ source: httpSource, repository, archive: new Archive(directory) })
  assert.ok(runtime.attendance.every(entry => entry.state === (entry.module === 'failure' ? 'failed' : 'running')))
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
    const child = await http('POST', { name: 'child', parent: parent.id, estimate })
    assert.deepEqual(child.estimate, estimate)
    for (const estimate of [[], 'estimate', { amount: '2', unit: 'days' }, { amount: 2 },
      { amount: 2, unit: 'weeks' }, { amount: 2, unit: 'days', id: 'unexpected' }]) {
      await http('PATCH', { id: child.id, changes: { estimate } }, 400)
    }
    assert.equal((await http('POST', { name: 'child' }, 409)).code, 'CONFLICT')
    assert.equal((await http('PATCH', { id: child.id, changes: { name: 'parent' } }, 409)).code, 'CONFLICT')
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
    assert.equal(link.pinned, false)
    const addLink = body => fetch(links, { method: 'POST', body: JSON.stringify(body) })
    const wrongKind = await addLink({ target: link.id })
    assert.equal(wrongKind.status, 400)
    assert.match((await wrongKind.json()).error, /requires task/)
    assert.equal((await addLink({ target: target.id, pinned: 'true' })).status, 400)
    const pinnedLink = await addLink({ target: child.id, pinned: true })
    assert.equal(pinnedLink.status, 200)
    assert.equal((await pinnedLink.json()).pinned, true)
    const [keeping] = await (await fetch(links)).json().then(items => items.filter(item => item.target === child.id))
    await http('DELETE', { id: target.id })
    assert.deepEqual(await (await fetch(links)).json(), [keeping])
    const [mainDeletion, cascade] = runtime.journal.recent.filter(event => messageType(event.name) === 'event').slice(-2)
    assert.equal(mainDeletion.name, names.deleted)
    assert.equal(cascade.name, linkNames.deleted)
    assert.equal(cascade.payload.id, link.id)
    assert.equal(cascade.cause, mainDeletion.cause)
    for (let cycle = 1; cycle <= 3; cycle++) {
      await runtime.socket.unmount('work', 'tasks')
      assert.equal((await http('POST', { name: 'unavailable' }, 503)).code, 'UNAVAILABLE')
      assert.equal((await runtime.socket.remount('work', 'tasks')).attempts, cycle + 1)
      const task = await http('POST', { name: 'remounted-' + cycle })
      const emitted = runtime.journal.recent.filter(event => event.name === names.created && event.payload.id === task.id)
      assert.equal(emitted.length, 1)
    }
    const firstPair = { tenantId: 'tenant-a', folderId: 'folder-a' }
    const first = await http('POST', { name: 'first pair', ...firstPair })
    const duplicate = { code: 'CONFLICT', error: 'Duplicate value: tenantId + folderId',
      details: { rule: 'unique', entity: 'task', fields: ['tenantId', 'folderId'], conflictWith: first.id } }
    assert.deepEqual(await http('POST', { name: 'duplicate pair', ...firstPair }, 409), duplicate)
    const otherFolder = await http('POST', { name: 'other folder', ...firstPair, folderId: 'folder-b' })
    await http('POST', { name: 'other tenant', ...firstPair, tenantId: 'tenant-b' })
    assert.deepEqual(await http('PATCH', { id: otherFolder.id, changes: firstPair }, 409), duplicate)
    assert.equal((await http('GET')).find(task => task.id === otherFolder.id).folderId, 'folder-b')
    assert.deepEqual(await http('POST', {
      name: 'first pair', tenantId: 'tenant-c', folderId: 'folder-c',
    }, 409), { code: 'CONFLICT', error: 'Duplicate value: name',
      details: { rule: 'unique', entity: 'task', fields: ['name'], conflictWith: first.id } })
    for (const [index, folderId] of [undefined, null, ''].entries()) {
      await http('POST', { name: 'partial pair ' + index, tenantId: 'tenant-a', folderId })
    }

    const detailsOf = async (method, body, status) => (await http(method, body, status)).details
    const registered = await http('POST', { name: 'registered task', status: 'registered' })
    assert.deepEqual(await detailsOf('PATCH', { id: registered.id, changes: { status: 'working' } }, 400), {
      rule: 'lifecycle', entity: 'task', field: 'status', from: 'registered', to: 'working', allowed: ['assigned', 'cancelled'],
    })
    assert.deepEqual(await detailsOf('POST', { name: 'bad initial state', status: 'working' }, 400), {
      rule: 'lifecycle', entity: 'task', field: 'status', from: null, to: 'working', allowed: ['open', 'registered'],
    })
    assert.deepEqual(await detailsOf('POST', {}, 400), {
      rule: 'required', entity: 'task', field: 'name',
    })
    assert.deepEqual(await detailsOf('PATCH', { id: first.id, changes: { status: 'done' } }, 400), {
      rule: 'required', entity: 'task', field: 'note', state: 'done',
    })
    assert.deepEqual(await detailsOf('PATCH', { id: child.id, changes: { name: 'edit child' } }, 400), {
      rule: 'readOnly', entity: 'task', field: 'name', state: 'done',
    })
    assert.deepEqual(await detailsOf('POST', { name: 'exclusive', note: 'one', alternative: 'two' }, 400), {
      rule: 'exclusive', entity: 'task', fields: ['note', 'alternative'],
    })
    assert.deepEqual(await detailsOf('POST', { name: 'missing reference', guard: 'none' }, 400), {
      rule: 'reference', entity: 'task', field: 'guard', target: 'none', to: 'task',
    })
    assert.deepEqual(await detailsOf('PATCH', { id: first.id, changes: { parent: first.id } }, 400), {
      rule: 'parentCycle', entity: 'task', field: 'parent', id: first.id,
    })
    assert.deepEqual(await detailsOf('PATCH', { id: first.id, changes: { status: 'invalid' } }, 400), {
      rule: 'invalidValue', entity: 'task', field: 'status', expected: 'enum',
      values: ['open', 'done', 'registered', 'assigned', 'working', 'cancelled'],
    })
    assert.deepEqual(await detailsOf('POST', { name: 'nested', estimate: { amount: 'bad', unit: 'days' } }, 400), {
      rule: 'invalidValue', entity: 'task', field: 'estimate.amount', expected: 'number',
    })
    assert.deepEqual(await detailsOf('POST', { name: 'unknown field', typo: true }, 400), {
      rule: 'unknownField', entity: 'task', field: 'typo',
    })
    assert.deepEqual(await detailsOf('DELETE', { id: 'none' }, 404), {
      rule: 'notFound', entity: 'task', id: 'none',
    })
    const left = await http('POST', { name: 'guard left', guard: first.id })
    const right = await http('POST', { name: 'guard right', guard: first.id })
    assert.deepEqual(await detailsOf('DELETE', { id: first.id }, 409), {
      rule: 'restrict', entity: 'task', id: first.id,
      blockedBy: [{ entity: 'task', field: 'guard', ids: [left.id, right.id] }],
    })

    const attendanceUrl = new URL('/attendance', url)
    const attendanceResponse = await fetch(attendanceUrl)
    assert.equal(attendanceResponse.status, 200)
    const publicAttendance = await attendanceResponse.json()
    assert.equal(publicAttendance.length, runtime.attendance.length)
    const failed = publicAttendance.find(entry => entry.module === 'failure')
    assert.deepEqual(failed, {
      slot: 'work', module: 'failure', plug: 'test:failure', attempts: 1, state: 'failed',
      lastMountedAt: null, error: 'plug failed to start', rejectionCount: 0,
    })
    const running = publicAttendance.find(entry => entry.module === 'tasks')
    assert.equal(running.state, 'running')
    assert.ok(Number.isFinite(Date.parse(running.lastMountedAt)))
    assert.ok(publicAttendance.every(entry => !('deps' in entry) && !('rejections' in entry)))
    const deniedQuery = await fetch(new URL('/doc/attendance', url))
    assert.equal(deniedQuery.status, 403)
    assert.deepEqual((await deniedQuery.json()).details, {
      rule: 'forbidden', action: 'sends', name: socketQuery, sender: 'doc:web',
    })
    await runtime.socket.unmount('project', 'web')
    const [stopped] = await (await fetch(attendanceUrl + '?slot=project&module=web')).json()
    assert.equal(stopped.state, 'stopped')
    const [docStatus] = await (await fetch(attendanceUrl + '?slot=doc&module=web')).json()
    assert.equal(docStatus.rejectionCount, 1)
    assert.equal((await runtime.socket.remount('project', 'web')).state, 'running')

    const probeSource = structuredClone(httpSource)
    probeSource.mounts = probeSource.mounts.filter(entry => entry.plug === 'base:crud' && entry.slot === 'work')
    probeSource.mounts.push({ slot: 'work', module: 'web', plug: 'test:probe', file: './probe.mjs' })
    let busError
    await new Socket().mount(probeSource, {
      load: async file => file === './probe.mjs' ? {
        plug: 'test:probe',
        async start({ bus, core }) {
          try {
            await bus.request(core.envelope(names.create, { name: 'bus duplicate', ...firstPair }))
          } catch (error) {
            busError = error
          }
        },
      } : { plug: 'base:crud', start: startCrud },
      dependencies: (_entry, _slot, { types, ownerOf, assertPublish }) => ({
        repository, types, ownerOf, assertPublish, business: httpSource.business,
      }),
    })
    assert.equal(busError?.code, 'CONFLICT')
    assert.deepEqual(busError?.details, duplicate.details)

    const createFields = (fields, status = 200) => http('POST', { name: 'new rules ' + randomUUID(), ...fields }, status)
    const invalidFields = async (fields, field, extra) => {
      const { details } = await createFields(fields, 400)
      assert.deepEqual(details, { entity: 'task', field, ...extra })
    }
    const invalidValue = (fields, field, expected, extra = {}) =>
      invalidFields(fields, field, { rule: 'invalidValue', expected, ...extra })
    await createFields({ title: '中'.repeat(255), order: 3, maxRounds: 10, suffix: '.md' })
    await createFields({ badge: '👨‍👩‍👧‍👦' })
    await invalidValue({ badge: '👨‍👩‍👧‍👦中' }, 'badge', 'string', { actual: 2, maxLength: 1 })
    await invalidValue({ title: '中'.repeat(256) }, 'title', 'string', { actual: 256, maxLength: 255 })
    await invalidValue({ title: '' }, 'title', 'string', { minLength: 1, actual: 0 })
    await invalidValue({ suffix: 'md' }, 'suffix', 'string', { pattern: taskFields.suffix.pattern })
    await invalidValue({ order: 1.5 }, 'order', 'number', { integer: true })
    await invalidValue({ maxRounds: 0 }, 'maxRounds', 'number', { min: 1, actual: 0 })
    await invalidValue({ maxRounds: 11 }, 'maxRounds', 'number', { max: 10, actual: 11 })
    for (const startDate of ['明天', '2026-02-30', '2026/11/29']) {
      await invalidValue({ startDate }, 'startDate', 'date')
    }
    for (const openedAt of ['2026-11-29', '2026-11-29T10:00:00', '2026-02-30T10:00:00Z']) {
      await invalidValue({ openedAt }, 'openedAt', 'datetime')
    }
    const dated = await createFields({ startDate: '2026-11-01', openedAt: '2026-11-29T10:00:00Z' })
    assert.equal((await createFields({ startDate: '', dueDate: '2026-11-29' })).startDate, null)
    const reversed = { startDate: '2026-12-31', dueDate: '2026-01-01' }
    assert.deepEqual((await createFields(reversed, 400)).details, {
      rule: 'compare', entity: 'task', fields: ['startDate', 'dueDate'], operator: '<=', values: Object.values(reversed),
    })
    const patchDated = (changes, status) => http('PATCH', { id: dated.id, changes }, status)
    assert.equal((await patchDated({ dueDate: '2026-10-01' }, 400)).details.rule, 'compare')
    await patchDated({ dueDate: '2026-12-01', closedAt: '2026-11-29T18:00:00.0001+08:00' })
    assert.equal((await patchDated({ closedAt: '2026-11-29T18:00:00+08:00' }, 400)).details.rule, 'compare')
    await createFields({ low: 1, high: 2 })
    assert.equal((await createFields({ low: 2, high: 1 }, 400)).details.rule, 'compare')
    await invalidValue({ materials: ['a', ''] }, 'materials.1', 'string', { minLength: 1, actual: 0 })
    await invalidValue({ materials: [] }, 'materials', 'list', { minItems: 1, actual: 0 })
    await invalidValue({ materials: ['a', 'b', 'c'] }, 'materials', 'list', { maxItems: 2, actual: 3 })
    const revisions = [{ size: 1, date: '2024-02-29' }, { size: 2, at: '2026-11-29T10:00:00+08:00' }]
    await invalidFields({ revisions: [...revisions, {}] }, 'revisions.2.size', { rule: 'required' })
    await invalidValue({ revisions: [...revisions, { size: 3, quality: { score: 11 } }] },
      'revisions.2.quality.score', 'number', { max: 10, actual: 11 })
    await invalidValue({ revisions: [...revisions, { size: 3, date: '2025-02-29' }] }, 'revisions.2.date', 'date')
    await invalidFields({ deliveredFiles: ['missing-file'] }, 'deliveredFiles.0',
      { rule: 'reference', target: 'missing-file', to: 'task' })
    const attachment = await createFields({})
    const history = await createFields({ revisions, deliveredFiles: [attachment.id] })
    await http('DELETE', { id: attachment.id })
    const updateHistory = (items, status) => http('PATCH', { id: history.id, changes: { revisions: items } }, status)
    const appendError = index => ({ rule: 'appendOnly', entity: 'task', field: 'revisions', index })
    assert.deepEqual((await updateHistory([{ size: 9 }, revisions[1]], 409)).details, appendError(0))
    assert.deepEqual((await updateHistory([revisions[0]], 409)).details, appendError(1))
    // Use a second history entry with no deleted list references for the concurrent updates.
    const concurrent = await createFields({ revisions })
    const [earlier, later] = await Promise.all([3, 4].map(size => fetch(url, {
      method: 'PATCH', body: JSON.stringify({ id: concurrent.id, changes: { revisions: [...revisions, { size }] } }),
    })))
    assert.deepEqual([earlier.status, later.status].sort(), [200, 409])
    const loser = earlier.status === 409 ? earlier : later
    assert.deepEqual((await loser.json()).details, appendError(2))
    const saved = (await http('GET')).find(record => record.id === concurrent.id)
    assert.deepEqual(saved.revisions.slice(0, 2), revisions)
    assert.equal(saved.revisions.length, 3)

    const restoredStream = await fetch(new URL('/events', url), { signal: AbortSignal.timeout(5000) })
    eventReader = restoredStream.body.getReader()
    const restoredTask = await http('POST', { name: 'stream after remount' })
    const restoredFrame = new TextDecoder().decode((await eventReader.read()).value)
    const restoredEvent = JSON.parse(restoredFrame.trim().slice(6))
    assert.equal(restoredEvent.name, names.created)
    assert.equal(restoredEvent.payload.id, restoredTask.id)
    const docUrl = new URL('/doc/tasks', url)
    const projectUrl = new URL('/project/tasks', url)
    assert.equal((await fetch(docUrl)).status, 200)
    assert.equal((await fetch(projectUrl)).status, 200)
    assert.ok(runtime.journal.recent.some(message => message.name === names.query && message.sender === 'doc:web'))
    assert.ok(runtime.journal.recent.some(message => message.name === names.query && message.sender === 'project:web'))

    const docDenied = await fetch(new URL('/doc/denied', url), { method: 'POST', body: '{}' })
    assert.equal(docDenied.status, 403)
    assert.equal((await docDenied.json()).code, 'FORBIDDEN')
    const docAttendance = () => runtime.attendance.find(entry => entry.slot === 'doc' && entry.module === 'web')
    assert.ok(docAttendance().rejections.some(item => item.name === names.delete))
    assert.ok(runtime.journal.recent.some(message =>
      message.name === 'runtime.socket.rejected' && message.sender === 'doc:web'))

    const rejectedFrame = new TextDecoder().decode((await eventReader.read()).value)
    assert.equal(JSON.parse(rejectedFrame.trim().slice(6)).sender, 'doc:web')
    const body = JSON.stringify({ name: 'project payload ' + 'x'.repeat(80) })
    assert.equal((await fetch(docUrl, { method: 'POST', body })).status, 413)
    await runtime.socket.unmount('doc', 'web')
    assert.equal((await fetch(docUrl)).status, 503)
    assert.equal((await fetch(url)).status, 200)
    assert.equal((await fetch(projectUrl)).status, 200)
    const other = await fetch(projectUrl, { method: 'POST', body })
    assert.equal(other.status, 200)
    const projectTask = await other.json()
    const sharedFrame = new TextDecoder().decode((await eventReader.read()).value)
    assert.equal(JSON.parse(sharedFrame.trim().slice(6)).payload.id, projectTask.id)
    assert.equal((await runtime.socket.remount('doc', 'web')).state, 'running')
    assert.equal((await fetch(docUrl)).status, 200)
    assert.ok(docAttendance().rejections.some(item => item.name === names.delete))
    await runtime.socket.unmount('work', 'web')
    assert.equal((await fetch(url)).status, 503)
    assert.equal((await runtime.socket.remount('work', 'web')).state, 'running')
    assert.equal((await fetch(url)).status, 200)
  } finally {
    await eventReader?.cancel().catch(() => {})
    await new Promise((resolve, reject) => runtime.server.close(error => error ? reject(error) : resolve()))
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
console.log('NeuCore checks passed')
