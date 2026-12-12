import { Option, Predicate, Schema } from 'effect';
import { inputContract } from '../tools/input-contract';
import type { ToolInputSchema } from '../tools/tool-definition';

export const ToolCallArgs = Schema.Record(Schema.String, Schema.Unknown);

export type ToolCallArgs = typeof ToolCallArgs.Type;

const fieldNamesCache = new WeakMap<ToolInputSchema, readonly string[]>();

const declaredFieldNames = (
  inputSchema: ToolInputSchema,
): readonly string[] => {
  const cached = fieldNamesCache.get(inputSchema);

  if (cached !== undefined) {
    return cached;
  }

  const jsonSchema = inputContract(inputSchema)['~standard'].jsonSchema.input({
    target: 'draft-07',
  });

  const properties =
    Predicate.isObject(jsonSchema) &&
    'properties' in jsonSchema &&
    Predicate.isObject(jsonSchema.properties)
      ? Object.keys(jsonSchema.properties).toSorted()
      : [];

  fieldNamesCache.set(inputSchema, properties);

  return properties;
};

/**
 * Sorted comma-joined names of schema-declared top-level input fields supplied
 * by the caller (before project-scoped `project_id` injection), or `'none'`.
 */
export const classifyToolFields = (
  inputSchema: ToolInputSchema,
  args: Option.Option<ToolCallArgs>,
): string =>
  Option.match(args, {
    onNone: () => 'none',
    onSome: (record) => {
      const supplied = declaredFieldNames(inputSchema).filter(
        (key) => Object.hasOwn(record, key) && record[key] !== undefined,
      );

      return supplied.length === 0 ? 'none' : supplied.join(',');
    },
  });
