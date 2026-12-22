import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 * SDK-route properties only. `cdkd-lgffo-a` prefixes `cdkd-lgffo-a-b` on purpose: prefix reads
 * must pick the exact name.
 */
export class LogsLogGroupFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new logs.CfnLogGroup(this, 'BaseLogGroup', { logGroupName: 'cdkd-lgffo-base' });

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      new logs.CfnLogGroup(this, 'OrphanA', {
        logGroupName: `cdkd-lgffo-a${suffix}`,
        retentionInDays: 7,
      });
      new logs.CfnLogGroup(this, 'OrphanC', {
        logGroupName: `cdkd-lgffo-c${suffix}`,
        retentionInDays: 7,
      });
    }
  }
}
