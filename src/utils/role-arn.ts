import { STSClient, AssumeRoleCommand, type AssumeRoleCommandInput } from '@aws-sdk/client-sts';
import { getLogger } from './logger.js';
import {
  ambientCredentialConfig,
  clientDefaultsFor,
  credentialFingerprint,
} from './ambient-client-defaults.js';
import {
  awsClientDefaults,
  getAssumedRoleCredentials,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
  SECOND_ROLE_PUBLISH_REFUSAL,
} from './aws-client-defaults.js';
import { canonicalizeRegion } from './aws-partition.js';
import { readEnvCredentials } from './caller-credentials.js';
import { describeAwsFailure } from './aws-failure-text.js';
import {
  displayAwsMessage,
  displayIdent,
  ROLE_ARN_MAX_CODE_POINTS,
  safeMsg,
} from './display-safe.js';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

/**
 * Keyed by source identity as well as RoleArn: credentials one identity obtained must never be
 * served to another.
 */
const crossAccountCredentialsCache = new Map<string, Promise<AwsCredentials>>();

const CRED_EXPIRY_SAFETY_MS = 60_000;

export function clearCrossAccountCredentialsCache(): void {
  crossAccountCredentialsCache.clear();
}

const IAM_ROLE_ARN_RE = /^arn:(aws[a-z0-9-]*):iam::(\d{12}):role\/[\w+=,.@-]+(?:\/[\w+=,.@-]+)*$/;

/** Documented maximum of STS AssumeRole's RoleArn parameter. */
export const IAM_ROLE_ARN_MAX_LENGTH = 2048;

/**
 * Deliberately looser than IAM_ROLE_ARN_RE: IAM role paths allow any printable punctuation. DEL is
 * refused on purpose.
 */
const IAM_ROLE_ARN_SHAPE_RE = /^arn:[A-Za-z0-9-]+:iam::[0-9]+:role\/[!-~]+$/;

export function isIamRoleArn(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.length > IAM_ROLE_ARN_MAX_LENGTH) return false;
  return IAM_ROLE_ARN_SHAPE_RE.test(value);
}

export function refusedRoleArnMessage(value: unknown): string {
  return (
    // cdkd-raw-beside-safe: `IAM_ROLE_ARN_MAX_LENGTH` is this module's own
    // numeric constant, so it carries no caller-controlled bytes; the refused
    // value beside it is the untrusted operand and goes through `displayIdent`,
    // whose cut marker already names how many characters a long value withheld.
    // cdkd-arn-display: the raw operand is the LENGTH CONSTANT, a number, not an
    // ARN; its name carries `ROLE_ARN` only because it bounds one.
    `AssumeRole refused: the role ARN is not a well-formed IAM role ARN ` +
    `(expected arn:<partition>:iam::<account>:role/<name>, at most ${IAM_ROLE_ARN_MAX_LENGTH} characters): ` +
    `${shownRefusedValue(value)}. Nothing was sent to STS.`
  );
}

function shownRefusedValue(value: unknown): string {
  if (value === '') return '(empty)';
  return displayIdent(value, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
}

export function assertSendableRoleArn(
  roleArn: unknown,
  makeError: (message: string) => Error = (message) => new Error(message)
): asserts roleArn is string {
  if (typeof roleArn !== 'string' || !isIamRoleArn(roleArn)) {
    throw makeError(refusedRoleArnMessage(roleArn));
  }
}

export function sendableAssumeRoleCommand(
  input: AssumeRoleCommandInput,
  makeError?: (message: string) => Error
): AssumeRoleCommand {
  assertSendableRoleArn(input.RoleArn, makeError);
  return new AssumeRoleCommand(input);
}

/**
 * Throw at flag entry: a send-site refusal is caught as an STS failure and falls back to the
 * broader shell credentials.
 */
export function explicitRoleArnOrThrow(
  flag: string,
  raw: string,
  makeError: (message: string) => Error = (message) => new Error(message)
): string {
  const trimmed = raw.trim();
  if (!isIamRoleArn(trimmed)) {
    // cdkd-raw-beside-safe: `flag` is a caller LITERAL (the flag's own name,
    // e.g. `'--assume-role'`); the untrusted value is rendered inside
    // `refusedRoleArnMessage` through `displayIdent`.
    throw makeError(`Invalid ${flag} value: ${refusedRoleArnMessage(raw)}`);
  }
  return trimmed;
}

export function assertFlagRoleArn(
  flag: string,
  value: string,
  makeError: (message: string) => Error = (message) => new Error(message)
): void {
  // cdkd-raw-beside-safe: `flag` is a caller LITERAL (the flag's own name);
  // the untrusted value is rendered inside `refusedRoleArnMessage`.
  assertSendableRoleArn(value, (message) => makeError(`Invalid ${flag} value: ${message}`));
}

export function parseIamRoleArn(roleArn: string): { partition: string; accountId: string } | null {
  if (roleArn.length > IAM_ROLE_ARN_MAX_LENGTH) return null;
  const match = IAM_ROLE_ARN_RE.exec(roleArn);
  if (!match || !match[1] || !match[2]) return null;
  return { partition: match[1], accountId: match[2] };
}

/**
 * These credentials are only for reading the producer's state bucket; never publish them
 * process-wide.
 */
export async function assumeRoleForCrossAccountStateRead(roleArn: string): Promise<AwsCredentials> {
  const sourceConfig = ambientCredentialConfig();
  const cacheKey = JSON.stringify([credentialFingerprint(sourceConfig), roleArn]);
  const cached = crossAccountCredentialsCache.get(cacheKey);
  if (cached) {
    const cachedCreds = await cached;
    if (
      !cachedCreds.expiration ||
      Date.now() < cachedCreds.expiration.getTime() - CRED_EXPIRY_SAFETY_MS
    ) {
      return cachedCreds;
    }
    crossAccountCredentialsCache.delete(cacheKey);
  }

  const promise = (async (): Promise<AwsCredentials> => {
    const logger = getLogger().child('role-arn');
    const displayRoleArn = displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
    logger.debug(`Assuming role for cross-account state read: ${displayRoleArn}`);

    // Explicit AwsClients credentials have no env path, so awsClientDefaults() alone would run
    // this hop as the default chain.
    assertSendableRoleArn(roleArn);
    const sts = new STSClient({ ...clientDefaultsFor(sourceConfig) });
    try {
      let response;
      try {
        response = await sts.send(
          sendableAssumeRoleCommand({
            RoleArn: roleArn,
            RoleSessionName: `cdkd-xacc-${Date.now()}`,
            DurationSeconds: 3600,
          })
        );
      } catch (err) {
        // STS echoes an unparseable RoleArn verbatim, so its error message must be sanitized and
        // length-capped too.
        const message = displayAwsMessage(describeAwsFailure(err).detail);
        throw new Error(
          `AssumeRole into ${displayRoleArn} failed: ${message}. ` +
            `If this is a trust-policy issue, the producer's role must allow sts:AssumeRole ` +
            `from the consumer's principal. See https://cdkd.dev/cross-stack-internals/#iam-permissions for the trust-policy setup.`,
          { cause: err instanceof Error ? err : undefined }
        );
      }
      if (!response.Credentials) {
        throw new Error(
          `AssumeRole for cross-account Fn::GetStackOutput returned no credentials (RoleArn=${displayRoleArn})`
        );
      }
      const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = response.Credentials;
      if (!AccessKeyId || !SecretAccessKey || !SessionToken) {
        throw new Error(
          `AssumeRole response missing required credentials fields for cross-account state read (RoleArn=${displayRoleArn})`
        );
      }
      // cdkd-raw-beside-safe: `Expiration` is an STS-returned `Date` and
      // `toISOString()` emits a fixed ISO-8601 form, so the raw operand carries
      // no caller-controlled bytes at all -- the literal `'unknown'` fallback
      // even less. The ARN beside it is the untrusted value and is sanitized.
      logger.info(
        `Assumed role for cross-account state read: ${displayRoleArn} (session expires ${
          Expiration?.toISOString() ?? 'unknown'
        })`
      );
      return {
        accessKeyId: AccessKeyId,
        secretAccessKey: SecretAccessKey,
        sessionToken: SessionToken,
        ...(Expiration && { expiration: Expiration }),
      };
    } finally {
      sts.destroy();
    }
  })().catch((err) => {
    if (crossAccountCredentialsCache.get(cacheKey) === promise) {
      crossAccountCredentialsCache.delete(cacheKey);
    }
    throw err;
  });

  crossAccountCredentialsCache.set(cacheKey, promise);
  return promise;
}

/**
 * Keep the order in step with resolveEffectiveRegion (src/cli/region-options.ts). The SDK chain
 * never reads AWS_DEFAULT_REGION.
 */
async function resolveAssumeRoleRegion(
  optionRegion: string | undefined,
  roleArn: string,
  displayRoleArn: string
): Promise<string> {
  const named = canonicalizeRegion(
    optionRegion || process.env['AWS_REGION'] || process.env['AWS_DEFAULT_REGION']
  );
  if (named) return named;

  const probe = new STSClient({ ...awsClientDefaults({ ignoreAssumedRole: true }) });
  try {
    const fromChain = canonicalizeRegion(await probe.config.region());
    if (fromChain) return fromChain;
  } catch (err) {
    getLogger()
      .child('role-arn')
      .debug(
        `The SDK chain resolved no region: ${displayAwsMessage(err instanceof Error ? err.message : String(err))}`
      );
  } finally {
    probe.destroy();
  }

  const partition = roleArn.split(':')[1];
  if (partition !== 'aws') {
    throw new Error(
      `AssumeRole for ${displayRoleArn} needs a region in its partition, and none is ` +
        'configured: pass --region or set AWS_REGION.'
    );
  }
  getLogger()
    .child('role-arn')
    .debug('No region configured for the AssumeRole call; using us-east-1.');
  return 'us-east-1';
}

async function assumeDeployRole(
  roleArn: string,
  region: string,
  displayRoleArn: string
): Promise<AwsCredentials> {
  const sts = new STSClient({ ...awsClientDefaults({ ignoreAssumedRole: true }), region });
  try {
    // Sanitize the STS error message: it is AWS's text and can echo the RoleArn. Keep `cause`
    // unmasked so retry classifiers can walk `$metadata`.
    let response;
    try {
      response = await sts.send(
        sendableAssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: `cdkd-${Date.now()}`,
          DurationSeconds: 3600,
        })
      );
    } catch (err) {
      throw new Error(
        `AssumeRole for ${displayRoleArn} failed: ${displayAwsMessage(describeAwsFailure(err).detail)}`,
        { cause: err instanceof Error ? err : undefined }
      );
    }
    if (!response.Credentials) {
      throw new Error(`AssumeRole returned no credentials for role ${displayRoleArn}`);
    }
    const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = response.Credentials;
    if (!AccessKeyId || !SecretAccessKey || !SessionToken) {
      throw new Error(`AssumeRole response missing credentials fields for role ${displayRoleArn}`);
    }
    return {
      accessKeyId: AccessKeyId,
      secretAccessKey: SecretAccessKey,
      sessionToken: SessionToken,
      ...(Expiration && { expiration: Expiration }),
    };
  } finally {
    sts.destroy();
  }
}

function exportRoleEnv(credentials: AwsCredentials): void {
  process.env['AWS_ACCESS_KEY_ID'] = credentials.accessKeyId;
  process.env['AWS_SECRET_ACCESS_KEY'] = credentials.secretAccessKey;
  process.env['AWS_SESSION_TOKEN'] = credentials.sessionToken;
}

/**
 * Publish both ways: SDK skips env creds when AWS_PROFILE is set; cdk-local and the app see only
 * env. Keep AWS_PROFILE: synth needs its region.
 */
export async function applyRoleArnIfSet(opts: {
  roleArn: string | undefined;
  region: string | undefined;
  refresh?: boolean;
}): Promise<void> {
  // An explicit `--role-arn ""` must refuse, not run as the caller; an empty CDKD_ROLE_ARN means
  // unset.
  const roleArn =
    opts.roleArn !== undefined ? opts.roleArn : process.env['CDKD_ROLE_ARN'] || undefined;
  if (roleArn === undefined) return;

  // Must precede the AssumeRole hop: a second run would snapshot role A as the caller's identity
  // and overwrite env before publish refuses.
  if (getAssumedRoleCredentials() !== undefined) {
    throw new Error(SECOND_ROLE_PUBLISH_REFUSAL);
  }

  const logger = getLogger().child('role-arn');
  const displayRoleArn = displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
  logger.debug(`Assuming role ${displayRoleArn}...`);

  assertSendableRoleArn(roleArn);

  const region = await resolveAssumeRoleRegion(opts.region, roleArn, displayRoleArn);
  const credentials = await assumeDeployRole(roleArn, region, displayRoleArn);
  // Snapshot BEFORE the overwrite: `cdkd local` containers must get the caller's own
  // credentials, never the assumed role.
  setPreAssumeEnvCredentials(readEnvCredentials());
  exportRoleEnv(credentials);
  let warned = false;
  setAssumedRoleCredentials(
    credentials,
    opts.refresh === false
      ? undefined
      : async () => {
          try {
            const next = await assumeDeployRole(roleArn, region, displayRoleArn);
            exportRoleEnv(next);
            warned = false;
            // cdkd-raw-beside-safe: an STS-returned `Date` in ISO-8601 form.
            logger.debug(
              safeMsg`Renewed the session of role ${displayRoleArn} (expires ${next.expiration?.toISOString() ?? 'unknown'})`
            );
            return next;
          } catch (error) {
            // cdkd-raw-beside-safe: an STS-returned `Date` in ISO-8601 form.
            logger[warned ? 'debug' : 'warn'](
              safeMsg`Could not renew the session of role ${displayRoleArn}, which ends at ` +
                safeMsg`${getAssumedRoleCredentials()?.expiration?.toISOString() ?? 'an unknown time'}: ` +
                safeMsg`${displayAwsMessage(error instanceof Error ? error.message : String(error))}`
            );
            warned = true;
            throw error;
          }
        }
  );
  // cdkd-raw-beside-safe: the same verdict as its cross-account twin above --
  // an STS-returned `Date` in a fixed ISO-8601 form, carrying no
  // caller-controlled bytes, beside the sanitized ARN.
  logger.info(
    `Assumed role ${displayRoleArn} (session expires ${credentials.expiration?.toISOString() ?? 'unknown'})`
  );
  const selectedProfile = process.env['AWS_PROFILE'];
  if (selectedProfile !== undefined && selectedProfile !== '') {
    // Do not interpolate the profile name: it is user-controlled text bound for a terminal.
    logger.warn(
      'AWS_PROFILE is set and a role has been assumed. The AWS calls cdkd makes to ' +
        'deploy and read state run as the role. The profile still decides the region, ' +
        'it is what your CDK app resolves during synthesis, and — when you passed ' +
        '`--profile` rather than exporting it — it is the identity a `cdkd local` ' +
        'emulated function or task is given. See ' +
        'https://cdkd.dev/cli-reference/#profile-vs-role-arn'
    );
  }
}
