import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::SSM::Document */
export class SsmDocumentReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const marker = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1';
    const kept = process.env.CDKD_TEST_VERSION_REMOVAL === 'true';
    const namedVersion = process.env.CDKD_TEST_NAMED_VERSION || marker;
    const namedContent = process.env.CDKD_TEST_NAMED_CONTENT || namedVersion;
    const content = (label: string, run = marker) => ({
      schemaVersion: '2.2',
      description: `cdkd integ ${label} document`,
      mainSteps: [
        {
          action: 'aws:runShellScript',
          name: 'run',
          inputs: { runCommand: [`echo cdkd-${label}-${run}`] },
        },
      ],
    });
    const tags = [{ key: 'cdkd-integ', value: this.stackName }];

    // Deliberately no `name` or `updateMethod`, to exercise the default Replace.
    const unnamed = new ssm.CfnDocument(this, 'DocUnnamed', {
      documentType: 'Command',
      content: content('unnamed'),
      tags,
    });

    const named = new ssm.CfnDocument(this, 'DocNamed', {
      documentType: 'Command',
      name: `${this.stackName}-named`,
      updateMethod: 'NewVersion',
      content: content('named', namedContent),
      versionName: kept ? undefined : `release-${namedVersion}`,
      targetType: kept ? undefined : '/AWS::SSM::ManagedInstance',
      tags,
    });

    if (process.env.CDKD_TEST_NAMED_STRING === 'true') {
      // Compact text (the L1 takes no string): cdkd indents an object, so the two never hash the same.
      named.addPropertyOverride('Content', JSON.stringify(content('named', namedContent)));
    }

    if (process.env.CDKD_TEST_NAMED_REFUSED === 'true') {
      // No such action: AWS refuses the update with InvalidDocumentContent, after the tag landed.
      named.addPropertyOverride('Tags', [
        { Key: 'cdkd-integ', Value: this.stackName },
        { Key: 'cdkd-9683', Value: 'refused' },
      ]);
      const refused = JSON.stringify(content('named', namedContent));
      named.addPropertyOverride('Content', refused.replace('aws:runShellScript', 'aws:noSuchAction'));
    }

    if (process.env.CDKD_TEST_FAIL === 'true') {
      // AWS refuses the retention period; after the document, so its new version exists by then.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
      failing.node.addDependency(named);
    }

    const requiring = new ssm.CfnDocument(this, 'DocRequires', {
      documentType: 'Command',
      content: content('requires', 'v1'),
      requires: [{ name: named.ref }],
      tags: [...tags, { key: 'cdkd-8052', value: marker }],
    });

    new cdk.CfnOutput(this, 'UnnamedDocumentName', { value: unnamed.ref });
    new cdk.CfnOutput(this, 'RequiresDocumentName', { value: requiring.ref });
    new cdk.CfnOutput(this, 'NamedDocumentName', { value: named.ref });
  }
}
