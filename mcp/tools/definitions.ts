import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { type NeonTool as PackageTool } from '@neon/tools';
import { toMcpOutputJsonSchema } from '@neon/tools/mcp';
import * as z from 'zod';
import { NEON_PACKAGE_TOOLS } from './neon-tools';
import {
  CUSTOM_TOOL_GRANTS,
  GENERATED_TOOL_SCOPES,
  isCustomToolId,
  PROJECT_SCOPED_TOOL_OVERRIDES,
  TOOL_IDS,
  type GeneratedToolId,
  type ToolId,
} from './operations';
import type { NeonTool } from './tool-definition';

export const PACKAGE_TOOLS: Record<ToolId, PackageTool> = NEON_PACKAGE_TOOLS;

const connectionStringShape =
  NEON_PACKAGE_TOOLS['postgres.connectionString'].inputSchema.shape;

const withInputDescriptions = (
  schema: z.ZodType,
  descriptions: Record<string, string>,
): z.ZodType => {
  if (!(schema instanceof z.ZodObject)) {
    return schema;
  }

  const fields = Object.fromEntries(
    Object.entries(descriptions).flatMap(
      ([name, description]): [string, z.ZodType][] => {
        const field: unknown = schema.shape[name];

        return field instanceof z.ZodType
          ? [[name, field.describe(description)]]
          : [];
      },
    ),
  );

  return schema.extend(fields);
};

const LOG_INPUT_SCHEMAS: Partial<Record<ToolId, z.ZodType>> = {
  'logs.query': withInputDescriptions(
    NEON_PACKAGE_TOOLS['logs.query'].inputSchema,
    {
      logql:
        "Raw LogQL stream selector with string label filters and optional line filters, evaluated against this branch's log stream.",
      minimum_severity:
        'Currently rejected by the API; use `severity_text` instead.',
      limit:
        'Maximum total records returned by the tool across pages. Timestamp ties may be incomplete when the API page exceeds this limit.',
    },
  ),
  'logs.loki.queryRange': withInputDescriptions(
    NEON_PACKAGE_TOOLS['logs.loki.queryRange'].inputSchema,
    {
      query:
        'LogQL stream selector with string label filters and optional line filters, e.g. `{entity_type="function"} |= "error"`. The source label is `entity_type`.',
      limit:
        'Maximum log lines to return. A result reaching this limit may be incomplete. Check `warnings` for server row-cap truncation; absence of a warning does not prove completeness.',
    },
  ),
};

/**
 * `get_connection_string` has always taken the compute as `compute_id` and has
 * never offered `pooled`, so its published schema keeps that shape.
 */
export const GET_CONNECTION_STRING_INPUT_SCHEMA = z.strictObject({
  project_id: connectionStringShape.project_id,
  branch_id: connectionStringShape.branch_id,
  compute_id: connectionStringShape.endpoint_id,
  database_name: connectionStringShape.database_name,
  role_name: connectionStringShape.role_name,
});

function hasPathKey(tool: PackageTool, key: string): boolean {
  return tool.metadata.path.includes(`{${key}}`);
}

function generatedProjectScoped(
  toolId: GeneratedToolId,
  tool: PackageTool,
): boolean {
  const overrides: Partial<Record<GeneratedToolId, boolean>> =
    PROJECT_SCOPED_TOOL_OVERRIDES;
  const override = overrides[toolId];
  if (override !== undefined) {
    return override;
  }
  return hasPathKey(tool, 'project_id');
}

const LOG_QUERY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const satisfies ToolAnnotations;

const CREATE_TOOLS = new Set<GeneratedToolId>([
  'projects.create',
  'branches.create',
]);

const DESTRUCTIVE_SEGMENT_PREFIX =
  /^(delete|remove|disable|restore|reset|revoke|suspend|restart|update)/i;

const DESTRUCTIVE_POST_TOOLS = new Set<GeneratedToolId>([
  'branches.finalizeRestore',
  'branches.setDefault',
  'functions.deploy',
  'storage.objects.presign',
  'credentials.rotate',
  // Turns on logical replication for the whole project, which cannot be
  // turned off, and suspends every compute in it.
  'realtime.enable',
  'realtime.rotateSecret',
  'auth.oauthClients.rotateSecret',
]);

function lastSegment(toolId: GeneratedToolId): string {
  const parts = toolId.split('.');
  return parts[parts.length - 1] ?? toolId;
}

function generatedDestructiveHint(
  toolId: GeneratedToolId,
  tool: PackageTool,
): boolean {
  const method = tool.metadata.method;
  if (method === 'GET') return false;
  if (method === 'DELETE' || method === 'PUT' || method === 'PATCH') {
    return true;
  }
  return (
    DESTRUCTIVE_SEGMENT_PREFIX.test(lastSegment(toolId)) ||
    DESTRUCTIVE_POST_TOOLS.has(toolId)
  );
}

function generatedAnnotations(
  toolId: GeneratedToolId,
  tool: PackageTool,
  readOnlySafe: boolean,
): ToolAnnotations {
  if (toolId === 'logs.query') {
    return { title: tool.title, ...LOG_QUERY_ANNOTATIONS };
  }

  if (CREATE_TOOLS.has(toolId)) {
    return {
      title: tool.title,
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: tool.annotations.openWorldHint ?? false,
    };
  }

  return {
    title: tool.title,
    readOnlyHint: tool.annotations.readOnlyHint,
    destructiveHint: generatedDestructiveHint(toolId, tool),
    idempotentHint: tool.annotations.idempotentHint ?? readOnlySafe,
    openWorldHint: tool.annotations.openWorldHint ?? false,
  };
}

// `user.organizations` and `postgres.connectionString` are SDK reads whose
// package annotations leave the destructive and idempotent hints unset.
function customAnnotations(tool: PackageTool): ToolAnnotations {
  const { readOnlyHint, destructiveHint, idempotentHint, openWorldHint } =
    tool.annotations;
  return {
    title: tool.title,
    readOnlyHint,
    destructiveHint: destructiveHint ?? !readOnlyHint,
    idempotentHint: idempotentHint ?? readOnlyHint,
    openWorldHint,
  };
}

/**
 * The OpenAI search and fetch connector contract reads these results at the root
 * of `structuredContent`, so their schema is `data`'s, not `{ data }`.
 */
const UNWRAPPED_RESULT_TOOLS = new Set<ToolId>([
  'resources.search',
  'resources.fetch',
]);

const wrappedDataSchema = z.object({
  properties: z.object({ data: z.looseObject({ type: z.literal('object') }) }),
});

const outputSchema = (toolId: ToolId, tool: PackageTool) => {
  if (tool.outputSchema === undefined) {
    throw new Error(`@neon/tools ${toolId} has no outputSchema`);
  }

  const wrapped = toMcpOutputJsonSchema(tool.outputSchema);

  return UNWRAPPED_RESULT_TOOLS.has(toolId)
    ? wrappedDataSchema.parse(wrapped).properties.data
    : wrapped;
};

function toolDefinition(toolId: ToolId): NeonTool {
  const tool = PACKAGE_TOOLS[toolId];
  if (isCustomToolId(toolId)) {
    return {
      kind: 'custom',
      id: toolId,
      name: tool.id,
      description: tool.description,
      inputSchema:
        toolId === 'postgres.connectionString'
          ? GET_CONNECTION_STRING_INPUT_SCHEMA
          : tool.inputSchema,
      outputSchema: outputSchema(toolId, tool),
      annotations: customAnnotations(tool),
      readOnlySafe: tool.metadata.readOnlySafe,
      returnsOnlySecrets: tool.metadata.returnsOnlySecrets,
      secretOutputFields: tool.metadata.secretOutputFields,
      ...CUSTOM_TOOL_GRANTS[toolId],
    };
  }
  const { readOnlySafe, returnsOnlySecrets, secretOutputFields } =
    tool.metadata;
  return {
    kind: 'generated',
    id: toolId,
    name: tool.id,
    scope: GENERATED_TOOL_SCOPES[toolId],
    description: tool.description,
    inputSchema: LOG_INPUT_SCHEMAS[toolId] ?? tool.inputSchema,
    outputSchema: outputSchema(toolId, tool),
    readOnlySafe,
    returnsOnlySecrets,
    secretOutputFields,
    projectScoped: generatedProjectScoped(toolId, tool),
    annotations: generatedAnnotations(toolId, tool, readOnlySafe),
  };
}

export const NEON_TOOLS: NeonTool[] = TOOL_IDS.map(toolDefinition);
