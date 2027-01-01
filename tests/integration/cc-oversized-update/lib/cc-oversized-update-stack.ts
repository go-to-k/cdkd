import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as networkfirewall from 'aws-cdk-lib/aws-networkfirewall';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

/**
 * Each resource has a property longer than the 262,144 characters Cloud Control takes in one
 * update. CDKD_TEST_PHASE: `base`, `edit` (a few entries change), or `fail` (everything changes,
 * beside a queue AWS refuses).
 */
export class CcOversizedUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const version = { base: 1, edit: 2, fail: 3 }[phase];
    if (version === undefined) throw new Error(`unknown CDKD_TEST_PHASE: ${phase}`);
    const shift = { 1: 0, 2: 5, 3: 20_000 }[version]!;

    const hex = (n: number): string => n.toString(16).padStart(4, '0');
    new wafv2.CfnIPSet(this, 'Ips', {
      scope: 'REGIONAL',
      ipAddressVersion: 'IPV6',
      description: `list ${version}`,
      addresses: Array.from(
        { length: 7000 },
        (_, i) => `2001:0db8:0000:0000:aaaa:bbbb:cccc:${hex(0x1000 + i + shift)}/128`
      ),
    });

    const secret = new secretsmanager.Secret(this, 'Token', {
      generateSecretString: { excludePunctuation: true, passwordLength: 32 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const token = secret.secretValue.unsafeUnwrap();
    // Above the length a regular expression takes, and short enough for Cloud Control.
    new cloudwatch.CfnDashboard(this, 'Tokens', {
      dashboardBody: this.toJsonString({
        widgets: Array.from({ length: 60 }, (_, i) => ({
          type: 'text',
          x: (i % 4) * 6,
          y: 6 * Math.floor(i / 4),
          width: 6,
          height: 6,
          properties: {
            markdown: `# v${version} ${i}\n***\n${i === 1 ? token : ''}\n${'text '.repeat(140)}`,
          },
        })),
      }),
    });

    // verify.sh creates this secret: CloudFormation generates none of this length.
    const longSecret = cdk.SecretValue.secretsManager(`${this.stackName}-long`).unsafeUnwrap();
    new cloudwatch.CfnDashboard(this, 'LongSecret', {
      dashboardBody: this.toJsonString({
        widgets: [
          {
            ...{ type: 'text', x: 0, y: 0, width: 6, height: 6 },
            properties: { markdown: `# v${version}\n${longSecret}` },
          },
        ],
      }),
    });

    new cloudwatch.CfnDashboard(this, 'Board', {
      dashboardBody: JSON.stringify({
        widgets: Array.from({ length: 400 }, (_, i) => ({
          type: 'text',
          x: (i % 4) * 6,
          y: 6 * Math.floor(i / 4),
          width: 6,
          height: 6,
          properties: { markdown: `# v${version} service ${i}\n***\n${'text '.repeat(140)}` },
        })),
      }),
    });

    const rules = Array.from(
      { length: 2800 },
      (_, i) =>
        `alert tcp any any -> any any (msg:"v${version} rule ${i} ${'x'.repeat(60)}"; sid:${i + 1}; rev:${version};)`
    );
    new networkfirewall.CfnRuleGroup(this, 'Rules', {
      ruleGroupName: `${this.stackName}Rules`,
      type: 'STATEFUL',
      capacity: 3500,
      description: `rules ${version}`,
      ruleGroup: { rulesSource: { rulesString: rules.join('\n') } },
      tags: [{ key: 'Version', value: `v${version}` }],
    });

    if (phase === 'fail') {
      const refused = new sqs.CfnQueue(this, 'Refused', { messageRetentionPeriod: 1 });
      for (const child of this.node.children)
        if (child !== refused && child instanceof cdk.CfnResource) refused.addDependency(child);
    }
  }
}
