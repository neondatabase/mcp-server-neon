import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hashSecret,
  matchesSecretHash,
  seal,
  unseal,
} from '../oauth/secret-keys';

// As long as an upstream access token, past HMAC's 64-byte key block.
const LONG_SECRET = `ory_at_${'a'.repeat(43)}.${'b'.repeat(43)}`;

// What Node's AES-GCM throws when the key or data is wrong.
const AUTH_FAILED = 'Unsupported state or unable to authenticate data';

/** Decrypts a sealed value with `key`, the way someone holding only the database could try. */
const openWith = (key: Buffer, sealed: string) => {
  const bytes = Buffer.from(sealed.slice('v1.'.length), 'base64url');

  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));

  decipher.setAuthTag(bytes.subarray(-16));

  return Buffer.concat([
    decipher.update(bytes.subarray(12, -16)),
    decipher.final(),
  ]).toString('utf8');
};

describe('sealed store values', () => {
  it('open only with the secret they were sealed with', () => {
    const sealed = seal('tokens', LONG_SECRET, '{"accessToken":"x"}');

    expect(unseal('tokens', LONG_SECRET, sealed)).toBe('{"accessToken":"x"}');
    expect(() => unseal('tokens', `${LONG_SECRET}x`, sealed)).toThrow(
      AUTH_FAILED,
    );
    expect(() => unseal('refresh_tokens', LONG_SECRET, sealed)).toThrow(
      AUTH_FAILED,
    );
  });

  it('cannot be opened with a key derived from the stored hash', () => {
    const sealed = seal('tokens', LONG_SECRET, '{"accessToken":"x"}');

    const storedHash = Buffer.from(
      hashSecret(LONG_SECRET).slice('sha256:'.length),
      'hex',
    );

    expect(storedHash).toStrictEqual(
      createHash('sha256').update(LONG_SECRET).digest(),
    );

    for (const key of [
      storedHash,
      createHmac('sha256', storedHash).update('mcpauth/tokens/seal').digest(),
    ]) {
      expect(() => openWith(key, sealed)).toThrow(AUTH_FAILED);
    }
  });
});

describe('stored secret hashes', () => {
  it('match only the secret they were made from', () => {
    const hash = hashSecret('client-secret');

    expect(matchesSecretHash('client-secret', hash)).toBe(true);
    expect(matchesSecretHash('client-secretx', hash)).toBe(false);
  });

  it('throw on a stored value hashSecret did not produce', () => {
    expect(() => matchesSecretHash('client-secret', 'sha256:abc')).toThrow(
      'Stored secret hash has an unknown format',
    );
  });
});
