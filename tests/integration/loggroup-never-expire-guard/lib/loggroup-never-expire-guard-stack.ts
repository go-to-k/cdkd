import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';

// INFINITE synthesizes no RetentionInDays (omitting `retention` gives TWO_YEARS). StringRetLg
// stays empty so only its recorded retention can refuse.
export class LoggroupNeverExpireGuardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const renamed = (process.env.CDKD_TEST_UPDATE ?? '').includes('rename');

    const dataLg = new logs.LogGroup(this, 'DataLg', {
      logGroupName: renamed
        ? '/cdkd-integ/never-expire-guard/data-renamed'
        : '/cdkd-integ/never-expire-guard/data',
      retention: logs.RetentionDays.INFINITE,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const emptyLg = new logs.LogGroup(this, 'EmptyLg', {
      logGroupName: '/cdkd-integ/never-expire-guard/empty',
      retention: logs.RetentionDays.INFINITE,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const stringRetLg = new logs.CfnLogGroup(this, 'StringRetLg', {
      logGroupName: '/cdkd-integ/never-expire-guard/string-retention',
    });
    // A STRING on purpose; addPropertyOverride bypasses the numeric `retentionInDays` typing.
    stringRetLg.addPropertyOverride('RetentionInDays', '30');
    stringRetLg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'DataLgName', { value: dataLg.logGroupName });
    new cdk.CfnOutput(this, 'EmptyLgName', { value: emptyLg.logGroupName });
    new cdk.CfnOutput(this, 'StringRetLgName', { value: stringRetLg.ref });
  }
}
