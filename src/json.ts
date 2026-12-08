/**
 * Reading a pattern back from JSON, which may come from someone you do not trust.
 *
 * The checking is `admit` (see `admit.ts`): every field against the closed set of node kinds and
 * the limits, depth capped, anything else refused with the path to it. What comes back is a
 * `Pattern` built only from validated data.
 */
import { LIMITS } from './nodes'
import { admit } from './admit'
import { trustedPattern, type Pattern } from './pattern'

export const MAX_DEPTH = LIMITS.depth

export function fromJSON(json: unknown): Pattern {
  return trustedPattern(admit(json))
}
