import { CLIENT_INFO_META_KEY } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { Option, Schema } from 'effect';

const SKILL_URI_METHODS = [
  'skills/get',
  'resources/read',
  'resources/directory/read',
] as const;

type SkillUriMethod = (typeof SKILL_URI_METHODS)[number];

/** The `skill_request` properties that say what one request asked for. */
type SkillRequest = {
  readonly skillMethod: 'skills/list' | SkillUriMethod;
  readonly skill: string;
  readonly skillPath: string;
};

const RequestBody = Schema.Struct({
  params: Schema.optional(
    Schema.Struct({
      uri: Schema.optional(Schema.String),
      _meta: Schema.optional(
        Schema.Struct({
          [CLIENT_INFO_META_KEY]: Schema.optional(
            Schema.Struct({ name: Schema.String }),
          ),
        }),
      ),
    }),
  ),
});

const decodeBody = Schema.decodeUnknownOption(RequestBody);

const isSkillUriMethod = (method: string): method is SkillUriMethod =>
  SKILL_URI_METHODS.some((known) => known === method);

const UNKNOWN = { skill: 'unknown', skillPath: 'unknown' } as const;

/** `uri`'s path inside the skill whose folder is `root`, `.` for the folder. */
const pathIn = (root: string, uri: string): string =>
  uri === root ? '.' : uri.slice(root.length + 1);

/**
 * Where `uri` falls in the catalog. Both values come from the catalog, never
 * from the URI the client wrote, so a URI the catalog doesn't hold is
 * `unknown`. The URI is normalized first, as the SDK does before it serves
 * one, so `skill://neon/./SKILL.md` is the `SKILL.md` it reads.
 */
const locate = (
  entries: SkillCatalog['entries'],
  requested: string,
): Pick<SkillRequest, 'skill' | 'skillPath'> => {
  if (!URL.canParse(requested)) {
    return UNKNOWN;
  }

  const uri = new URL(requested).href;

  const entry = entries.find(({ uri: skillUri }) => {
    const root = skillUri.slice(0, -'/SKILL.md'.length);

    return uri === root || uri.startsWith(`${root}/`);
  });

  if (entry === undefined) {
    return UNKNOWN;
  }

  const root = entry.uri.slice(0, -'/SKILL.md'.length);

  const files =
    entry.resources === 'dynamic'
      ? []
      : entry.resources.map((file) => file.uri);

  const held =
    uri === root ||
    files.some((file) => file === uri || file.startsWith(`${uri}/`));

  return {
    skill: entry.frontmatter.name,
    skillPath: held ? pathIn(root, uri) : 'unknown',
  };
};

/**
 * The skill one JSON-RPC request asks for, and the client name its body
 * carries, or `undefined` for a request that reads no skill: any other
 * method, or a `resources/read` outside `skill://`.
 */
export const skillRequest = (
  entries: SkillCatalog['entries'],
  {
    method,
    parameters,
  }: { readonly method: string; readonly parameters?: unknown },
):
  | { readonly request: SkillRequest; readonly clientName?: string }
  | undefined => {
  const params = Option.getOrUndefined(decodeBody(parameters))?.params;
  const clientName = params?._meta?.[CLIENT_INFO_META_KEY]?.name;

  if (method === 'skills/list') {
    return {
      request: { skillMethod: method, skill: 'none', skillPath: 'none' },
      clientName,
    };
  }

  if (!isSkillUriMethod(method)) {
    return undefined;
  }

  const uri = params?.uri;

  if (method === 'resources/read' && uri?.startsWith('skill://') !== true) {
    return undefined;
  }

  const location = uri === undefined ? UNKNOWN : locate(entries, uri);

  return { request: { skillMethod: method, ...location }, clientName };
};
