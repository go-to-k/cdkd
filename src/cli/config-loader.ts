import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../utils/json-parse-failure.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { recordBucketRegion } from '../utils/aws-region-resolver.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { StateError } from '../utils/error-handler.js';
import { missingStateBucketRemedy } from '../utils/missing-state-bucket-remedy.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { s3ClientDefaults } from '../utils/s3-client-defaults.js';

export interface CdkConfig {
  app?: string;
  output?: string;
  context?: Record<string, unknown>;
  requireApproval?: unknown;
  allowChange?: unknown;
  outputsFile?: unknown;
  tags?: unknown;
}

export interface CdkdConfig {
  stateBucket?: string;
}

function loadJsonConfig(filePath: string): CdkConfig | null {
  const logger = getLogger();

  if (!existsSync(filePath)) {
    return null;
  }

  let content: string | undefined;
  try {
    content = readFileSync(filePath, 'utf-8');
    const config = JSON.parse(content) as CdkConfig;
    logger.debug(`Loaded config from ${filePath}`);
    return config;
  } catch (error) {
    // V8's SyntaxError quotes the file, and cdk.json context may hold sensitive values: V8's text
    // goes to debug only.
    if (error instanceof SyntaxError && content !== undefined) {
      logger.debug(safeMsg`${filePath} failed to parse: ${parseFailureDebugDetail(error)}`);
      logger.warn(
        safeMsg`Failed to parse ${filePath}: ${describeJsonParseFailure(error, utf8ByteLength(content))}`
      );
      return null;
    }
    logger.warn(`Failed to parse ${filePath}: ${describeAwsFailure(error).detail}`);
    return null;
  }
}

export function loadCdkJson(cwd?: string): CdkConfig | null {
  const dir = cwd || process.cwd();
  return loadJsonConfig(resolve(dir, 'cdk.json'));
}

export function loadUserCdkJson(): CdkConfig | null {
  return loadJsonConfig(join(homedir(), '.cdk.json'));
}

export function resolveApp(cliApp?: string): string | undefined {
  if (cliApp) return cliApp;

  const envApp = process.env['CDKD_APP'];
  if (envApp) return envApp;

  const cdkJson = loadCdkJson();
  return cdkJson?.app ?? undefined;
}

export type StateBucketSource = 'cli-flag' | 'env' | 'cdk.json' | 'default' | 'default-legacy';

type BucketProbeOutcome = 'ok' | 'access-denied' | 'missing';

export interface ResolvedStateBucket {
  bucket: string;
  source: StateBucketSource;
  probe?: BucketProbeOutcome;
}

/**
 * Only a default-name 'ok' probe skips the backend's HeadBucket; a 403 keeps it so access errors
 * surface before asset publish.
 */
export function stateBucketExistenceConfirmed(resolved: ResolvedStateBucket): boolean {
  if (resolved.source !== 'default' && resolved.source !== 'default-legacy') return false;
  return resolved.probe === 'ok';
}

interface BucketProbeDeps {
  HeadBucketCommand: typeof import('@aws-sdk/client-s3').HeadBucketCommand;
  ListObjectsV2Command: typeof import('@aws-sdk/client-s3').ListObjectsV2Command;
  expectedOwnerParam: (
    client: import('@aws-sdk/client-s3').S3Client
  ) => Promise<{ ExpectedBucketOwner?: string }>;
}

export function resolveCaptureObservedState(cliValue: boolean): boolean {
  if (cliValue === false) return false;
  const cdkJson = loadCdkJson();
  const cdkdContext = cdkJson?.context?.['cdkd'] as Record<string, unknown> | undefined;
  const v = cdkdContext?.['captureObservedState'];
  if (typeof v === 'boolean') return v;
  return true;
}

/**
 * Keep undefined distinct from false: undefined is the default and prints the --update-policy
 * hint; an explicit false is silent.
 */
export function resolveUpdatePolicy(cliValue: boolean | undefined): boolean | undefined {
  if (typeof cliValue === 'boolean') return cliValue;
  const cdkJson = loadCdkJson();
  const cdkdContext = cdkJson?.context?.['cdkd'] as Record<string, unknown> | undefined;
  const v = cdkdContext?.['updatePolicy'];
  if (typeof v === 'boolean') return v;
  return undefined;
}

export function resolveUseCdkBootstrapAssets(cliValue?: boolean): boolean {
  if (cliValue === true) return true;
  const cdkJson = loadCdkJson();
  const cdkdContext = cdkJson?.context?.['cdkd'] as Record<string, unknown> | undefined;
  const v = cdkdContext?.['useCdkBootstrapAssets'];
  return v === true;
}

export function resolveAutoAssetStorage(cliValue?: boolean): boolean {
  if (cliValue === false) return false;
  const cdkJson = loadCdkJson();
  const cdkdContext = cdkJson?.context?.['cdkd'] as Record<string, unknown> | undefined;
  const v = cdkdContext?.['autoAssetStorage'];
  if (typeof v === 'boolean') return v;
  return true;
}

export interface ResolveSkipPrefixOptions {
  prefixUserSuppliedNames?: boolean;
  quiet?: boolean;
}

export function warnDeprecatedNoPrefixCliFlag(argv: readonly string[] = process.argv): void {
  const seen = argv.some(
    (a) =>
      a === '--no-prefix-user-supplied-names' || a.startsWith('--no-prefix-user-supplied-names=')
  );
  if (seen) {
    getLogger().warn(
      '--no-prefix-user-supplied-names is deprecated since v0.94.0 — ' +
        'skipping the prefix is now the default. Remove the flag.'
    );
  }
}

export function resolveSkipPrefix(opts: ResolveSkipPrefixOptions = {}): boolean {
  const logger = getLogger();

  if (opts.prefixUserSuppliedNames === true) {
    return false;
  }

  const envPrefix = process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'];
  if (envPrefix === 'true') {
    return false;
  }

  const cdkJson = loadCdkJson();
  const cdkdContext = cdkJson?.context?.['cdkd'] as Record<string, unknown> | undefined;
  const v = cdkdContext?.['prefixUserSuppliedNames'];
  if (typeof v === 'boolean' && v === true) {
    return false;
  }

  const deprecatedEnv = process.env['CDKD_NO_PREFIX_USER_SUPPLIED_NAMES'];
  if (deprecatedEnv === 'true' && !opts.quiet) {
    logger.warn(
      'CDKD_NO_PREFIX_USER_SUPPLIED_NAMES is deprecated since v0.94.0 — ' +
        'skipping the prefix is now the default. Unset the env var.'
    );
  }
  const deprecatedCdkJson = cdkdContext?.['noPrefixUserSuppliedNames'];
  if (typeof deprecatedCdkJson === 'boolean' && deprecatedCdkJson === true && !opts.quiet) {
    logger.warn(
      'cdk.json context.cdkd.noPrefixUserSuppliedNames is deprecated since v0.94.0 — ' +
        'skipping the prefix is now the default. Remove the entry.'
    );
  }

  return true;
}

export function resolveStateBucket(cliBucket?: string): string | undefined {
  return resolveStateBucketWithSource(cliBucket)?.bucket;
}

export function resolveStateBucketWithSource(cliBucket?: string): ResolvedStateBucket | undefined {
  if (cliBucket) return { bucket: cliBucket, source: 'cli-flag' };

  const envBucket = process.env['CDKD_STATE_BUCKET'];
  if (envBucket) return { bucket: envBucket, source: 'env' };

  const cdkJson = loadCdkJson();
  const cdkdContext = cdkJson?.context?.['cdkd'] as Record<string, unknown> | undefined;
  const bucket = cdkdContext?.['stateBucket'];
  if (typeof bucket === 'string') return { bucket, source: 'cdk.json' };

  return undefined;
}

export function getDefaultStateBucketName(accountId: string): string {
  return `cdkd-state-${accountId}`;
}

export function getLegacyStateBucketName(accountId: string, region: string): string {
  return `cdkd-state-${accountId}-${region}`;
}

/**
 * The bucket name contains the account id: log the resolved name at debug level only. The
 * legacy-bucket warnings are the exception.
 */
export async function resolveStateBucketWithDefault(
  cliBucket: string | undefined,
  region: string,
  legacyFallbackRegion?: string
): Promise<string> {
  return (await resolveStateBucketWithDefaultAndSource(cliBucket, region, legacyFallbackRegion))
    .bucket;
}

export async function resolveStateBucketWithDefaultAndSource(
  cliBucket: string | undefined,
  region: string,
  legacyFallbackRegion?: string
): Promise<ResolvedStateBucket> {
  const syncResult = resolveStateBucketWithSource(cliBucket);
  if (syncResult) return syncResult;

  const logger = getLogger();
  logger.debug('No state bucket specified, resolving default from account...');

  const { GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const { S3Client, HeadBucketCommand, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
  const { getAwsClients } = await import('../utils/aws-clients.js');
  const { expectedOwnerParam, recordResolvedAccountId } =
    await import('../utils/expected-bucket-owner.js');
  const probeDeps: BucketProbeDeps = {
    HeadBucketCommand,
    ListObjectsV2Command,
    expectedOwnerParam,
  };
  const awsClients = getAwsClients();
  const stsClient = awsClients.sts;
  const identity = await stsClient.send(new GetCallerIdentityCommand({}));
  const accountId = identity.Account!;

  await recordResolvedAccountId(stsClient, accountId);

  const newName = getDefaultStateBucketName(accountId);
  let legacyName = getLegacyStateBucketName(accountId, region);
  let legacyRegion = region;

  // Probe with the STS client's own credentials: the bucket name derives from that identity's
  // account.
  const stsCredentials = (stsClient as { config?: { credentials?: unknown } }).config?.credentials;
  const probe = new S3Client({
    ...awsClientDefaults(),
    ...s3ClientDefaults(),
    region: 'us-east-1',
    ...(typeof stsCredentials === 'function' && { credentials: stsCredentials as never }),
  });
  try {
    const fallbackRegion =
      legacyFallbackRegion !== undefined && legacyFallbackRegion !== region
        ? legacyFallbackRegion
        : undefined;
    const fallbackName =
      fallbackRegion === undefined
        ? undefined
        : getLegacyStateBucketName(accountId, fallbackRegion);
    const [newProbe, primaryLegacyProbe, fallbackProbe] = await Promise.all([
      probeBucket(probe, newName, probeDeps),
      probeBucket(probe, legacyName, probeDeps),
      fallbackName === undefined ? undefined : probeBucket(probe, fallbackName, probeDeps),
    ]);
    // With an inferred region, prefer a non-empty fallback legacy bucket (any keys, unknown
    // --state-prefix): the wrong one re-creates every stack.
    let legacyProbe = primaryLegacyProbe;
    const fallbackExists = fallbackProbe !== undefined && fallbackProbe !== 'missing';
    const chooseLegacy = async (): Promise<void> => {
      if (!fallbackExists) return;
      const useFallback =
        primaryLegacyProbe === 'missing' ||
        (!(primaryLegacyProbe === 'ok' && fallbackProbe === 'access-denied') &&
          (await bucketHasAnyState(probe, fallbackName!, probeDeps, '')));
      if (useFallback) {
        legacyName = fallbackName!;
        legacyRegion = fallbackRegion!;
        legacyProbe = fallbackProbe;
      }
    };
    const newExists = newProbe !== 'missing';
    const legacyExists = primaryLegacyProbe !== 'missing' || fallbackExists;

    // If both exist, new has no state and legacy has some, use legacy: an empty new bucket would
    // make deploy treat stacks as new and collide with existing resources.
    if (newExists && legacyExists) {
      const newHasState = await bucketHasAnyState(probe, newName, probeDeps);
      if (!newHasState) {
        await chooseLegacy();
        const legacyHasState = await bucketHasAnyState(probe, legacyName, probeDeps);
        if (legacyHasState) {
          logger.warn(
            `Both '${newName}' (new default) and '${legacyName}' (legacy default) exist, ` +
              `but the new bucket is empty and the legacy one has state. Reading from legacy. ` +
              `Run ${proseQuoted(cdkdRemedy('cdkd state migrate', '--region', displayIdent(legacyRegion)), '`')} to copy the state into the new ` +
              `bucket and stop seeing this warning.`
          );
          return { bucket: legacyName, source: 'default-legacy', probe: legacyProbe };
        }
      }
      logger.debug(`State bucket: ${newName}`);
      return { bucket: newName, source: 'default', probe: newProbe };
    }

    if (newExists) {
      logger.debug(`State bucket: ${newName}`);
      return { bucket: newName, source: 'default', probe: newProbe };
    }

    if (legacyExists) {
      await chooseLegacy();
      logger.warn(
        `Using legacy state bucket name '${legacyName}'. ` +
          `The default has changed to '${newName}'. To migrate, run:\n\n` +
          `    ${cdkdRemedy('cdkd state migrate', '--region', displayIdent(legacyRegion))}\n\n` +
          `(add --remove-legacy to delete the legacy bucket after a successful copy; ` +
          `legacy support will be dropped in a future release.)`
      );
      return { bucket: legacyName, source: 'default-legacy', probe: legacyProbe };
    }

    throw new StateError(
      `No cdkd state bucket found for account ${accountId}. ` +
        `Looked for '${newName}' (current default) and '${legacyName}'` +
        (fallbackName === undefined ? '' : ` / '${fallbackName}'`) +
        ` (legacy default). ` +
        missingStateBucketRemedy(`'${newName}'`)
    );
  } finally {
    probe.destroy();
  }
}

/**
 * Errors return true (assume state), so an uncertain new bucket never silently routes to the
 * legacy one.
 */
async function bucketHasAnyState(
  client: import('@aws-sdk/client-s3').S3Client,
  bucketName: string,
  deps: BucketProbeDeps,
  prefix = 'cdkd/'
): Promise<boolean> {
  const { ListObjectsV2Command, expectedOwnerParam } = deps;
  try {
    const resp = await client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        ...(prefix && { Prefix: prefix }),
        MaxKeys: 1,
        // No EncodingType on purpose: only KeyCount is read, and encoding without decoding would
        // corrupt a legitimate '%' in a key.
        ...(await expectedOwnerParam(client)),
      })
    );
    return (resp.KeyCount ?? 0) > 0;
  } catch {
    return true;
  }
}

async function probeBucket(
  client: import('@aws-sdk/client-s3').S3Client,
  bucketName: string,
  deps: BucketProbeDeps
): Promise<BucketProbeOutcome> {
  const { HeadBucketCommand, expectedOwnerParam } = deps;
  try {
    const head = await client.send(
      new HeadBucketCommand({ Bucket: bucketName, ...(await expectedOwnerParam(client)) })
    );
    recordBucketRegion(bucketName, head?.BucketRegion);
    return 'ok';
  } catch (error) {
    const err = error as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
      message?: string;
      $response?: { headers?: Record<string, string> };
    };
    const status = err.$metadata?.httpStatusCode;
    if (err.name === 'NotFound' || err.name === 'NoSuchBucket' || status === 404) {
      return 'missing';
    }
    if (status === 301) {
      recordBucketRegion(bucketName, err.$response?.headers?.['x-amz-bucket-region']);
      return 'ok';
    }
    if (status === 403) {
      return 'access-denied';
    }
    throw error;
  }
}
