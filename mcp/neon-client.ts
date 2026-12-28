import { setTimeout as delay } from 'node:timers/promises';
import {
  createNeonClient as createSdkClient,
  raw,
  type AuthDetailsResponse,
  type ListProjectsData,
} from '@neon/sdk';
import { NEON_API_HOST } from './constants';
import pkg from '../package.json';

export type { AuthDetailsResponse };

type ListProjectsParams = NonNullable<ListProjectsData['query']>;

type ApiResponse<T> = {
  data: T;
  status: number;
  statusText: string;
};

type ConnectionUriParams = {
  projectId: string;
  branch_id?: string;
  endpoint_id?: string;
  database_name?: string;
  role_name?: string;
};

function success<T>(data: T, status = 200): ApiResponse<T> {
  return {
    data,
    status,
    statusText: 'OK',
  };
}

const USER_AGENT = `mcp-server-neon/${pkg.version}`;

/**
 * The Neon control plane attributes each request to a caller by its user agent,
 * which is what makes MCP traffic separable from direct API traffic in Segment.
 * `@neon/sdk` sends no user agent and its config exposes no way to set a header,
 * so identifying ourselves means wrapping `fetch`.
 */
const asMcpServer = (...[input, init]: Parameters<typeof fetch>) => {
  // The SDK calls this as `fetch(request)` with auth and content headers already
  // on the Request, so the header has to be added to that request rather than
  // supplied alongside it — passing an `init.headers` would replace them all.
  const request = new Request(input, init);
  request.headers.set('User-Agent', USER_AGENT);

  // A copied Request follows its source's signal only through a weak
  // reference (nodejs/undici#4068, fixed in undici 8.12.4), so once `request`
  // is garbage collected a timeout or cancellation never reaches the fetch.
  // A Request input's signal holds only while the caller keeps that Request
  // referenced, as @neon/sdk does until the response arrives.
  const signal =
    init?.signal === undefined && input instanceof Request
      ? input.signal
      : init?.signal;

  return { request, signal };
};

export const fetchAsMcpServer: typeof fetch = (input, init) => {
  const { request, signal } = asMcpServer(input, init);

  return fetch(request, { signal });
};

const REJECTED_TOKEN_DELAY_MS = 1000;

/**
 * `fetchAsMcpServer` for tool calls, whose token was accepted when the call
 * started. The Neon API sometimes answers 401 to an OAuth token it accepts
 * again a second later, so a rejected request is sent once more. The Neon API
 * did not act on a request it answered 401, so this is safe for writes too.
 */
export const fetchForTools: typeof fetch = async (input, init) => {
  const { request, signal } = asMcpServer(input, init);
  const again = request.clone();
  const response = await fetch(request, { signal });

  if (response.status !== 401 || !request.headers.has('Authorization')) {
    return response;
  }

  await response.body?.cancel();
  await delay(REJECTED_TOKEN_DELAY_MS, undefined, {
    signal: signal ?? undefined,
  });

  return fetch(again, { signal });
};

/**
 * Promise wrappers for the OAuth callback's account resolution and the live
 * suites' setup and cleanup. Tools call the API through `@neon/tools`; the
 * transport's account and org lookups go through `NeonAccounts`.
 */
export function createNeonClient(apiKey: string) {
  const neon = createSdkClient({
    apiKey,
    baseUrl: NEON_API_HOST,
    throwOnError: true,
    fetch: fetchAsMcpServer,
  });

  return {
    async deleteProject(projectId: string) {
      const data = await neon.projects.delete({ projectId });
      return success(data);
    },

    async getProject(projectId: string) {
      const project = await neon.projects.get({ projectId });
      return success({ project });
    },

    async listProjects(params: ListProjectsParams = {}) {
      const { cursor, ...query } = params;
      const page = await neon.projects.list(query).page(cursor);
      return success({
        projects: page.items,
        pagination: { cursor: page.cursor },
      });
    },

    async listProjectBranches({
      projectId,
      cursor,
    }: {
      projectId: string;
      cursor?: string;
    }) {
      const page = await neon.branches.list({ projectId }).page(cursor);
      return success({
        branches: page.items,
        pagination: { cursor: page.cursor },
      });
    },

    async listProjectBranchDatabases(projectId: string, branchId: string) {
      const databases = await neon.postgres.databases.list({
        projectId,
        branchId,
      });
      return success({ databases });
    },

    async getConnectionUri(params: ConnectionUriParams) {
      const uri = await neon.postgres.connectionString({
        projectId: params.projectId,
        branchId: params.branch_id,
        endpointId: params.endpoint_id,
        databaseName: params.database_name,
        roleName: params.role_name,
      });
      return success({ uri });
    },

    async getCurrentUserInfo(options?: { signal?: AbortSignal }) {
      return success(await neon.user.me({ signal: options?.signal }));
    },

    async getAuthDetails(options?: { signal?: AbortSignal }) {
      const data = await raw.getAuthDetails({
        client: neon.client,
        throwOnError: true,
        signal: options?.signal,
      });
      return success(data);
    },

    async getOrganization(orgId: string, options?: { signal?: AbortSignal }) {
      const data = await raw.getOrganization({
        client: neon.client,
        path: { org_id: orgId },
        throwOnError: true,
        signal: options?.signal,
      });
      return success(data);
    },
  };
}

export type NeonApiClient = ReturnType<typeof createNeonClient>;
