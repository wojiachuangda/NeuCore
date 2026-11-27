import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, appendFileSync, linkSync, mkdtempSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export class Repository {
  read(id) { return this.list().find(record => record.id === id) }
  save(record) {
    const records = this.list().filter(item => item.id !== record.id)
    this.replace([...records, record])
    return this.read(record.id)
  }
  delete(id) {
    const records = this.list()
    const remaining = records.filter(item => item.id !== id)
    if (remaining.length === records.length) return false
    this.replace(remaining)
    return true
  }
}

function catalog(records) {
  const result = new Map()
  for (const record of records) {
    if (typeof record.id !== 'string' || !record.id || result.has(record.id)) throw new Error('Invalid record id')
    result.set(record.id, structuredClone(record))
  }
  return result
}

export class MemoryStore extends Repository {
  #records = new Map()
  #backup = []

  list() { return structuredClone([...this.#records.values()]) }
  replace(records) { this.#records = catalog(records) }
  backup() {
    this.#backup = this.list()
    return structuredClone(this.#backup)
  }
}

const generation = /^records-[a-zA-Z0-9]+$/

export class FileStore extends Repository {
  #directory

  constructor(directory) {
    super()
    this.#directory = directory
    mkdirSync(directory, { recursive: true })
  }

  #current() {
    try {
      const name = readFileSync(join(this.#directory, 'CURRENT'), 'utf8')
      if (!generation.test(name)) throw new Error('Invalid CURRENT')
      return join(this.#directory, name)
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }

  list() {
    const current = this.#current()
    if (!current) return []
    return readdirSync(current).map(file => JSON.parse(readFileSync(join(current, file), 'utf8')))
  }

  replace(records) {
    const next = catalog(records)
    const previous = new Map()
    const current = this.#current()
    if (current) {
      for (const name of readdirSync(current)) {
        const file = join(current, name)
        const contents = readFileSync(file, 'utf8')
        previous.set(JSON.parse(contents).id, { file, contents })
      }
    }
    const stage = mkdtempSync(join(this.#directory, 'records-'))
    const pointer = join(this.#directory, 'pointer-' + randomUUID())
    try {
      let index = 0
      for (const record of next.values()) {
        const file = join(stage, String(index++) + '.json')
        const contents = JSON.stringify(record)
        const old = previous.get(record.id)
        if (old?.contents === contents) linkSync(old.file, file)
        else writeFileSync(file, contents, { flag: 'wx' })
      }
      writeFileSync(pointer, basename(stage), { flag: 'wx' })
      renameSync(pointer, join(this.#directory, 'CURRENT'))
    } catch (error) {
      rmSync(pointer, { force: true })
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
    try {
      this.prune()
    } catch (error) {
      // Commit already succeeded. Cleanup can be retried separately.
      process.emitWarning(error, { code: 'NEUCORE_PRUNE' })
    }
  }

  // Only the committed pointer determines which generation can be read.
  prune() {
    const current = this.#current()
    if (!current) return
    for (const entry of readdirSync(this.#directory, { withFileTypes: true })) {
      if (entry.isDirectory() && generation.test(entry.name)) {
        const path = join(this.#directory, entry.name)
        if (path !== current) rmSync(path, { recursive: true, force: true })
      }
    }
  }

  backup() {
    const file = join(this.#directory, 'backup-' + randomUUID() + '.json')
    writeFileSync(file, JSON.stringify(this.list()), { flag: 'wx' })
    return file
  }
}

export class Archive {
  #directory
  constructor(directory) { this.#directory = directory }

  append(event) {
    if (!event || typeof event.name !== 'string' || /\.(requested|query)$/.test(event.name)) {
      throw new TypeError('Archive requires an event')
    }
    const day = new Date(event.time).toISOString().slice(0, 10)
    mkdirSync(this.#directory, { recursive: true })
    appendFileSync(join(this.#directory, day + '.jsonl'), JSON.stringify(event) + '\n')
  }
}
