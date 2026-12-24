import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export interface ProducerStackProps extends cdk.StackProps {
  topicName: string;
  exportName: string;
}

/** Exports the ARN of a topic whose rename replaces it, so the export's value moves. */
export class ProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ProducerStackProps) {
    super(scope, id, props);
    const topic = new sns.CfnTopic(this, 'Topic', { topicName: props.topicName });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.ref, exportName: props.exportName });
  }
}

/**
 * Holds each producer's export in a parameter, by name, so CDK adds no stack dependency.
 *
 * covers: AWS::SSM::Parameter
 */
export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    for (const name of ['Exported', 'Orphaned', 'Other']) {
      new ssm.CfnParameter(this, `${name}Param`, {
        name: `/cdkd/stale-import-integ/${name.toLowerCase()}`,
        type: 'String',
        value: cdk.Fn.importValue(`CdkdStaleImport${name}Topic`),
      });
    }
  }
}
