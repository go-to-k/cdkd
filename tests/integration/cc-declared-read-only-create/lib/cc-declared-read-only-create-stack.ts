import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as msk from 'aws-cdk-lib/aws-msk';
import * as resolver from 'aws-cdk-lib/aws-route53resolver';
import type { Construct } from 'constructs';

/**
 * Every resource declares a value its schema marks read-only. RO_PHASE: 1 creates, 2 changes only
 * the read-only values, 3 also renames the alarm, which replaces it.
 */
export class CcDeclaredReadOnlyCreateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = Number(process.env.RO_PHASE ?? '1');
    const value = phase === 1 ? 'one' : 'two';

    const app = new appconfig.CfnApplication(this, 'App', { name: 'cdkd-roc-app' });
    app.addPropertyOverride('ApplicationId', phase === 1 ? 'abc1111' : 'abc2222');

    const alarm = new cloudwatch.CfnCompositeAlarm(this, 'Alarm', {
      alarmName: phase === 3 ? 'cdkd-roc-alarm-b' : 'cdkd-roc-alarm-a',
      alarmRule: 'FALSE',
    });
    alarm.addPropertyOverride('Arn', `arn:declared:${value}`);

    new msk.CfnConfiguration(this, 'Kafka', {
      name: 'cdkd-roc-kafka',
      serverProperties: 'auto.create.topics.enable=true',
      latestRevision: { revision: phase === 1 ? 7 : 8, description: `declared-${value}` },
    });

    const [first, second] = ['a', 'b'].map(
      (suffix) =>
        new resolver.CfnFirewallDomainList(this, `Domains${suffix.toUpperCase()}`, {
          name: `cdkd-roc-domains-${suffix}`,
          domains: ['example.com'],
        })
    );
    new resolver.CfnFirewallRuleGroup(this, 'Rules', {
      name: 'cdkd-roc-rules',
      firewallRules: [
        {
          action: 'ALLOW',
          priority: 1,
          firewallDomainListId: first!.ref,
          firewallThreatProtectionId: `declared-${value}`,
        },
        { action: 'ALERT', priority: 2, firewallDomainListId: second!.ref },
      ],
    });
  }
}
