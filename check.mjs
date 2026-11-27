import { readSource, printErrors } from './start.mjs'
import { validateSource } from './src/socket/index.mjs'

try {
  validateSource(await readSource())
  console.log('NeuCore source is valid')
} catch (error) {
  printErrors(error)
  process.exitCode = 1
}
