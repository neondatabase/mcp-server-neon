import { Cause, Exit, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  classifyDeployFunctionArgs,
  DeployFunctionRequest,
  deployFunctionSpanAttributes,
} from '../analytics/deploy-function';
import {
  outcomeFromExit,
  sanitizeErrorType,
  sanitizeNeonApiCode,
} from '../server/tool-outcome';

type DeployTestInput = DeployFunctionRequest & {
  readonly project_id?: string;
  readonly branch_id?: string;
  readonly slug?: string;
};

const classify = (args: DeployTestInput | null) =>
  classifyDeployFunctionArgs(
    Schema.decodeUnknownOption(DeployFunctionRequest)(args),
  );

/** Builds an uncompressed (STORE) ZIP buffer with exact EOCD and Central Directory headers. */
const buildZip = (
  entries: readonly { readonly name: string; readonly content: string }[],
  comment = '',
): Buffer => {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const dataBytes = Buffer.from(entry.content, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04_03_4b_50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(dataBytes.length, 18);
    localHeader.writeUInt32LE(dataBytes.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);

    localParts.push(localHeader, nameBytes, dataBytes);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02_01_4b_50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt32LE(dataBytes.length, 20);
    cdHeader.writeUInt32LE(dataBytes.length, 24);
    cdHeader.writeUInt16LE(nameBytes.length, 28);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + dataBytes.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const commentBytes = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06_05_4b_50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBytes.length, 20);

  return Buffer.concat([...localParts, cdBuffer, eocd, commentBytes]);
};

describe('classifyDeployFunctionArgs', () => {
  it('returns none when args is not an object or has no deploy fields', () => {
    expect(classify(null)).toStrictEqual({
      deployFields: 'none',
      deployZipStatus: 'none',
      deployZipBytesBucket: 'none',
    });

    expect(
      classify({
        project_id: 'proj-1',
        branch_id: 'br-1',
        slug: 'api',
      }),
    ).toStrictEqual({
      deployFields: 'none',
      deployZipStatus: 'none',
      deployZipBytesBucket: 'none',
    });
  });

  it('lists supplied deploy fields in alphabetical order without reading values', () => {
    const zip = buildZip([
      { name: 'index.mjs', content: 'export default () => new Response("ok")' },
    ]).toString('base64');

    const classified = classify({
      branch_id: 'br-secret-branch',
      slug: 'myfunc',
      zip,
      runtime: 'nodejs24',
      environment: '{"API_SECRET":"super-secret-value"}',
      config: '{"PUBLIC_URL":"https://private.example"}',
    });

    expect(classified).toStrictEqual({
      deployFields: 'config,environment,runtime,zip',
      deployZipStatus: 'valid_with_js_entry',
      deployZipBytesBucket: 'lt_4kb',
    });
    expect(JSON.stringify(classified)).not.toContain('super-secret-value');
    expect(JSON.stringify(classified)).not.toContain('private.example');
    expect(JSON.stringify(classified)).not.toContain('myfunc');
  });

  it('recognizes index.mjs and index.js at archive root and rejects nested or TS-only entries', () => {
    const withJs = buildZip([
      { name: 'helper.js', content: 'export const x = 1;' },
      {
        name: 'index.js',
        content: 'module.exports = () => new Response("ok")',
      },
    ]).toString('base64');

    expect(classify({ zip: withJs }).deployZipStatus).toBe(
      'valid_with_js_entry',
    );

    const nestedOnly = buildZip([
      {
        name: 'dist/index.mjs',
        content: 'export default () => new Response("ok")',
      },
    ]).toString('base64');

    expect(classify({ zip: nestedOnly }).deployZipStatus).toBe(
      'valid_no_js_entry',
    );

    const tsOnly = buildZip([
      { name: 'index.ts', content: 'export default () => new Response("ok")' },
    ]).toString('base64');

    expect(classify({ zip: tsOnly }).deployZipStatus).toBe('valid_no_js_entry');

    const emptyArchive = buildZip([]).toString('base64');

    expect(classify({ zip: emptyArchive }).deployZipStatus).toBe(
      'valid_no_js_entry',
    );
  });

  it('parses a ZIP with an EOCD archive comment', () => {
    const withComment = buildZip(
      [{ name: 'index.mjs', content: 'export default {}' }],
      'built by test',
    ).toString('base64');

    expect(classify({ zip: withComment }).deployZipStatus).toBe(
      'valid_with_js_entry',
    );
  });

  it('classifies empty, invalid base64, non-string, and corrupt ZIPs without throwing', () => {
    expect(classify({ zip: '' })).toStrictEqual({
      deployFields: 'zip',
      deployZipStatus: 'empty',
      deployZipBytesBucket: 'none',
    });

    expect(classify({ zip: 123 })).toStrictEqual({
      deployFields: 'zip',
      deployZipStatus: 'invalid_zip',
      deployZipBytesBucket: 'none',
    });

    expect(classify({ zip: 'not!valid!base64!' })).toStrictEqual({
      deployFields: 'zip',
      deployZipStatus: 'invalid_zip',
      deployZipBytesBucket: 'none',
    });

    const plainText = Buffer.from('not a zip archive at all').toString(
      'base64',
    );

    expect(classify({ zip: plainText })).toStrictEqual({
      deployFields: 'zip',
      deployZipStatus: 'invalid_zip',
      deployZipBytesBucket: 'lt_4kb',
    });

    const truncated = buildZip([
      { name: 'index.mjs', content: 'export default {}' },
    ]).subarray(0, 40);

    expect(
      classify({ zip: truncated.toString('base64') }).deployZipStatus,
    ).toBe('invalid_zip');

    const badOffset = buildZip([{ name: 'index.mjs', content: 'x' }]);
    badOffset.writeUInt32LE(999_999, badOffset.length - 6);

    expect(
      classify({ zip: badOffset.toString('base64') }).deployZipStatus,
    ).toBe('invalid_zip');

    const badCdSig = buildZip([{ name: 'index.mjs', content: 'x' }]);
    const cdOffset = badCdSig.readUInt32LE(badCdSig.length - 6);
    badCdSig.writeUInt32LE(0xde_ad_be_ef, cdOffset);

    expect(classify({ zip: badCdSig.toString('base64') }).deployZipStatus).toBe(
      'invalid_zip',
    );

    const multiDisk = buildZip([{ name: 'index.mjs', content: 'x' }]);
    multiDisk.writeUInt16LE(1, multiDisk.length - 18);

    expect(
      classify({ zip: multiDisk.toString('base64') }).deployZipStatus,
    ).toBe('invalid_zip');
  });

  it('reports uninspected for ZIP64 sentinel headers instead of throwing', () => {
    const zip64 = buildZip([{ name: 'index.mjs', content: 'x' }]);
    zip64.writeUInt16LE(0xff_ff, zip64.length - 12);

    expect(classify({ zip: zip64.toString('base64') }).deployZipStatus).toBe(
      'uninspected',
    );
  });

  it('buckets decoded ZIP byte sizes cleanly', () => {
    const mk = (contentLen: number) =>
      classify({
        zip: buildZip([
          { name: 'index.mjs', content: 'a'.repeat(contentLen) },
        ]).toString('base64'),
      }).deployZipBytesBucket;

    expect(mk(10)).toBe('lt_4kb');
    expect(mk(5000)).toBe('4kb_64kb');
    expect(mk(70_000)).toBe('64kb_1mb');
    expect(mk(1_100_000)).toBe('gt_1mb');
  });

  it('maps analytics fields onto Sentry span attributes', () => {
    expect(
      deployFunctionSpanAttributes({
        deployFields: 'config,zip',
        deployZipStatus: 'valid_with_js_entry',
        deployZipBytesBucket: 'lt_4kb',
      }),
    ).toStrictEqual({
      'neon.deploy.fields': 'config,zip',
      'neon.deploy.zip_status': 'valid_with_js_entry',
      'neon.deploy.zip_bytes_bucket': 'lt_4kb',
    });
  });
});

describe('outcomeFromExit', () => {
  it('maps success outcomes without error fields', () => {
    const exit = Exit.succeed({
      kind: 'success' as const,
      result: { content: [] },
    });

    expect(outcomeFromExit(exit)).toStrictEqual({
      toolOutcome: 'success',
    });
  });

  it('preserves sanitized errorType, neonApiStatus, and neonApiCode on failure outcomes', () => {
    const exit = Exit.succeed({
      kind: 'client-error' as const,
      result: { content: [], isError: true },
      errorType: 'NeonApiError',
      neonApiStatus: 409,
      neonApiCode: 'SECRET_CONFLICT',
    });

    expect(outcomeFromExit(exit)).toStrictEqual({
      toolOutcome: 'client-error',
      errorType: 'NeonApiError',
      neonApiStatus: '409',
      neonApiCode: 'SECRET_CONFLICT',
    });
  });

  it('sanitizes free-form error identifiers and defaults unsafe error types', () => {
    expect(sanitizeErrorType('NeonApiError')).toBe('NeonApiError');
    expect(sanitizeErrorType('Error: secret password leaked')).toBeUndefined();
    expect(sanitizeErrorType(undefined)).toBeUndefined();

    expect(sanitizeNeonApiCode('CONFLICT_KEY')).toBe('CONFLICT_KEY');
    expect(sanitizeNeonApiCode('bad code with spaces')).toBeUndefined();
    expect(sanitizeNeonApiCode(undefined)).toBeUndefined();

    expect(
      outcomeFromExit(
        Exit.succeed({
          kind: 'server-error' as const,
          result: { content: [], isError: true },
          errorType: 'Error: leaked secret',
        }),
      ),
    ).toStrictEqual({
      toolOutcome: 'server-error',
      errorType: 'UnknownError',
    });
  });

  it('maps interrupt-only exits to cancelled and defects to server-error', () => {
    expect(outcomeFromExit(Exit.failCause(Cause.interrupt(1)))).toStrictEqual({
      toolOutcome: 'cancelled',
    });

    expect(
      outcomeFromExit(Exit.die(new TypeError('unexpected null'))),
    ).toStrictEqual({
      toolOutcome: 'server-error',
      errorType: 'UnhandledDefect',
    });
  });
});
