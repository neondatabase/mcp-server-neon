import { fromJsonSchema } from '@modelcontextprotocol/server';
import type {
  JsonSchemaType,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';

/**
 * `fromJsonSchema(schema)`, compiled on its first validation. Registering and
 * listing a tool read only the JSON Schema, so a new instance compiles the
 * validators of the tools it is called with instead of all of them on its
 * first request.
 */
export const jsonSchemaContract = (
  schema: JsonSchemaType,
): StandardSchemaWithJSON => {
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
