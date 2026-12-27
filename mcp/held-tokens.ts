/** Finds the token that replaced the one a running call holds, if any. */
type FindReplacement = () => Promise<string | undefined>;

type HeldToken = {
  current: string;
  holders: number;
  readonly findReplacement: FindReplacement;
  finding: Promise<string | undefined> | undefined;
};

// Keyed by the token the running calls started with, so a request is only
// ever sent again for the session whose token it carried.
const heldTokens = new Map<string, HeldToken>();

/**
 * Keeps `token` replaceable while a call that uses it runs. Calls that share a
 * token share its replacement. Returns the release.
 */
export const holdToken = (
  token: string,
  findReplacement: FindReplacement,
): (() => void) => {
  const held = heldTokens.get(token) ?? {
    current: token,
    holders: 0,
    findReplacement,
    finding: undefined,
  };

  held.holders += 1;
  heldTokens.set(token, held);

  return () => {
    held.holders -= 1;

    if (held.holders === 0) {
      heldTokens.delete(token);
    }
  };
};

const findOnce = async (held: HeldToken) => {
  const replacement = await held.findReplacement();

  held.current = replacement ?? held.current;

  return replacement;
};

const replacementOf = async (held: HeldToken, rejected: string) => {
  if (held.current !== rejected) {
    return held.current;
  }

  held.finding ??= findOnce(held).finally(() => {
    held.finding = undefined;
  });

  return held.finding;
};

const setBearer = (request: Request, token: string) => {
  request.headers.set('Authorization', `Bearer ${token}`);
};

const heldTokenOf = (request: Request) =>
  heldTokens.get(
    request.headers.get('Authorization')?.replace(/^Bearer /u, '') ?? '',
  );

type Send = (request: Request) => Promise<Response>;

const sendAs = async (
  token: string,
  request: Request,
  { held, send }: { readonly held: HeldToken; readonly send: Send },
): Promise<Response> => {
  setBearer(request, token);

  const again = request.clone();
  const response = await send(request);

  if (response.status !== 401) {
    return response;
  }

  const replacement = await replacementOf(held, token);

  if (replacement === undefined) {
    return response;
  }

  await response.body?.cancel();

  return sendAs(replacement, again, { held, send });
};

/**
 * Sends a Neon API request. A refresh ends the upstream token a running tool
 * call started with; when the Neon API then answers 401, the request is sent
 * again with the token that replaced it. The Neon API did not act on a
 * request it answered 401, so this is safe for writes too.
 */
export const sendWithHeldToken = async (
  request: Request,
  send: Send,
): Promise<Response> => {
  const held = heldTokenOf(request);

  return held === undefined
    ? send(request)
    : sendAs(held.current, request, { held, send });
};
