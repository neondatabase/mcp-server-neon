import { Schema } from 'effect';

/** The installed skill packages could not be loaded into a catalog. */
export class SkillCatalogLoadFailed extends Schema.TaggedError<
  SkillCatalogLoadFailed,
  { readonly brand: unique symbol }
>()('SkillCatalogLoadFailed', {
  cause: Schema.Unknown,
}) {
  override get message(): string {
    const reason =
      this.cause instanceof Error ? this.cause.message : String(this.cause);

    return `The skill catalog could not be loaded: ${reason}`;
  }
}
