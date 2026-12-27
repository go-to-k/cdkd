import * as cdk from 'aws-cdk-lib';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** Must match PARAM_PATH in verify.sh. */
export const PARAMETER_PATH = '/cdkd-integ-6380/topic-display-name';

/** Must match DYNAMIC_PATH in verify.sh. */
export const DYNAMIC_PATH = '/cdkd-integ-8904/missing';

/** Must match MISSING_DEFAULT_PATH in verify.sh: never created. */
export const MISSING_DEFAULT_PATH = '/cdkd-integ-9468/missing-default';

/** A parent's `Parameters` give its SSM-typed parameter the key PARAMETER_PATH. */
class SuppliedKeyChild extends cdk.NestedStack {
  readonly topicArn: string;
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    const key = new cdk.CfnParameter(this, 'Key', {
      type: 'AWS::SSM::Parameter::Value<String>',
      default: MISSING_DEFAULT_PATH,
    });
    const topic = new sns.Topic(this, 'ChildTopic', {
      topicName: `${cdk.Stack.of(scope).stackName}-child-9468`,
      displayName: key.valueAsString,
    });
    this.topicArn = topic.topicArn;
  }
}

/** Reads Token, whose Default is a reference, only when the parent passes Mode=on. */
class SentTextChild extends cdk.NestedStack {
  readonly topicArn: string;
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    const mode = new cdk.CfnParameter(this, 'Mode', { default: 'off' });
    const token = new cdk.CfnParameter(this, 'Token', {
      default: `{{resolve:ssm:${PARAMETER_PATH}}}`,
    });
    const on = new cdk.CfnCondition(this, 'On', {
      expression: cdk.Fn.conditionEquals(mode.valueAsString, 'on'),
    });
    const topic = new sns.Topic(this, 'SentTextTopic', {
      topicName: `${cdk.Stack.of(scope).stackName}-child-9478`,
      displayName: cdk.Fn.conditionIf(on.logicalId, token.valueAsString, 'plain').toString(),
    });
    this.topicArn = topic.topicArn;
  }
}

/** covers: AWS::SNS::Topic, AWS::CloudFormation::Stack */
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
    if (process.env.CDKD_TEST_SUPPLIED === '1') {
      const child = new SuppliedKeyChild(this, 'Child', {
        parameters: { Key: PARAMETER_PATH },
      });
      new cdk.CfnOutput(this, 'ChildTopicArn', { value: child.topicArn });
    }
    if (process.env.CDKD_TEST_SENT_TEXT === '1') {
      const flag = new cdk.CfnParameter(this, 'Flag', { default: 'yes' });
      const useA = new cdk.CfnCondition(this, 'UseA', {
        expression: cdk.Fn.conditionEquals(flag.valueAsString, 'yes'),
      });
      const sent = new SentTextChild(this, 'SentText', {});
      // A whole-block Fn::If: the branch the parent's condition takes passes Mode=on.
      (sent.nestedStackResource as cdk.CfnStack).addPropertyOverride('Parameters', {
        'Fn::If': [useA.logicalId, { Mode: 'on' }, { Ref: 'AWS::NoValue' }],
      });
      new cdk.CfnOutput(this, 'SentTextTopicArn', { value: sent.topicArn });
    }
  }
}

export interface WriterProps extends cdk.StackProps {
  /** How the stack writes PARAMETER_PATH. */
  writer: 'parameter' | 'custom';
}

/** covers: AWS::SSM::Parameter, Custom::AWS */
export class SsmTypedParameterWriterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: WriterProps) {
    super(scope, id, props);
    if (props.writer === 'custom') {
      // No resource may spell the whole path: the diff must match the computed name.
      const split = PARAMETER_PATH.lastIndexOf('/') + 1;
      const last = new cdk.CfnParameter(this, 'Last', { default: PARAMETER_PATH.slice(split) });
      const name = `${PARAMETER_PATH.slice(0, split)}${last.valueAsString}`;
      new cr.AwsCustomResource(this, 'PutDisplayName', {
        installLatestAwsSdk: false,
        onCreate: {
          service: 'SSM',
          action: 'putParameter',
          parameters: { Name: name, Type: 'String', Value: 'written-by-the-same-run' },
          physicalResourceId: cr.PhysicalResourceId.of('cdkd-integ-8912'),
        },
        onDelete: {
          service: 'SSM',
          action: 'deleteParameter',
          parameters: { Name: name },
          ignoreErrorCodesMatching: '^ParameterNotFound$',
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: ['ssm:PutParameter', 'ssm:DeleteParameter'],
            resources: ['*'],
          }),
        ]),
      });
      return;
    }
    new ssm.StringParameter(this, 'DisplayName', {
      parameterName: PARAMETER_PATH,
      stringValue: 'written-by-the-same-run',
    });
  }
}
