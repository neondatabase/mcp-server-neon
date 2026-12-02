import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { VersionNegotiationOptions } from '@modelcontextprotocol/client';

type RouteClientInput = {
  readonly post: (request: Request) => Promise<Response>;
  readonly versionNegotiation: VersionNegotiationOptions;
  /** Appended to `/api/mcp`, such as `?category=docs`. */
  readonly queryString: string;
  readonly headers: Record<string, string>;
};

/** Runs `run` with an SDK client connected to the route's `POST` handler. */
export const withRouteClient = async <T>(
  input: RouteClientInput,
  run: (client: Client) => Promise<T>,
): Promise<T> => {
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://localhost/api/mcp${input.queryString}`),
    {
      requestInit: { headers: input.headers },
      fetch: async (url, init) => input.post(new Request(url, init)),
    },
  );

  const client = new Client(
    { name: 'route-test-client', version: '1.0.0' },
    { versionNegotiation: input.versionNegotiation },
  );

  await client.connect(transport);

  try {
    return await run(client);
  } finally {
    await client.close();
  }
};
