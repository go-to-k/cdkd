import { markNonRetryable } from '../retryable-errors.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { awsClientDefaults } from '../../utils/aws-client-defaults.js';
import { resolveCrossAccountStateBucket } from '../../utils/aws-region-resolver.js';
import { ROLE_ARN_MAX_CODE_POINTS, displayIdent } from '../../utils/display-safe.js';
import { UNSHOWABLE_VALUE, shellBoundedDisplay } from '../../utils/pasteable-command.js';
import { assumeRoleForCrossAccountStateRead, parseIamRoleArn } from '../../utils/role-arn.js';
import { type ResolverContext } from './support.js';
import { S3Client } from '@aws-sdk/client-s3';
import { quietS3Logger } from '../../utils/sdk-call-log.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';

export async function getSameAccountStackState(
  stackName: string,
  region: string,
  context: ResolverContext
): ReturnType<S3StateBackend['getState']> {
  if (!context.stateBackend) {
    throw markNonRetryable(
      new Error('Fn::GetStackOutput: state backend is required for cross-stack references')
    );
  }
  return context.stateBackend.getState(stackName, region, { readOnly: true });
}

/** Never put the assumed credentials in AWS_* env vars: later provisioning clients would use them. */
export async function getCrossAccountStackState(
  roleArn: string,
  stackName: string,
  region: string,
  context: ResolverContext
): ReturnType<S3StateBackend['getState']> {
  const parsed = parseIamRoleArn(roleArn);
  if (!parsed) {
    // A rejected ARN is untrusted: shell-quote any non-plain value so a pasted message cannot run
    // `$( )`.
    const shownRoleArn = displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
    // The whitespace test also rejects a value mimicking displayIdent's own cut output.
    const plain = !/\s/.test(roleArn) && shownRoleArn === roleArn;
    const bounded = plain ? `'${shownRoleArn}'` : shellBoundedDisplay(shownRoleArn);
    const subject =
      bounded === UNSHOWABLE_VALUE
        ? `the RoleArn argument (${UNSHOWABLE_VALUE})`
        : `RoleArn ${bounded}`;
    throw markNonRetryable(
      new Error(
        `Fn::GetStackOutput: ${subject} is not a valid IAM role ARN. ` +
          `Expected shape: arn:<partition>:iam::<12-digit-account-id>:role/<role-name>` +
          ` (e.g. arn:aws:iam::123456789012:role/MyRole, arn:aws-us-gov:iam::...).`
      )
    );
  }

  const credentials = await assumeRoleForCrossAccountStateRead(roleArn);
  const { bucket, region: bucketRegion } = await resolveCrossAccountStateBucket(
    parsed.accountId,
    credentials
  );

  const prefix = context.stateBackend?.prefix ?? 'cdkd';

  const s3 = new S3Client({
    ...awsClientDefaults(),
    ...s3ClientDefaults(),
    region: bucketRegion,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
    },
    logger: quietS3Logger(),
  });

  const crossAccountBackend = new S3StateBackend(
    s3,
    { bucket, prefix },
    {
      region: bucketRegion,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        sessionToken: credentials.sessionToken,
      },
    }
  );

  return crossAccountBackend.getState(stackName, region, { readOnly: true });
}
