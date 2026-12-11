import { Option, Predicate, Schema } from 'effect';
import { inspectZipBytes } from './zip-inspector';
import type { ZipInspection } from './zip-inspector';

export const DeployFunctionRequest = Schema.Struct({
  config: Schema.optional(Schema.Unknown),
  environment: Schema.optional(Schema.Unknown),
  runtime: Schema.optional(Schema.Unknown),
  zip: Schema.optional(Schema.Unknown),
});

export type DeployFunctionRequest = typeof DeployFunctionRequest.Type;

export type DeployZipStatus = 'none' | 'empty' | ZipInspection;

export type DeployZipBytesBucket =
  | 'none'
  | 'lt_4kb'
  | '4kb_64kb'
  | '64kb_1mb'
  | 'gt_1mb';

export type DeployFunctionAnalytics = {
  readonly deployFields: string;
  readonly deployZipStatus: DeployZipStatus;
  readonly deployZipBytesBucket: DeployZipBytesBucket;
};

export type DeployFunctionSpanAttributes = {
  readonly 'neon.deploy.fields': string;
  readonly 'neon.deploy.zip_status': DeployZipStatus;
  readonly 'neon.deploy.zip_bytes_bucket': DeployZipBytesBucket;
};

const TRACKED_FIELDS = ['config', 'environment', 'runtime', 'zip'] as const;

const EMPTY_ANALYTICS: DeployFunctionAnalytics = {
  deployFields: 'none',
  deployZipStatus: 'none',
  deployZipBytesBucket: 'none',
};

const FOUR_KB = 4 * 1024;
const SIXTY_FOUR_KB = 64 * 1024;
const ONE_MB = 1024 * 1024;

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

const bucketBytes = (byteLength: number): DeployZipBytesBucket => {
  if (byteLength < FOUR_KB) {
    return 'lt_4kb';
  }

  if (byteLength < SIXTY_FOUR_KB) {
    return '4kb_64kb';
  }

  if (byteLength < ONE_MB) {
    return '64kb_1mb';
  }

  return 'gt_1mb';
};

const decodeStrictBase64 = (raw: string): Uint8Array | null => {
  const compact = raw.replaceAll(/\s+/gu, '');

  if (compact.length === 0) {
    return new Uint8Array(0);
  }

  if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    return null;
  }

  return Buffer.from(compact, 'base64');
};

const presentDeployFields = (request: DeployFunctionRequest): string => {
  const fields = TRACKED_FIELDS.filter((field) => request[field] !== undefined);

  return fields.length === 0 ? 'none' : fields.join(',');
};

const classifyZip = (
  request: DeployFunctionRequest,
): Pick<
  DeployFunctionAnalytics,
  'deployZipStatus' | 'deployZipBytesBucket'
> => {
  const { zip } = request;

  if (zip === undefined) {
    return { deployZipStatus: 'none', deployZipBytesBucket: 'none' };
  }

  if (!Predicate.isString(zip)) {
    return { deployZipStatus: 'invalid_zip', deployZipBytesBucket: 'none' };
  }

  const decoded = decodeStrictBase64(zip);

  if (decoded === null) {
    return { deployZipStatus: 'invalid_zip', deployZipBytesBucket: 'none' };
  }

  if (decoded.byteLength === 0) {
    return { deployZipStatus: 'empty', deployZipBytesBucket: 'none' };
  }

  return {
    deployZipStatus: inspectZipBytes(decoded),
    deployZipBytesBucket: bucketBytes(decoded.byteLength),
  };
};

export const classifyDeployFunctionArgs = (
  request: Option.Option<DeployFunctionRequest>,
): DeployFunctionAnalytics =>
  Option.match(request, {
    onNone: () => EMPTY_ANALYTICS,
    onSome: (decoded) => ({
      deployFields: presentDeployFields(decoded),
      ...classifyZip(decoded),
    }),
  });

export const deployFunctionSpanAttributes = (
  analytics: DeployFunctionAnalytics,
): DeployFunctionSpanAttributes => ({
  'neon.deploy.fields': analytics.deployFields,
  'neon.deploy.zip_status': analytics.deployZipStatus,
  'neon.deploy.zip_bytes_bucket': analytics.deployZipBytesBucket,
});
