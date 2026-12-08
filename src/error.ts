/** What the library throws for a mistake in a pattern: built, read from JSON, or translated. */
export class PatternError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PatternError'
  }
}
