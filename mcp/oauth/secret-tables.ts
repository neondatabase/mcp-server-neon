import type { AuthorizationCode, Token } from 'oauth2-server';
import type {
  ApiKeyRecord,
  RefreshFailure,
  RefreshResult,
  RefreshToken,
} from './kv-store';
import { secretKeyedTable } from './secret-keyed-table';

const lazily = <A>(build: () => A) => {
  let instance: A | null = null;

  return () => (instance ??= build());
};

export const getTokens = lazily(() =>
  secretKeyedTable<Token>({
    table: 'tokens',
    sealed: true,
    legacyRows: 'move',
  }),
);

export const getRefreshTokens = lazily(() =>
  secretKeyedTable<RefreshToken>({
    table: 'refresh_tokens',
    sealed: true,
    legacyRows: 'move',
  }),
);

export const getAuthorizationCodes = lazily(() =>
  secretKeyedTable<AuthorizationCode>({
    table: 'authorization_codes',
    sealed: true,
    legacyRows: 'move',
  }),
);

export const getRefreshResults = lazily(() =>
  secretKeyedTable<RefreshResult>({
    table: 'refresh_results',
    sealed: true,
    legacyRows: 'move',
  }),
);

export const getRefreshFailures = lazily(() =>
  secretKeyedTable<RefreshFailure>({
    table: 'refresh_failures',
    sealed: false,
    legacyRows: 'drop',
  }),
);

// Older API key rows hold the key in their value; dropping them on read
// removes it from every row that is still used.
export const getApiKeys = lazily(() =>
  secretKeyedTable<ApiKeyRecord>({
    table: 'api_keys',
    sealed: false,
    legacyRows: 'drop',
  }),
);

/** Every table keyed by a bearer secret, by name. */
export const secretKeyedTables = () => ({
  tokens: getTokens(),
  refresh_tokens: getRefreshTokens(),
  authorization_codes: getAuthorizationCodes(),
  refresh_results: getRefreshResults(),
  refresh_failures: getRefreshFailures(),
  api_keys: getApiKeys(),
});
