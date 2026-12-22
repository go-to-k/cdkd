import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Deployed by release 0.297.0, then unchanged by this binary. `TopicName` must stay a literal copy
 * of the value.
 */
export class NoechoValueArmStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const value = process.env['CDKD_TEST_NOECHO_VALUE_ARM_NAME'] ?? 'cdkd-noecho-value-arm-unset';
    const name = new cdk.CfnParameter(this, 'NoEchoValueArmName', {
      type: 'String',
      default: value,
    });
    // CDK emits only the boolean; the declaration is rewritten to the string.
    const declaration = name as unknown as { _toCloudFormation(): unknown };
    const synthesize = declaration._toCloudFormation.bind(name);
    declaration._toCloudFormation = () => {
      const out = synthesize() as { Parameters: Record<string, Record<string, unknown>> };
      for (const body of Object.values(out.Parameters)) body['NoEcho'] = 'true';
      return out;
    };
    const topic = new sns.CfnTopic(this, 'NoEchoValueArmTopic', {
      topicName: value,
      displayName: name.valueAsString,
    });
    new ssm.CfnParameter(this, 'NoEchoValueArmReader', {
      name: process.env['CDKD_TEST_NOECHO_VALUE_ARM_READER'] ?? '/cdkd-test/noecho-value-arm/unset',
      type: 'String',
      value: topic.attrTopicArn,
      description: process.env['CDKD_TEST_NOECHO_VALUE_ARM_EDIT'] === 'true' ? 'edited' : 'initial',
    });
  }
}
