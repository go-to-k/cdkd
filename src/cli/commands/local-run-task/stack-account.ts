import {
  describeLocalAwsFailureForWarn,
  redactedAwsCause,
} from '../../../utils/local-aws-failure.js';
import { realAwsException } from '../../../local/local-aws-wiring.js';
import { emulateRoleAfterDeniedAssume } from '../../../local/role-permission-emulation.js';
import {
  displayIdent,
  plainIdentOr,
  ROLE_ARN_MAX_CODE_POINTS,
} from '../../../utils/display-safe.js';
import { VALUE_NOT_SHOWN } from '../../../provisioning/import-helpers.js';
import { assertSendableRoleArn, sendableAssumeRoleCommand } from '../../../utils/role-arn.js';
import { CdkdError } from '../../../utils/error-handler.js';
import {
  TASK_ROLE_ACCOUNT_PLACEHOLDER,
  TASK_ROLE_PARTITION_PLACEHOLDER,
} from '../../../local/ecs-task-resolver.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';

interface StackAccountSource {
  region?: string | undefined;
  profile?: string | undefined;
  fromState?: boolean | undefined;
  fromCfnStack?: string | boolean | undefined;
  realAws?: boolean | undefined;
}

function readFromCfnStack(source: StackAccountSource): boolean {
  return (
    source.fromState !== true && source.fromCfnStack !== undefined && source.fromCfnStack !== false
  );
}

/**
 * If `arn` contains the `${AWS::AccountId}` placeholder emitted by the
 * resolver for inline same-stack IAM Roles, substitute the account the stack
 * lives in via STS `GetCallerIdentity`. Otherwise pass through unchanged.
 * Lazy: callers should only invoke this when the resolved ARN is actually
 * going to be used (i.e. on the bare `--assume-task-role` path).
 *
 * The account follows where the stack was read (issue go-to-k/cdkd#5001): under
 * `--from-cfn-stack` the caller's own; under `--from-state` or with no state
 * source the DEPLOY account (the `--role-arn` role's when one is published,
 * where the task role lives). The resulting ARN is then assumed AS THE CALLER
 * (`assumeTaskRole` opts out), so only the account ID is taken here.
 *
 * @internal exported for unit tests.
 */
export async function resolvePlaceholderAccount(
  arn: string,
  source: StackAccountSource,
  route: { realAws: boolean }
): Promise<string> {
  const { region, profile } = source;
  if (
    !arn.includes(TASK_ROLE_ACCOUNT_PLACEHOLDER) &&
    !arn.includes(TASK_ROLE_PARTITION_PLACEHOLDER)
  ) {
    return arn;
  }
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  let sts: InstanceType<typeof STSClient>;
  if (readFromCfnStack(source)) {
    // Under `--from-cfn-stack` use the caller's account (CloudFormation sees only that), never the
    // `--role-arn` one.
    sts = new STSClient({
      ...awsClientDefaults({ profile, ignoreAssumedRole: true, realAws: route.realAws }),
      ...(region && { region }),
      ...(profile && { profile }),
    });
  } else {
    // cdkd-local-role-identity: `--from-state` read the state record as the `--role-arn` role
    // when one is published (go-to-k/cdkd#3230), and with no state source the stack is the
    // one deployed there, so the account filled into the task-role ARN is the DEPLOY account: asked through
    // `awsClientDefaults` as that role (go-to-k/cdkd#5001). Only the account ID is taken; the ARN it completes is assumed as the caller.
    sts = new STSClient({
      ...awsClientDefaults({ profile, realAws: route.realAws }),
      ...(region && { region }),
      ...(profile && { profile }),
    });
  }
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    const account = identity.Account;
    if (!account) {
      throw new CdkdError(
        // cdkd-arn-display: the template ARN is shown only when plain (`plainIdentOr` at the role-ARN cap) and described otherwise, since this line names `--assume-task-role` (go-to-k/cdkd#4295).
        `--assume-task-role: GetCallerIdentity returned no Account; cannot resolve placeholder ARN ${plainIdentOr(arn, VALUE_NOT_SHOWN, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}. ` +
          `Pass the ARN explicitly: --assume-task-role '<arn>'`,
        'LOCAL_RUN_TASK_PLACEHOLDER_NO_ACCOUNT'
      );
    }
    const partition = partitionOfArn(identity.Arn);
    return arn
      .split(TASK_ROLE_ACCOUNT_PLACEHOLDER)
      .join(account)
      .split(TASK_ROLE_PARTITION_PLACEHOLDER)
      .join(partition);
  } catch (err) {
    if (err instanceof CdkdError) throw err;
    // Never surface the raw SDK error: a credential-chain failure can carry a `credential_process`
    // command line.
    const rendered = describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity');
    throw new CdkdError(
      `--assume-task-role: STS GetCallerIdentity failed while resolving the task role's account: ${rendered}.`,
      'LOCAL_RUN_TASK_GET_CALLER_IDENTITY_FAILED',
      redactedAwsCause(err, 'STS GetCallerIdentity failed')
    );
  } finally {
    sts.destroy();
  }
}

export type TaskRoleFallbackReason =
  | 'no-state-source'
  | 'state-not-read'
  | 'mixed-mode-emulator-iam'
  | 'mixed-mode-unverified'
  | 'mixed-mode-unverified-expression'
  | 'mixed-mode-no-state-source'
  | 'no-record'
  | 'path-not-literal';

/**
 * The warning the bare `--assume-task-role` prints when the task role's ARN is
 * the placeholder built from its LOGICAL id (go-to-k/cdkd#6189): that names
 * the deployed role only when its name is the logical id, and a role CDK
 * names itself is deployed as `<Stack>-<LogicalId>-<suffix>`. Each reason
 * names its own remedy.
 *
 * @internal exported for unit tests.
 */
export function taskRoleNameIsLogicalIdWarning(
  logicalId: string,
  reason: TaskRoleFallbackReason
): string {
  const id = displayIdent(logicalId);
  switch (reason) {
    case 'no-state-source':
      return (
        `--assume-task-role: TaskRoleArn references the same-stack role ${id}, and without --from-state (cdkd-deployed) ` +
        `or --from-cfn-stack (cdk-deployed) cdkd cannot read the name it was deployed under, so cdkd assumes a role named ${id}. ` +
        `A role CDK names for you is deployed as '<Stack>-<LogicalId>-<suffix>', where AssumeRole fails: ` +
        `pass --from-state / --from-cfn-stack, or pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'state-not-read':
      return (
        `--assume-task-role: cdkd read no state record for the task role ${id} ` +
        `(the target names no single stack, or the stack has no record: it is not deployed), so cdkd assumes a role named ${id}. ` +
        `Name the stack in the target ('<Stack>:<LogicalId>' or a display path), deploy the stack first, or pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'mixed-mode-emulator-iam':
      return (
        `--assume-task-role: in AWS Emulator mixed mode the task role is assumed in real AWS, but the state record's ` +
        `IAM roles are the emulator's, so cdkd does not read ${id} from it and assumes no task role. ` +
        `Mark IAM as a "real-aws" exception under Parameters (AWS_ENDPOINT_URL_IAM), or pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'mixed-mode-unverified':
      return (
        `--assume-task-role: in AWS Emulator mixed mode the task role is assumed in real AWS, and the state source ` +
        `does not show that its record of ${id} came from real AWS (it may be the emulator copy's), so cdkd does not read ` +
        `${id} from it and assumes no task role. Pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'mixed-mode-no-state-source':
      return (
        `--assume-task-role: in AWS Emulator mixed mode the task role is assumed in real AWS, and without --from-state ` +
        `(cdkd-deployed) or --from-cfn-stack (cdk-deployed) cdkd cannot read the deployed role ${id} from real AWS, ` +
        `so cdkd assumes no task role. Pass --from-cfn-stack / --from-state, or the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'mixed-mode-unverified-expression':
      return (
        `--assume-task-role: in AWS Emulator mixed mode the task role is assumed in real AWS, and the TaskRoleArn of ${id} ` +
        `reads a state record the state source does not show came from real AWS (it may be the emulator copy's), so cdkd ` +
        `assumes no task role. Pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'no-record':
      return (
        `--assume-task-role: the state source has no record of the task role ${id}, so cdkd assumes a role named ${id}. ` +
        `Deploy the stack first, or pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
    case 'path-not-literal':
      return (
        `--assume-task-role: the template's Path for the task role ${id} is not a literal IAM path, so cdkd ` +
        `cannot build its ARN from the stack's record, so cdkd assumes a role named ${id}. Pass the ARN explicitly: --assume-task-role '<arn>'.`
      );
  }
}

function partitionOfArn(arn: string | undefined): string {
  const segment = arn?.split(':')[1];
  return arn?.startsWith('arn:') && segment ? segment : 'aws';
}

/**
 * Assume `roleArn` and return temp credentials. Mirrors the same flow
 * `cdkd local invoke --assume-role` uses.
 *
 * `route.realAws` picks the STS (go-to-k/cdkd#6147): `false` sends the call to
 * AWS Emulator whenever `--aws-emulator` is active (the role deployed there,
 * signed with the emulator's keys), `true` to real AWS. Without
 * `--aws-emulator` there is no override and both mean real AWS.
 *
 * @internal exported for unit tests (go-to-k/cdkd#4857).
 */
export async function assumeTaskRole(
  roleArn: string,
  region: string | undefined,
  route: { realAws: boolean },
  emulateRoleVia?: string
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  assertSendableRoleArn(roleArn);
  const { STSClient } = await import('@aws-sdk/client-sts');
  // Must use the caller's identity, never `--role-arn`: these credentials are served to the
  // container.
  const sts = new STSClient({
    ...awsClientDefaults({ ignoreAssumedRole: true, realAws: route.realAws }),
    ...(region && { region }),
  });
  try {
    const response = await sts.send(
      sendableAssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: `cdkd-local-run-task-${Date.now()}`,
        DurationSeconds: 3600,
      })
    );
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new CdkdError(
        `AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) returned no usable credentials.`,
        'LOCAL_RUN_TASK_ASSUMEROLE_NO_CREDS'
      );
    }
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    };
  } catch (err) {
    if (err instanceof CdkdError) throw err;
    const emulated = await emulateRoleAfterDeniedAssume(err, {
      roleArn,
      region,
      realAws: route.realAws,
      ...(emulateRoleVia !== undefined && { emulateRoleVia }),
      flag: '--assume-task-role',
      sessionNamePrefix: 'cdkd-local-run-task',
    });
    if (emulated) return emulated;
    const rendered = describeLocalAwsFailureForWarn(err, 'STS AssumeRole');
    throw new CdkdError(
      `--assume-task-role: STS AssumeRole(${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}) failed: ${rendered}.`,
      'LOCAL_RUN_TASK_ASSUMEROLE_FAILED',
      redactedAwsCause(err, 'STS AssumeRole failed')
    );
  } finally {
    sts.destroy();
  }
}

export async function resolveStackAccountId(
  source: StackAccountSource
): Promise<string | undefined> {
  const { region, profile } = source;
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  let sts: InstanceType<typeof STSClient>;
  if (readFromCfnStack(source)) {
    // Under `--from-cfn-stack` use the caller's account (CloudFormation sees only that), never the
    // `--role-arn` one.
    sts = new STSClient({
      ...awsClientDefaults({
        profile,
        ignoreAssumedRole: true,
        realAws: source.realAws ?? realAwsException('STS'),
      }),
      ...(region && { region }),
      ...(profile && { profile }),
    });
  } else {
    // cdkd-local-role-identity: `--from-state` read the state record as the `--role-arn` role
    // when one is published (go-to-k/cdkd#3230), and with no state source the stack is the
    // one deployed there, so `${AWS::AccountId}` is the DEPLOY account: asked through
    // `awsClientDefaults` as that role (go-to-k/cdkd#5001). Only the account ID is taken; no credential reaches the emulated task.
    sts = new STSClient({
      ...awsClientDefaults({ profile, realAws: source.realAws ?? realAwsException('STS') }),
      ...(region && { region }),
      ...(profile && { profile }),
    });
  }
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    return identity.Account;
  } finally {
    sts.destroy();
  }
}
