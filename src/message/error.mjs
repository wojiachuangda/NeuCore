export class RuntimeError extends Error {
  constructor(code, message, details) {
    super(message)
    this.code = code
    if (details !== undefined) this.details = details
  }
}
