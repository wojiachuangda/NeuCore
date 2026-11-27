import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, appendFileSync, mkdtempSync, rmSync } from 'node:fs'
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
      if (!/^records-[a-zA-Z0-9]+$/.test(name)) throw new Error('Invalid CURRENT')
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
    const stage = mkdtempSync(join(this.#directory, 'records-'))
    const pointer = join(this.#directory, 'pointer-' + randomUUID())
    try {
      let index = 0
      for (const record of next.values()) {
        writeFileSync(join(stage, String(index++) + '.json'), JSON.stringify(record), { flag: 'wx' })
      }
      writeFileSync(pointer, basename(stage), { flag: 'wx' })
      renameSync(pointer, join(this.#directory, 'CURRENT'))
    } catch (error) {
      rmSync(pointer, { force: true })
      rmSync(stage, { recursive: true, force: true })
      throw error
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
