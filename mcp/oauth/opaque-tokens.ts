import { randomBytes } from 'node:crypto';

// The prefix lets the bearer path tell an opaque token from a Neon API key
// without asking the Neon API, which has never seen one.
const OPAQUE_TOKEN_PREFIX = 'nmcp_';
const ACCESS_TOKEN_PREFIX = `${OPAQUE_TOKEN_PREFIX}at_`;
const REFRESH_TOKEN_PREFIX = `${OPAQUE_TOKEN_PREFIX}rt_`;
const TOKEN_BYTES = 32;

const opaqueToken = (prefix: string) =>
  `${prefix}${randomBytes(TOKEN_BYTES).toString('base64url')}`;

export const mintOpaqueAccessToken = (): string =>
  opaqueToken(ACCESS_TOKEN_PREFIX);

export const mintOpaqueRefreshToken = (): string =>
  opaqueToken(REFRESH_TOKEN_PREFIX);

export const isOpaqueToken = (bearer: string): boolean =>
  bearer.startsWith(OPAQUE_TOKEN_PREFIX);
