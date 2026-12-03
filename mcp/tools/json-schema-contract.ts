import { fromJsonSchema } from '@modelcontextprotocol/server';
import type {
  JsonSchemaType,
  StandardSchemaV1Sync,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';

type JsonSchemaContract = {
  readonly '~standard': Omit<StandardSchemaWithJSON['~standard'], 'validate'> &
    Pick<StandardSchemaV1Sync['~standard'], 'validate'>;
};

/**
 * `fromJsonSchema(schema)`, compiled on its first validation. Registering and
 * listing a tool read only the JSON Schema, so an instance compiles validators
 * only for the tools it is called with.
 */
export const jsonSchemaContract = (
  schema: JsonSchemaType,
): JsonSchemaContract => {
  let compiled: StandardSchemaWithJSON | null = null;

  const contract = () => (compiled ??= fromJsonSchema(schema));

  return {
    '~standard': {
      version: 1,
      vendor: 'mcp',
      jsonSchema: { input: () => schema, output: () => schema },
      validate: (value) => {
        const result = contract()['~standard'].validate(value);

        if (result instanceof Promise) {
          throw new TypeError('JSON Schema validation is asynchronous');
        }

        return result;
      },
    },
  };
};
