/** What the library throws for a mistake in a pattern: built, read from JSON, or translated. */
export class PatternError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PatternError'
  }
}

/**
 * The refusal of two captures of one name that would both be kept. A `PatternError` to a caller
 * (this class is not exported from the package); the regex translator tells it apart, to give
 * the refusal a code.
 */
export class CaptureClash extends PatternError {
  constructor(message: string, readonly capture: string) {
    super(message)
  }
}
