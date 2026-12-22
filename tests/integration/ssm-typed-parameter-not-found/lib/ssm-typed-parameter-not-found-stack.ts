import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** Must match PARAM_PATH in verify.sh. */
export const PARAMETER_PATH = '/cdkd-integ-6380/topic-display-name';

/** Must match DYNAMIC_PATH in verify.sh. */
export const DYNAMIC_PATH = '/cdkd-integ-8904/missing';

/** covers: AWS::SNS::Topic */
export class SsmTypedParameterNotFoundStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const mode = process.env.CDKD_TEST_REFERENCE;
    const topic = new sns.Topic(this, 'Topic', {
      displayName: ssm.StringParameter.valueForStringParameter(this, PARAMETER_PATH),
    });
    if (mode === 'ssm' || mode === 'secretsmanager') {
      new sns.Topic(this, 'DynamicTopic', {
        displayName:
          mode === 'ssm'
            ? `{{resolve:ssm:${DYNAMIC_PATH}}}`
            : `{{resolve:secretsmanager:${DYNAMIC_PATH}:SecretString}}`,
      });
    }
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}

/** covers: AWS::SSM::Parameter */
export class SsmTypedParameterWriterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'DisplayName', {
      parameterName: PARAMETER_PATH,
      stringValue: 'written-by-the-same-run',
    });
  }
}
