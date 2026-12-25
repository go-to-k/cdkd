import {
  ECRClient,
  GetAuthorizationTokenCommand,
  type GetAuthorizationTokenCommandOutput,
} from '@aws-sdk/client-ecr';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  dockerImageOperand,
  describeDockerFailure,
  formatDockerLoginError,
  redactedDockerCause,
  runDockerForeground,
  runDockerStreaming,
} from '../utils/docker-cmd.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { runWithRealAws } from '../utils/aws-client-defaults.js';
import {
  dockerRegistryEnv,
  isAwsServiceRoutedToEmulator,
  type AwsEmulatorWorkload,
} from 'cdk-local/internal';
import { realAwsException } from './local-aws-wiring.js';
import { parseEcrRegistryHost } from '../utils/ecr-uri.js';

export { parseEcrRegistryHost };
import { LocalInvokeBuildError } from '../utils/error-handler.js';
import { assertSendableRoleArn, sendableAssumeRoleCommand } from '../utils/role-arn.js';
import { getLogger } from '../utils/logger.js';
import { describeLocalAwsFailureForWarn, redactedAwsCause } from '../utils/local-aws-failure.js';
import { displayIdent, ROLE_ARN_MAX_CODE_POINTS } from '../utils/display-safe.js';
import {
  ambientCredentialConfig,
  clientDefaultsFor,
  credentialFingerprint,
  type CredentialConfig,
} from '../utils/ambient-client-defaults.js';
import { injectiveKey } from '../state/record-keys.js';

export interface ParsedEcrUri {
  accountId: string;
  region: string;
  repository: string;
  /** `tag` is `latest` for an untagged reference and absent for a digest. */
  tag?: string;
  digest?: string;
  /** Host lower-cased, untagged gets `:latest`; every docker-facing use must take this spelling. */
  canonicalUri: string;
}

/**
 * Docker keys credentials on the verbatim host, so lower-case it; folding the path would name a
 * different image.
 */
export function canonicalizeImageUriHost(imageUri: string): string {
  const slash = imageUri.indexOf('/');
  if (slash < 0) return imageUri;
  const host = imageUri.slice(0, slash);
  if (!isRegistryHostComponent(host)) return imageUri;
  return foldAsciiUpperCase(host) + imageUri.slice(slash);
}

/**
 * ASCII-only: `toLowerCase` folds U+212A to `k`, slipping a bad host past the registry charset
 * guard.
 */
function foldAsciiUpperCase(value: string): string {
  return value.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

function isRegistryHostComponent(component: string): boolean {
  return component.includes('.') || component.includes(':') || component === 'localhost';
}

export function parseEcrUri(imageUri: string): ParsedEcrUri | undefined {
  const canonicalUri = canonicalizeImageUriHost(imageUri);
  const host = parseEcrRegistryHost(canonicalUri);
  if (!host) return undefined;
  const path = canonicalUri.slice(canonicalUri.indexOf('/') + 1);
  const at = path.indexOf('@');
  const named = at === -1 ? path : path.slice(0, at);
  const digest = at === -1 ? undefined : path.slice(at + 1);
  const colon = named.lastIndexOf(':');
  const repository = colon === -1 ? named : named.slice(0, colon);
  const tag = colon === -1 ? undefined : named.slice(colon + 1);
  if (repository.length === 0 || tag === '' || digest === '') return undefined;
  if (digest !== undefined && !/^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[A-Fa-f0-9]{32,}$/.test(digest)) {
    return undefined;
  }
  const region = canonicalizeRegion(host.region);
  const base = {
    accountId: host.accountId,
    region,
    repository,
  };
  if (digest !== undefined) {
    return { ...base, ...(tag !== undefined && { tag }), digest, canonicalUri };
  }
  return tag !== undefined
    ? { ...base, tag, canonicalUri }
    : { ...base, tag: 'latest', canonicalUri: `${canonicalUri}:latest` };
}

export interface EcrPullOptions {
  skipPull: boolean;
  region?: string;
  ecrRoleArn?: string;
  workload?: AwsEmulatorWorkload | undefined;
}

interface TempCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

/**
 * Keyed by source credential identity, then (roleArn, region), so one identity never gets
 * another's session.
 */
const ASSUMED_ROLE_CACHE = new Map<string, Map<string, TempCredentials>>();

const CALLER_IDENTITY_CACHE = new Map<string, string>();

const STS_CREDENTIAL_SAFETY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Reset the STS credential caches. Exported for unit tests only — production
 * callers should never need this (the caches live for the process lifetime
 * and the per-`(roleArn, region)` keying already isolates concurrent runs).
 *
 * @internal
 *
 * @test-only-export exists so unit tests can drop the module-level STS caches between
 * cases; no shipped code path calls it, and the rest of this module is live.
 */
export function __resetStsCachesForTesting(): void {
  ASSUMED_ROLE_CACHE.clear();
  CALLER_IDENTITY_CACHE.clear();
}

function isCredentialFresh(creds: TempCredentials): boolean {
  if (!creds.expiration) {
    return false;
  }
  return creds.expiration.getTime() - Date.now() > STS_CREDENTIAL_SAFETY_MARGIN_MS;
}

export const ECR_EMULATOR_REFUSAL = (image: string): string =>
  `--aws-emulator: image ${image} is in a real ECR registry, and ECR is ` +
  'not excepted to real AWS for this workload, so it is not pulled (AWS Emulator serves no registry ' +
  'docker can pull from). To pull it from real ECR with your real identity, except ECR for the ' +
  'workload in the --env-vars file ("AWS_ENDPOINT_URL_ECR": "real-aws", under "Parameters" or the ' +
  "workload's own section); or pull the image yourself and pass --no-pull.";

export async function pullEcrImage(imageUri: string, options: EcrPullOptions): Promise<string> {
  if (realAwsException('ECR', options.workload)) {
    return runWithRealAws(() => pullEcrImageOnSide(imageUri, options, 'real'));
  }
  return pullEcrImageOnSide(imageUri, options, 'default');
}

async function pullEcrImageOnSide(
  imageUri: string,
  options: EcrPullOptions,
  side: 'real' | 'default'
): Promise<string> {
  const logger = getLogger().child('ecr-puller');

  const parsed = parseEcrUri(imageUri);
  if (!parsed) {
    throw new LocalInvokeBuildError(
      `Image URI '${imageUri}' is not an ECR URI. ` +
        'cdkd local invoke v1 only authenticates against ECR for the deployed-image fallback path.'
    );
  }

  const canonicalUri = parsed.canonicalUri;

  const callerRegion = canonicalizeRegion(
    options.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION']
  );

  if (options.skipPull) {
    logger.info(`Skipping ECR pull (--no-pull). Verifying ${canonicalUri} is in local cache...`);
    await verifyImageInLocalCache(canonicalUri);
    return canonicalUri;
  }

  // Refuse before any AWS call or docker spawn: docker's credential helper could pull with the
  // real identity.
  if (side === 'default' && isAwsServiceRoutedToEmulator('ECR', options.workload)) {
    throw new LocalInvokeBuildError(ECR_EMULATOR_REFUSAL(displayIdent(canonicalUri)));
  }

  // Read credential config once: every client and both cache keys must use the same identity.
  const credentialConfig = ambientCredentialConfig();
  const identityFingerprint = injectiveKey(side, credentialFingerprint(credentialConfig));
  const callerIdentityKey = injectiveKey(identityFingerprint, callerRegion ?? '_unset');
  let callerAccount = CALLER_IDENTITY_CACHE.get(callerIdentityKey);
  if (callerAccount === undefined) {
    const sts = new STSClient({
      // cdkd-local-role-identity: pulling the image is cdkd's OWN call, not the
      // emulated workload's, so a `--role-arn` correctly answers it. Nothing
      // resolved here reaches the container as an identity; the ECR login token
      // it leaves in the host docker config is the role's.
      ...clientDefaultsFor(credentialConfig),
      ...(callerRegion && { region: callerRegion }),
    });
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      if (!identity.Account) {
        throw new LocalInvokeBuildError(
          'STS GetCallerIdentity returned no Account. Verify your AWS credentials.'
        );
      }
      callerAccount = identity.Account;
      CALLER_IDENTITY_CACHE.set(callerIdentityKey, callerAccount);
    } catch (err) {
      if (err instanceof LocalInvokeBuildError) throw err;
      // The cause must be a redacted copy: `formatError` prints it.
      const rendered = describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity (ECR pull)');
      throw new LocalInvokeBuildError(
        `STS GetCallerIdentity failed while preparing the ECR pull: ${rendered}. Verify your AWS credentials.`,
        redactedAwsCause(err, 'STS GetCallerIdentity failed')
      );
    } finally {
      sts.destroy();
    }
  }

  const crossAccount = callerAccount !== parsed.accountId;
  const crossRegion = callerRegion !== undefined && callerRegion !== parsed.region;

  let assumed: TempCredentials | undefined;
  // `!== undefined`: an empty `--ecr-role-arn` must be refused, not read as no role.
  if (options.ecrRoleArn !== undefined) {
    // cdkd-arn-display: a Map KEY, never rendered. It is built from the ARN
    // so two different roles cannot share a credential cache entry, and from
    // the source identity's own map (keyed by its fingerprint) so two source
    // identities cannot either; nothing logs or displays it, and a sanitizing
    // pass here would make two distinct ARNs collide on one entry -- the
    // opposite of what the key is for.
    const cacheKey = `${options.ecrRoleArn}|${callerRegion ?? '_unset'}`;
    let roleCache = ASSUMED_ROLE_CACHE.get(identityFingerprint);
    if (roleCache === undefined) {
      roleCache = new Map<string, TempCredentials>();
      ASSUMED_ROLE_CACHE.set(identityFingerprint, roleCache);
    }
    const cached = roleCache.get(cacheKey);
    if (cached && isCredentialFresh(cached)) {
      assumed = cached;
      logger.debug(
        `Reusing cached AssumeRole credentials for ${displayIdent(options.ecrRoleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}`
      );
    } else {
      assumed = await assumeRoleForEcr(options.ecrRoleArn, callerRegion, credentialConfig, logger);
      roleCache.set(cacheKey, assumed);
      logger.info(
        // cdkd-raw-beside-safe: `parsed.accountId` / `parsed.region` come out
        // of `parseEcrUri`, which delegates to `parseEcrRegistryHost` and refuses a region segment that is
        // not `[A-Za-z0-9-]` and an account that is not 12 digits BEFORE
        // folding case (`ecr-uri.ts`, issues go-to-k/cdkd#1786 /
        // go-to-k/cdkd#1792). A control character cannot survive that, so
        // these two are constrained rather than merely trusted.
        `Assumed role ${displayIdent(options.ecrRoleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })} for ECR pull (account=${parsed.accountId}, region=${parsed.region})`
      );
    }
  } else if (crossAccount) {
    logger.info(
      `Cross-account ECR pull: image account ${parsed.accountId} != caller ${callerAccount}. ` +
        "Using the caller's credentials; pass --ecr-role-arn '<arn>' if AWS rejects with AccessDenied."
    );
  }

  if (crossRegion) {
    logger.info(
      `Cross-region ECR pull: image region ${parsed.region} != caller ${callerRegion ?? '(unset)'}. ` +
        'Authenticating against the image region directly.'
    );
  }

  const ecr = new ECRClient({
    // cdkd-local-role-identity: pulling the image is cdkd's OWN call, not the
    // emulated workload's, so a `--role-arn` correctly answers it. Nothing
    // resolved here reaches the container as an identity; the ECR login token
    // it leaves in the host docker config is the role's.
    ...clientDefaultsFor(credentialConfig),
    region: parsed.region,
    // Spread last so the assumed role outranks the caller's explicit credentials.
    ...(assumed && { credentials: assumed }),
  });
  const dockerEnv = dockerRegistryEnv(options.workload);
  try {
    await ecrLogin(ecr, dockerEnv, {
      accountId: parsed.accountId,
      region: parsed.region,
      registryHost: canonicalUri.slice(0, canonicalUri.indexOf('/')),
    });
  } finally {
    ecr.destroy();
  }

  logger.info(`Pulling ${canonicalUri}...`);
  const pullArgs = ['pull', dockerImageOperand(canonicalUri)];
  try {
    await runDockerForeground(pullArgs, { env: dockerEnv });
  } catch (err) {
    throw new LocalInvokeBuildError(
      `docker pull ${canonicalUri} failed: ${describeDockerFailure(err, pullArgs)}`,
      redactedDockerCause(err, pullArgs)
    );
  }

  return canonicalUri;
}

async function assumeRoleForEcr(
  roleArn: string,
  callerRegion: string | undefined,
  credentialConfig: CredentialConfig,
  logger: ReturnType<ReturnType<typeof getLogger>['child']>
): Promise<TempCredentials> {
  assertSendableRoleArn(roleArn, (message) => new LocalInvokeBuildError(message));
  logger.debug(
    `Assuming role ${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })} for ECR pull...`
  );
  const sts = new STSClient({
    // cdkd-local-role-identity: this AssumeRole opts out of the published role
    // (`ignoreAssumedRole`), so it is signed by the CALLER, not by a
    // `--role-arn` role published earlier in the process, the same as the
    // engine commands' `--assume-role` hop. The `--ecr-role-arn` role's trust
    // policy must therefore trust the caller. Only this signer changes: the
    // pull below keeps using the credentials this hop returns.
    ...clientDefaultsFor(credentialConfig, true),
    ...(callerRegion && { region: callerRegion }),
  });
  try {
    const response = await sts.send(
      sendableAssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: `cdkd-local-ecr-${Date.now()}`,
        DurationSeconds: 3600,
      })
    );
    const creds = response.Credentials;
    if (!creds || !creds.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new LocalInvokeBuildError(
        `AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) returned no usable credentials. Verify the role's trust policy allows your identity to assume it.`
      );
    }
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
      ...(creds.Expiration && { expiration: creds.Expiration }),
    };
  } catch (err) {
    if (err instanceof LocalInvokeBuildError) throw err;
    // The cause must be a redacted copy: `formatError` prints it.
    const rendered = describeLocalAwsFailureForWarn(err, 'STS AssumeRole (ECR pull)');
    throw new LocalInvokeBuildError(
      `Failed to assume role ${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })} for ECR pull: ${rendered}. ` +
        "Verify the role exists and its trust policy permits the caller's identity to assume it.",
      redactedAwsCause(err, 'STS AssumeRole failed')
    );
  } finally {
    sts.destroy();
  }
}

/**
 * Log in to the pull's own host, not `proxyEndpoint`: docker keys credentials on the hostname
 * verbatim.
 */
async function ecrLogin(
  client: ECRClient,
  dockerEnv: Record<string, string | undefined>,
  target: { accountId: string; region: string; registryHost: string }
): Promise<void> {
  const { accountId, region, registryHost } = target;
  const logger = getLogger().child('ecr-puller');
  logger.debug(`ECR login (account=${accountId}, region=${region}, host=${registryHost})`);

  let response: GetAuthorizationTokenCommandOutput;
  try {
    response = await client.send(new GetAuthorizationTokenCommand({}));
  } catch (err) {
    const rendered = describeLocalAwsFailureForWarn(err, 'ECR GetAuthorizationToken');
    throw new LocalInvokeBuildError(
      `ECR GetAuthorizationToken failed (account=${displayIdent(accountId)}, region=${displayIdent(region)}): ${rendered}. ` +
        'Verify the credentials can call ecr:GetAuthorizationToken.',
      redactedAwsCause(err, 'ECR GetAuthorizationToken failed')
    );
  }
  const authData = response.authorizationData?.[0];
  if (!authData?.authorizationToken) {
    throw new LocalInvokeBuildError('Failed to get ECR authorization token');
  }

  const token = Buffer.from(authData.authorizationToken, 'base64').toString();
  const [username, password] = token.split(':');
  if (!username || password === undefined) {
    throw new LocalInvokeBuildError(
      'ECR authorization token has unexpected shape (missing username/password)'
    );
  }
  const endpoint = `https://${registryHost}`;

  const loginArgs = ['login', '--username', username, '--password-stdin', endpoint];
  try {
    await runDockerStreaming(loginArgs, { input: password, env: dockerEnv });
  } catch (err) {
    throw new LocalInvokeBuildError(
      `ECR login failed: ${formatDockerLoginError(describeDockerFailure(err, loginArgs), endpoint)}`,
      redactedDockerCause(err, loginArgs)
    );
  }
}

async function verifyImageInLocalCache(imageUri: string): Promise<void> {
  const inspectArgs = ['image', 'inspect', dockerImageOperand(imageUri)];
  try {
    await runDockerStreaming(inspectArgs);
  } catch {
    throw new LocalInvokeBuildError(
      `Image '${imageUri}' is not in the local docker cache and --no-pull was set. ` +
        'Either remove --no-pull (cdkd will pull from ECR) or pre-pull the image manually with `docker pull`.'
    );
  }
}
