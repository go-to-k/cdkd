import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sns from 'aws-cdk-lib/aws-sns';

export class SchemaV15ToV16MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const tail = cdk.Fn.select(2, cdk.Fn.split('/', cdk.Aws.STACK_ID));

    const param = new ssm.StringParameter(this, 'Param', {
      parameterName: `/cdkd-schema-v15-v16/${tail}`,
      stringValue: update ? 'two' : 'one',
      simpleName: false,
    });
    (param.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Param');

    const topic = new sns.Topic(this, 'Topic', {
      topicName: `cdkd-schema-v15-v16-${tail}`,
    });
    (topic.node.defaultChild as sns.CfnTopic).overrideLogicalId('Topic');

    new cdk.CfnOutput(this, 'StackIdOut', { value: cdk.Aws.STACK_ID });
  }
}
