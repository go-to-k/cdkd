import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 * A phase that must update the log group needs a retention or policy change: a NO_CHANGE deploy
 * never calls the provider or re-routes.
 */
const RETENTION_BY_PHASE: Record<string, number> = {
  base: 1,
  badpolicy: 1,
  drop: 3,
  rebase: 5,
  allowdrop: 7,
  // Must keep `allowdrop`'s retention: `allowmeta` may differ by the policy attribute alone.
  allowmeta: 7,
  dropagain: 14,
  ap: 14,
  aptag: 14,
};

const ACCESS_POINT_PHASES = new Set(['ap', 'aptag']);

const PHASES_WITH_DROP = new Set([
  'drop',
  'allowdrop',
  'allowmeta',
  'dropagain',
  'ap',
  'aptag',
]);

export const POLICY_SID = 'CdkdSdkToCcAutoroute';

export class SdkToCcAutorouteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const logGroupName = `${this.stackName}-log-group`;

    const logGroup = new logs.CfnLogGroup(this, 'AutorouteLogGroup', {
      logGroupName,
      retentionInDays: RETENTION_BY_PHASE[phase] ?? 1,
    });

    if (phase === 'other') {
      new logs.CfnLogGroup(this, 'OtherLogGroup', {
        logGroupName: process.env.CDKD_TEST_OTHER_NAME!,
        retentionInDays: 3,
      });
    }
    if (PHASES_WITH_DROP.has(phase) || phase === 'held') {
      const policyTarget = phase === 'held'
        ? new logs.CfnLogGroup(this, 'OtherLogGroup', { logGroupName, retentionInDays: 3 })
        : logGroup;
      policyTarget.addPropertyOverride('ResourcePolicyDocument', {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: POLICY_SID,
            Effect: 'Allow',
            // A log-group resource policy rejects an ARN principal; use the bare account ID.
            Principal: { AWS: this.account },
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            Resource: `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${logGroupName}:*`,
          },
        ],
      });
    }

    if (phase === 'badpolicy') {
      // Must be an object to pass cdkd's shape pre-flight, yet invalid so Cloud Control refuses
      // the update.
      logGroup.addPropertyOverride('ResourcePolicyDocument', {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'logs:PutLogEvents' }],
      });
    }

    if (phase === 'allowmeta') {
      logGroup.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
    }

    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.ref });

    if (ACCESS_POINT_PHASES.has(phase)) {
      const clientToken = process.env.CDKD_TEST_CLIENT_TOKEN;
      if (!clientToken) {
        throw new Error(`phase ${phase} needs CDKD_TEST_CLIENT_TOKEN (set by verify.sh)`);
      }
      // Tag value must be the stack name: verify.sh's cleanup sweeps by it and must not reach
      // other stacks.
      const fixtureTag = { key: 'cdkd-integ-fixture', value: this.stackName };
      const fileSystem = new efs.CfnFileSystem(this, 'CreateOnlyFileSystem', {
        encrypted: true,
        fileSystemTags: [fixtureTag],
      });
      fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      const accessPoint = new efs.CfnAccessPoint(this, 'CreateOnlyAccessPoint', {
        fileSystemId: fileSystem.ref,
        clientToken,
        accessPointTags: [fixtureTag, { key: 'Name', value: `${this.stackName}-${phase}` }],
      });
      new cdk.CfnOutput(this, 'AccessPointId', { value: accessPoint.ref });
    }
  }
}
