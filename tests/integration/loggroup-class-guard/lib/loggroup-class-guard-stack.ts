import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';

// Log groups are explicitly named so verify.sh can unprotect and delete them by prefix even
// without state.
export class LoggroupClassGuardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '')
      .split(',')
      .map((m) => m.trim())
      .filter((m) => m.length > 0);

    const toInfrequentAccess = modes.includes('true');
    const deletionProtection = modes.includes('protect');
    const renamed = modes.includes('rename');

    const lg = new logs.LogGroup(this, 'ClassLg', {
      // Keep in sync with `LG_NAME` / `LG_RENAMED` in verify.sh; both must stay under the swept
      // prefix.
      logGroupName: renamed
        ? '/cdkd-integ/loggroup-class-guard/renamed'
        : '/cdkd-integ/loggroup-class-guard/class',
      retention: logs.RetentionDays.ONE_DAY,
      logGroupClass: toInfrequentAccess
        ? logs.LogGroupClass.INFREQUENT_ACCESS
        : logs.LogGroupClass.STANDARD,
      // Explicit `false`, never omitted: an absent key and `false` are different inputs to the
      // guard.
      deletionProtectionEnabled: deletionProtection,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Keep in sync with `LG_CC` in verify.sh (under the swept prefix).
    const ccName = '/cdkd-integ/loggroup-class-guard/cc';
    const cc = new logs.CfnLogGroup(this, 'CcLg', {
      logGroupName: ccName,
      retentionInDays: 1,
      logGroupClass: modes.includes('ccremove') ? undefined : 'INFREQUENT_ACCESS',
    });
    cc.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // ResourcePolicyDocument (bare policy document) is unwired in the SDK provider, which keeps
    // CcLg on Cloud Control.
    cc.addPropertyOverride('ResourcePolicyDocument', {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: this.account },
          Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          Resource: `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${ccName}`,
        },
      ],
    });

    new cdk.CfnOutput(this, 'LgName', { value: lg.logGroupName });
  }
}
