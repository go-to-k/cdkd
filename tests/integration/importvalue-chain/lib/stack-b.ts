import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class StackB extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const importedTopicArn = cdk.Fn.importValue('ChainTopicArn');

    new ssm.StringParameter(this, 'ImportedTopicArnParam', {
      parameterName: '/cdkd-integ/importvalue-chain/b-imported-topic-arn',
      stringValue: importedTopicArn,
      description:
        'Stores the topic ARN Stack B imported from Stack A via ' +
        'Fn::ImportValue. Its state.imports[] entry makes A undeletable ' +
        'while B is deployed (chained strong reference).',
    });

    const derived = cdk.Fn.sub('derived::${TopicArn}::from-b', {
      TopicArn: importedTopicArn,
    });

    new cdk.CfnOutput(this, 'ChainDerivedValueOutput', {
      value: derived,
      exportName: 'ChainDerivedValue',
      description:
        'Re-exported by Stack B; derived from the value B imported from ' +
        'Stack A. Imported by Stack C via Fn::ImportValue. This is the ' +
        'transitive link in the A -> B -> C chain.',
    });
  }
}
