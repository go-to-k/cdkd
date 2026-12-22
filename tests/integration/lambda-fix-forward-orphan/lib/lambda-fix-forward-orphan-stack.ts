import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * Use only properties the Lambda SDK provider handles (must stay provisionedBy=sdk); inline code,
 * as the restricted role has no asset access.
 */
export class LambdaFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const execRole = new iam.CfnRole(this, 'ExecRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });

    const fn = (
      logicalId: string,
      functionName: string,
      recursiveLoop: boolean,
      reservedConcurrency = false
    ): void => {
      new lambda.CfnFunction(this, logicalId, {
        functionName,
        role: execRole.attrArn,
        runtime: 'nodejs22.x',
        handler: 'index.handler',
        code: { zipFile: 'exports.handler = async () => ({});' },
        ...(recursiveLoop && { recursiveLoop: 'Allow' }),
        ...(reservedConcurrency && { reservedConcurrentExecutions: 1 }),
      });
    };

    fn('BaseFn', 'cdkd-lffo-base', false);

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      fn('OrphanA', `cdkd-lffo-a${suffix}`, true);
      fn('OrphanC', `cdkd-lffo-c${suffix}`, true);
      // Reserved concurrency only on the failed CREATE; the `-b` function drops it so no account's
      // unreserved floor can refuse the run.
      fn('OrphanD', `cdkd-lffo-d${suffix}`, true, suffix === '');
    }
  }
}
