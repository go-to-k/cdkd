import * as cdk from 'aws-cdk-lib';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

export class Route53RecordTakeoverStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const taken = process.env.CDKD_TEST_TAKEN === 'true';
    const zoneName = `cdkd-integ-takeover-${this.account}.com`;
    const zone = new route53.PublicHostedZone(this, 'Zone', { zoneName });

    // deleteExisting deletes the live record before this construct creates its own.
    const txt = (constructId: string, recordName: string, value: string): route53.TxtRecord =>
      new route53.TxtRecord(this, constructId, {
        zone,
        recordName,
        values: [value],
        ttl: cdk.Duration.seconds(60),
        deleteExisting: true,
      });
    const grouped = (recordName: string): route53.CfnRecordSetGroup.RecordSetProperty => ({
      name: `${recordName}.${zoneName}`,
      type: 'TXT',
      ttl: '60',
      resourceRecords: ['"one"'],
    });

    // The same record name and type under a renamed construct.
    const same = txt(taken ? 'SameRenamed' : 'Same', 'same', 'one');
    const changed = txt(taken ? 'ChangedRenamed' : 'Changed', 'changed', taken ? 'two' : 'one');

    // A group that keeps one member and hands the other to a record of its own.
    const shrinking = new route53.CfnRecordSetGroup(this, 'Shrinking', {
      hostedZoneId: zone.hostedZoneId,
      recordSets: [grouped('kept'), ...(taken ? [] : [grouped('handed')])],
    });
    if (taken) {
      // The group's update runs after the record it gives up is live again.
      shrinking.node.addDependency(txt('HandedOver', 'handed', 'two'));
      txt('WholeOver', 'whole', 'two');
      // The group's logical id, now a record of its own.
      const swapped = txt('SwappedOver', 'swapped', 'two');
      (swapped.node.defaultChild as route53.CfnRecordSet).overrideLogicalId('Swapped');
    } else {
      // allow-mode-gated-drop: the taken phase hands this group's only record to WholeOver.
      new route53.CfnRecordSetGroup(this, 'Whole', {
        hostedZoneId: zone.hostedZoneId,
        recordSets: [grouped('whole')],
      });
      new route53.CfnRecordSetGroup(this, 'Swapped', {
        hostedZoneId: zone.hostedZoneId,
        recordSets: [grouped('swapped')],
      });
    }

    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE.
    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
      failing.node.addDependency(same, changed, shrinking);
      for (const id of ['HandedOver', 'WholeOver', 'SwappedOver']) {
        const over = this.node.tryFindChild(id);
        if (over) failing.node.addDependency(over);
      }
    }
  }
}
