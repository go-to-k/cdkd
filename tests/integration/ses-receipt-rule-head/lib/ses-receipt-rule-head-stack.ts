import * as cdk from 'aws-cdk-lib';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * Three chained receipt rules in a rule set that is never activated.
 *
 * `CDKD_TEST_PHASE`: `initial`, `detach` (Third loses `After`, nothing else), `detach-change` (Third
 * loses `After` and changes `ScanEnabled`), `drop-first` (First is removed, so Second loses `After`).
 * `CDKD_TEST_FAIL=true` adds a queue AWS refuses, created after every rule is updated.
 */
export class SesReceiptRuleHeadStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'initial';

    const ruleSet = new ses.ReceiptRuleSet(this, 'Set', {
      receiptRuleSetName: 'cdkd-ses-receipt-rule-head',
    });
    const rules: ses.ReceiptRule[] = [];
    if (phase !== 'drop-first') rules.push(ruleSet.addRule('First', { enabled: false }));
    rules.push(ruleSet.addRule('Second', { enabled: false }));
    const third = ruleSet.addRule('Third', {
      enabled: false,
      scanEnabled: phase === 'detach-change',
    });
    rules.push(third);
    if (phase === 'detach' || phase === 'detach-change') {
      (third.node.defaultChild as ses.CfnReceiptRule).addPropertyDeletionOverride('After');
    }

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
      for (const rule of rules) failing.node.addDependency(rule);
    }
  }
}
