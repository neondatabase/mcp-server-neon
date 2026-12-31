import { SCOPE_CATEGORIES } from '../../mcp/utils/grant-context';
import { SERVER_INFO } from '../server-metadata';
import { getInstallTargets } from './install-targets';
import { API_KEY_URL, LIST_TOOLS_URL, MCP_URL } from './links';
import { TOOL_COUNT } from './tools';

/** One part of the page, in its own words; the page and its Markdown copy each add the body. */
type Part = {
  id: string;
  /** The part's name in the single column's part strip. */
  nav: string;
  title: string;
  description: string;
};

type InstallTab = {
  id: string;
  label: string;
  body: string;
};

const fence = (language: string, code: string): string =>
  `\`\`\`${language}\n${code}\n\`\`\``;

/** Indents a block under the item of a numbered list, so it belongs to that step. */
const inStep = (block: string): string => block.replaceAll(/^/gmu, '   ');

const install = getInstallTargets(MCP_URL);

const CURSOR_MANUAL =
  'Settings → MCP → Add server, then paste the MCP server URL.';

const VSCODE_MANUAL =
  'run **Chat: Open Customizations**, select **MCP Servers** → **Add Server**, choose **HTTP**, paste the MCP server URL, and enter `neon` as the server ID.';

const deeplink = (client: string, href: string, manual: string): string =>
  `Add this server to ${client} in one click:\n\n[Open in ${client}](${href})\n\nOr add it manually: ${manual}`;

/** The cover's lead: the server's own description (server.json), then what an agent does with it. */
export const HERO_LEAD = [
  SERVER_INFO.description,
  'Create branches, run SQL, and tune queries from your AI agent.',
]
  .filter(Boolean)
  .join(' ');

export const INSTALL_PART = {
  id: 'install',
  nav: 'Install',
  title: 'Installation guide',
  description:
    'Choose your MCP client. It opens a browser window where you authorize access to your Neon account.',
} as const satisfies Part;

export const INSTALL_TABS: readonly InstallTab[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    body: [
      '1. Run this command in your terminal:',
      inStep(fence('bash', install.claudeCode)),
      '2. Then start Claude Code, run `/mcp`, select `neon`, and authenticate.',
    ].join('\n\n'),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    body: deeplink('Cursor', install.cursor, CURSOR_MANUAL),
  },
  {
    id: 'vscode',
    label: 'VS Code',
    body: deeplink('VS Code', install.vscode, VSCODE_MANUAL),
  },
  {
    id: 'vscode-insiders',
    label: 'VS Code Insiders',
    body: deeplink('VS Code Insiders', install.vscodeInsiders, VSCODE_MANUAL),
  },
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    body: install.chatgptSteps
      .map(
        ([heading, instruction], index) =>
          `${index + 1}. **${heading}:** ${instruction}`,
      )
      .join('\n'),
  },
  {
    id: 'other',
    label: 'Other clients',
    body: [
      'Add the server to every agent and editor detected in your workspace:',
      fence('bash', install.addMcp),
      "Or add this entry to your client's MCP configuration:",
      fence('json', install.config),
      'Clients that only support stdio can bridge the endpoint:',
      fence('bash', install.mcpRemote),
    ].join('\n\n'),
  },
];

type AccessParam = {
  param: string;
  effect: string;
  /** The values the parameter takes, listed after the effect; most take any value. */
  values: readonly string[];
};

export const ACCESS_PARAMS: readonly AccessParam[] = [
  {
    param: 'readonly=true',
    effect: 'Publishes only read-only tools.',
    values: [],
  },
  {
    param: 'projectId=<id>',
    effect: 'Limits the connection to one Neon project.',
    values: [],
  },
  {
    param: 'roleName=<name>',
    effect: 'Runs SQL as this Postgres login instead of the database owner.',
    values: [],
  },
  {
    param: 'category=<name>',
    effect: 'Repeat to publish only those tool categories',
    values: SCOPE_CATEGORIES,
  },
];

/** A parameter's effect as one sentence, its values (each set by `value`) after a colon. */
export const paramEffect = (
  { effect, values }: AccessParam,
  value: (name: string) => string,
): string =>
  values.length === 0
    ? effect
    : `${effect}: ${values.map((name) => value(name)).join(', ')}.`;

export const ACCESS_NOTES = [
  'Use only the documentation tools, with no account or sign-in:',
  fence('text', `${MCP_URL}?category=docs`),
  `Preview the tools a URL publishes at <${LIST_TOOLS_URL}> with the same query parameters.`,
].join('\n\n');

const API_KEY_PART = {
  id: 'api-key',
  nav: 'API key',
  title: 'Connect with a Neon API key',
  description: 'For remote agents and clients without OAuth.',
} as const satisfies Part;

export const API_KEY_BODY = `[Create an API key](${API_KEY_URL}) in the Neon Console and send it as a bearer token:\n\n${fence('bash', install.addMcpWithApiKey)}`;

const READ_ONLY_PART = {
  id: 'read-only',
  nav: 'Read only',
  title: 'Read-only setup',
  description:
    'Read-only mode limits MCP tools and runs SQL in a read-only transaction. Pin a restricted Postgres login to limit which data SQL can read.',
} as const satisfies Part;

const readerUrl = `${MCP_URL}?readonly=true&projectId=example-project&roleName=app_reader&category=querying`;

export const CHOOSE_READER = [
  '**Reuse an approved reader** if one exists. Check its grants on each branch you plan to query, including inherited and `PUBLIC` privileges. Exclude owners, members of `neon_superuser` and roles with write access or access to unintended data. Without a pin, SQL defaults to the database owner.',
  'MCP accepts login names up to 63 characters long. The first character must be an ASCII letter or underscore. The rest can be ASCII letters, digits, underscores or `$`. If your login has an unsupported name like `app-reader`, choose or request a restricted login such as `app_reader`.',
].join('\n\n');

export const CREATE_READER_TITLE = 'Create a reader if you need one';

export const CREATE_READER = [
  'An authorized owner can do this once. In each chosen schema, `read_only` grants `SELECT` on all existing tables the database owner can grant access to and future tables the owner creates. If you need fewer tables, ask the owner for a narrower role instead.',
  'Use a separate setup connection. Select **One project**, only **Branches** and **Querying**, **No secrets** and **Read and write**. Leave **Postgres role** empty. After reviewing and approving that access, give the setup agent this request:',
  fence(
    'text',
    `Confirm the project ID, branch ID, database, schemas and login name with me. Require a name matching ^[A-Za-z_][A-Za-z0-9_$]{0,62}$ so MCP can pin it. Check list_postgres_roles first. Stop on any error or name conflict. Never change an existing role.

Show me the proposed create_postgres_role call with project_id, branch_id, name, access: "read_only", database_name and schemas. Wait for my explicit approval before creating it. Omitting access creates an admin.

Use run_sql with role_name, branch_id and database_name to check session_user and effective privileges from the catalogs. Stop if reads are missing, writes are allowed or access is unclear. Return only the branch ID, database name and this URL with my project ID and login:
${readerUrl}`,
  ),
  'Disconnect the setup server before giving the agent the reader connection. The role pin applies to SQL only.',
].join('\n\n');

export const CONNECT_READER = [
  '**Authorize the reader.** Add a separate server in your client. Use the URL from setup or replace `example-project` and `app_reader` below. Start a fresh OAuth sign-in. Editing a URL alone can leave a broader token in place.',
  fence('text', readerUrl),
  'Check the client, redirect, project ID, exact **Postgres role**, **Querying** only and **Read only**. If the form is editable, select **One project**, enter the ID and role, then clear all **Tool categories** and select **Querying**. Select **Read only**. Choose **Approve** only if the details match. Otherwise cancel.',
  '**Verify the connection.** The URL pins the project and SQL role. Pass `branch_id` and `database_name` on each `run_sql` call. Omit `role_name` to test the pin. Replace `public` and `public.orders` with your schema and a table the reader should see:',
  fence(
    'sql',
    `SELECT session_user, current_database(),
  current_setting('transaction_read_only') AS read_only,
  has_schema_privilege('public', 'USAGE') AS can_use,
  has_table_privilege('public.orders', 'SELECT') AS can_read,
  has_any_column_privilege('public.orders', 'INSERT, UPDATE')
    OR has_table_privilege('public.orders',
      'DELETE, TRUNCATE') AS can_write;`,
  ),
  'Expect the chosen login and database, `on`, `true`, `true`, `false`. This checks one table. If a check fails, stop and have the owner review the role. Reuse the verified connection for later queries.',
].join('\n\n');

const ACCESS_PART = {
  id: 'access',
  nav: 'Limit access',
  title: 'Limit access',
  description: 'Add query parameters to the MCP server URL.',
} as const satisfies Part;

const TOOLS_PART = {
  id: 'tools',
  nav: 'Tools',
  title: `Tools (${TOOL_COUNT})`,
  description:
    'Every tool the server can publish, by category. Your grant decides which ones a connection sees.',
} as const satisfies Part;

/** The parts in page order. */
export const PARTS = [
  INSTALL_PART,
  READ_ONLY_PART,
  API_KEY_PART,
  ACCESS_PART,
  TOOLS_PART,
];

export type PartId = (typeof PARTS)[number]['id'];
