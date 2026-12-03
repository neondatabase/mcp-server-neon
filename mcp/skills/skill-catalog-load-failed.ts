import { Schema } from 'effect';

/**
 * The installed skill packages could not be loaded into a catalog. It fails
 * the route itself, and `next dev` assigns `message` when it logs a route's
 * error, so `message` is a field: with a getter the log shows only a
 * TypeError.
 */
export class SkillCatalogLoadFailed extends Schema.TaggedError<
  SkillCatalogLoadFailed,
  { readonly brand: unique symbol }
>()('SkillCatalogLoadFailed', {
  message: Schema.String,
  cause: Schema.Unknown,
}) {
  static fromCause(cause: unknown): SkillCatalogLoadFailed {
    const reason = cause instanceof Error ? cause.message : String(cause);

    return SkillCatalogLoadFailed.make({
      message: `The skill catalog could not be loaded: ${reason}`,
      cause,
    });
  }
}
