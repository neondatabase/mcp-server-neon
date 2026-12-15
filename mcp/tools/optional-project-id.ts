import { z } from 'zod';
import type { NeonTool } from './tool-definition';

// Hosts may cache this schema and its instructions independently of the grant.
const PROJECT_ID_GUIDANCE =
  'Required for an unscoped connection. May be omitted when the connection is ' +
  'scoped to one project; if provided, it must match that project.';

const withProjectIdGuidance = (description: string | undefined): string => {
  const base = description?.trim();

  if (base === undefined || base === '') {
    return PROJECT_ID_GUIDANCE;
  }

  return `${/[.!?]$/u.test(base) ? base : `${base}.`} ${PROJECT_ID_GUIDANCE}`;
};

// Effect caches descriptors by tool identity and the SDK caches validators by schema.
const publishedTools = new WeakMap<NeonTool, NeonTool>();

/** `tool` with `project_id` optional on the wire, or null when it has none. */
export const optionalProjectIdSchema = (tool: NeonTool): NeonTool | null => {
  const cached = publishedTools.get(tool);

  if (cached !== undefined) {
    return cached;
  }

  const schema = tool.inputSchema;

  if (!tool.projectScoped || !(schema instanceof z.ZodObject)) {
    return null;
  }

  const projectIdSchema: unknown = schema.shape.project_id;

  if (!(projectIdSchema instanceof z.ZodType)) {
    return null;
  }

  const inputSchema = z.strictObject({
    ...schema.shape,
    project_id: z
      .optional(projectIdSchema)
      .describe(
        withProjectIdGuidance(
          z.globalRegistry.get(projectIdSchema)?.description,
        ),
      ),
  });

  const published = { ...tool, inputSchema };

  publishedTools.set(tool, published);

  return published;
};
