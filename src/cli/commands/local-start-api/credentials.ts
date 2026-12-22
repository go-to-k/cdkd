import {
  describeLocalAwsFailureForWarn,
  redactedAwsCause,
} from '../../../utils/local-aws-failure.js';
import { keepEmulatorIssuedCredentials, mixedModeActive } from '../../../local/local-aws-wiring.js';
import { emulateRoleAfterDeniedAssume } from '../../../local/role-permission-emulation.js';
import { assertSendableRoleArn, sendableAssumeRoleCommand } from '../../../utils/role-arn.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { displayIdent, ROLE_ARN_MAX_CODE_POINTS } from '../../../utils/display-safe.js';
import { isPasteableIdent } from '../state-file-keys.js';
import { strandedProfileCredentialsNotice } from '../local-profile-credentials-file.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';

export async function resolveProfileCredentials(
  profile: string
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }> {
  const { STSClient } = await import('@aws-sdk/client-sts');
  // `ignoreAssumedRole`: these credentials go into the user's container, so never use the
  // `--role-arn` deploy role.
  const sts = new STSClient({
    ...awsClientDefaults({ profile, ignoreAssumedRole: true, realAws: mixedModeActive() }),
    profile,
  });
  const shownProfile = displayIdent(profile);
  // cdkd-profile-display: the true arm below is gated on `isPasteableIdent`
  // rather than rendered through `displayIdent`, because that arm IS the
  // pasteable command. The predicate admits only
  // `[A-Za-z0-9][A-Za-z0-9~_.-]*` AND requires a `displayIdent` round-trip
  // to be the identity, so a value reaching it is bare-safe by
  // construction; sanitizing it again could only CHANGE the name the
  // operator is told to log in to, which is the wrong-object harm the
  // false arm exists to avoid.
  const ssoHint = isPasteableIdent(profile)
    ? 'run `aws sso login --profile ' + profile + '`'
    : 'run `aws sso login` for that profile -- cdkd is not writing the command out, ' +
      'because it cannot vouch that the name as rendered is the one your shell would act on';
  try {
    const credsProvider = sts.config.credentials;
    const creds = typeof credsProvider === 'function' ? await credsProvider() : credsProvider;
    if (!creds || !creds.accessKeyId || !creds.secretAccessKey) {
      // cdkd-raw-beside-safe: `ssoHint` is the local two lines up, and it is
      // GATED rather than sanitized -- the only arm that interpolates the raw
      // profile is behind `isPasteableIdent`, and the other arm is a literal.
      // Sanitizing it here would be wrong for the same reason the gate exists:
      // `isPasteableIdent` admits only `[A-Za-z0-9][A-Za-z0-9~_.-]*`, so a
      // second pass could only alter a value already proven bare-safe, and the
      // command would then name a profile the operator does not have.
      // `shownProfile` beside it takes `displayIdent` because it is a MESSAGE.
      throw new CdkdError(
        `--profile ${shownProfile}: credential provider chain resolved without usable ` +
          `credentials. For SSO profiles, ${ssoHint}. For regular profiles, check ` +
          `\`~/.aws/credentials\` / \`~/.aws/config\`.`,
        'LOCAL_PROFILE_CREDENTIALS_UNUSABLE'
      );
    }
    return {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      ...(creds.sessionToken && { sessionToken: creds.sessionToken }),
    };
  } catch (err) {
    if (err instanceof CdkdError) throw err;
    const rendered = describeLocalAwsFailureForWarn(err, '--profile credential resolution');
    // cdkd-raw-beside-safe: `ssoHint` is gated on `isPasteableIdent` (see its
    // declaration), and the other arm is a literal.
    throw new CdkdError(
      `--profile ${shownProfile}: could not resolve the profile's credentials: ${rendered}. ` +
        `For SSO profiles, ${ssoHint}.`,
      'LOCAL_PROFILE_CREDENTIALS_FAILED',
      redactedAwsCause(err, 'credential resolution failed')
    );
  } finally {
    sts.destroy();
  }
}

export function forceExitShutdownWarning(signal: string, hostPath: string | undefined): string {
  const stranded = strandedProfileCredentialsNotice(hostPath);
  return (
    `Received second ${signal}; force-exiting. Orphan containers may remain — run ` +
    `'docker ps --filter name=cdkd-local-' and 'docker rm -f' to clean up.` +
    (stranded === undefined ? '' : ` ${stranded}`)
  );
}

/**
 * Issue an STS AssumeRole and return temporary credentials. Mirrors
 * `cdkd local invoke`'s helper byte-for-byte; lifted here so the
 * start-api command stays self-contained.
 *
 * @internal exported for unit tests (go-to-k/cdkd#4857).
 */
export async function assumeLambdaExecutionRole(
  roleArn: string,
  region: string | undefined,
  emulateRoleVia?: string
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  assertSendableRoleArn(roleArn);
  const { STSClient } = await import('@aws-sdk/client-sts');
  // `ignoreAssumedRole`: assume the execution role as the caller, never as the `--role-arn` role.
  const sts = new STSClient({
    ...awsClientDefaults({ ignoreAssumedRole: true, realAws: mixedModeActive() }),
    ...(region && { region }),
  });
  try {
    const response = await sts.send(
      sendableAssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: `cdkd-local-start-api-${Date.now()}`,
        DurationSeconds: 3600,
      })
    );
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new CdkdError(
        `AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) returned no usable credentials.`,
        'LOCAL_START_API_ASSUMEROLE_NO_CREDS'
      );
    }
    return keepEmulatorIssuedCredentials({
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    });
  } catch (err) {
    if (err instanceof CdkdError) throw err;
    const emulated = await emulateRoleAfterDeniedAssume(err, {
      roleArn,
      region,
      realAws: mixedModeActive(),
      ...(emulateRoleVia !== undefined && { emulateRoleVia }),
      flag: '--assume-role',
      sessionNamePrefix: 'cdkd-local-start-api',
    });
    if (emulated) return keepEmulatorIssuedCredentials(emulated);
    const rendered = describeLocalAwsFailureForWarn(err, 'STS AssumeRole');
    throw new CdkdError(
      `--assume-role: STS AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) failed: ${rendered}.`,
      'LOCAL_START_API_ASSUMEROLE_FAILED',
      redactedAwsCause(err, 'STS AssumeRole failed')
    );
  } finally {
    sts.destroy();
  }
}
