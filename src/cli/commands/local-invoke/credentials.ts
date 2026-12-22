import {
  keepEmulatorIssuedCredentials,
  localAwsEmulatorActive,
  mixedModeActive,
  resolveContainerRegion,
  setContainerRegion,
} from '../../../local/local-aws-wiring.js';
import { getLogger } from '../../../utils/logger.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import { displayIdent, ROLE_ARN_MAX_CODE_POINTS } from '../../../utils/display-safe.js';
import { assertSendableRoleArn, sendableAssumeRoleCommand } from '../../../utils/role-arn.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { emulateRoleAfterDeniedAssume } from '../../../local/role-permission-emulation.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import {
  applyCallerIdentityCredentials,
  AWS_CREDENTIAL_ENV_KEYS,
} from '../../../utils/caller-credentials.js';

/** STS failure warns and falls back to dev creds rather than erroring. */
export async function applyLambdaCredentialEnv(
  dockerEnv: Record<string, string>,
  args: {
    assumeRoleArn?: string;
    emulateRoleVia?: string;
    region?: string;
    stackRegion?: string;
    stateRegion?: string;
    profile?: string;
    profileCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
    profileCredsFile?: { containerPath: string; profileName: string };
  }
): Promise<void> {
  const logger = getLogger();
  let assumeSucceeded = false;
  const containerRegion = await resolveContainerRegion({
    region: args.region,
    stackRegion: args.stackRegion,
    stateRegion: args.stateRegion,
    profile: args.profile,
  });
  if (args.assumeRoleArn) {
    try {
      const creds = await assumeLambdaExecutionRole(
        args.assumeRoleArn,
        containerRegion,
        args.emulateRoleVia
      );
      // cdkd-local-env-identity: `--assume-role`'s own STS hop — the flag whose
      // entire job is to choose the emulated function's identity. Its STS client
      // opts out of the `--role-arn` role, so the hop is answered by the caller.
      dockerEnv['AWS_ACCESS_KEY_ID'] = creds.accessKeyId;
      dockerEnv['AWS_SECRET_ACCESS_KEY'] = creds.secretAccessKey;
      dockerEnv['AWS_SESSION_TOKEN'] = creds.sessionToken;
      setContainerRegion(dockerEnv, containerRegion);
      assumeSucceeded = true;
    } catch (err) {
      // cdkd-raw-beside-safe: the conditional picks between two cdkd LITERALS.
      logger.warn(
        `--assume-role: STS AssumeRole(${displayIdent(args.assumeRoleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) failed: ${describeLocalAwsFailureForWarn(err, 'STS AssumeRole')}. ` +
          (localAwsEmulatorActive()
            ? "The function runs with the emulator's own keys."
            : "Falling back to the developer's shell credentials.")
      );
    }
  }
  if (!assumeSucceeded) {
    forwardAwsEnv(dockerEnv);
    // Apply after `forwardAwsEnv`: the profile overlay must win.
    applyProfileCredentialsOverlay(dockerEnv, args.profileCredentials, false);
    if (args.profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = args.profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = args.profileCredsFile.profileName;
    }
    setContainerRegion(dockerEnv, containerRegion);
  }
}

async function assumeLambdaExecutionRole(
  roleArn: string,
  region: string | undefined,
  emulateRoleVia: string | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  assertSendableRoleArn(roleArn, (m) => new CdkdError(m, 'LOCAL_INVOKE_ASSUME_ROLE_INVALID'));
  const { STSClient } = await import('@aws-sdk/client-sts');
  const sts = new STSClient({
    ...awsClientDefaults({ ignoreAssumedRole: true, realAws: mixedModeActive() }),
    ...(region && { region }),
  });
  try {
    let response;
    try {
      response = await sts.send(
        sendableAssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: `cdkd-local-invoke-${Date.now()}`,
          DurationSeconds: 3600,
        })
      );
    } catch (err) {
      const emulated = await emulateRoleAfterDeniedAssume(err, {
        roleArn,
        region,
        realAws: mixedModeActive(),
        ...(emulateRoleVia !== undefined && { emulateRoleVia }),
        flag: '--assume-role',
        sessionNamePrefix: 'cdkd-local-invoke',
      });
      if (emulated) return keepEmulatorIssuedCredentials(emulated);
      throw err;
    }
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new CdkdError(
        `AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) returned no usable credentials.`,
        'LOCAL_INVOKE_ASSUMEROLE_NO_CREDS'
      );
    }
    return keepEmulatorIssuedCredentials({
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    });
  } finally {
    sts.destroy();
  }
}

export function forwardAwsEnv(env: Record<string, string>): void {
  const passThrough = [...AWS_CREDENTIAL_ENV_KEYS, 'AWS_REGION', 'AWS_DEFAULT_REGION'] as const;
  const regionKeys = new Set<string>(['AWS_REGION', 'AWS_DEFAULT_REGION']);
  for (const key of passThrough) {
    const value = process.env[key];
    if (value === undefined) continue;
    env[key] = regionKeys.has(key) ? canonicalizeRegion(value) : value;
  }
  applyCallerIdentityCredentials(env);
}

export function applyProfileCredentialsOverlay(
  env: Record<string, string>,
  profileCreds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined,
  assumeRoleActive: boolean
): void {
  if (!profileCreds) return;
  if (assumeRoleActive) return;
  // cdkd-local-env-identity: `--profile`, resolved by `resolveProfileCredentials`
  // through `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own
  // chain, never the `--role-arn` role. Runs AFTER the caller-identity restore
  // in `forwardAwsEnv` and deliberately outranks it: both are the caller, and
  // the flag is the more specific of the two.
  env['AWS_ACCESS_KEY_ID'] = profileCreds.accessKeyId;
  env['AWS_SECRET_ACCESS_KEY'] = profileCreds.secretAccessKey;
  if (profileCreds.sessionToken) {
    env['AWS_SESSION_TOKEN'] = profileCreds.sessionToken;
  } else {
    // Strip any inherited session token: it would mismatch long-lived profile keys.
    delete env['AWS_SESSION_TOKEN'];
  }
}
