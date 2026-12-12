import { Option, Predicate, Schema } from 'effect';
import { inputContract } from '../tools/input-contract';
import type { ToolInputSchema } from '../tools/tool-definition';

export const ToolCallArgs = Schema.Record(Schema.String, Schema.Unknown);

export type ToolCallArgs = typeof ToolCallArgs.Type;

const declaredFieldNames = (
  inputSchema: ToolInputSchema,
): readonly string[] => {
  const jsonSchema = inputContract(inputSchema)['~standard'].jsonSchema.input({
    target: 'draft-07',
  });

  if (
    Predicate.isObject(jsonSchema) &&
    'properties' in jsonSchema &&
    Predicate.isObject(jsonSchema.properties)
  ) {
    return Object.keys(jsonSchema.properties).toSorted();
  }

  return [];
};

/**
 * Caller-supplied declared input fields before project-scoped `project_id`
 * injection.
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
