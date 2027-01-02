import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::SNS::Topic */
export class TopicStack extends cdk.Stack {
  readonly topic: sns.Topic;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    this.topic = new sns.Topic(this, 'Topic');
  }
}

export interface ParamStackProps extends cdk.StackProps {
  readonly parameterName: string;
  readonly value: string;
}

/** covers: AWS::SSM::Parameter */
export class ParamStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ParamStackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'Param', {
      parameterName: props.parameterName,
      stringValue: props.value,
    });
  }
}
