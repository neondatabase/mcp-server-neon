import { Schema } from 'effect';

/** The installed skill packages could not be loaded into a catalog. */
export class SkillCatalogLoadFailed extends Schema.TaggedError<
  SkillCatalogLoadFailed,
  { readonly brand: unique symbol }
>()('SkillCatalogLoadFailed', {
  errorName: Schema.String,
  errorMessage: Schema.String,
}) {}
