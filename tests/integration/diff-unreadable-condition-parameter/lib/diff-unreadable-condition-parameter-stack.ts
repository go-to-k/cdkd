import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const prefix = `cdkd-9949-${process.env.CDKD_INTEG_RUN_ID ?? 'local'}`;
/** More names than one GetParameters call takes. */
export const SETTINGS = 12;

/**
 * The role a CI job runs `cdkd diff` with. verify.sh narrows it per session.
 *
 * covers: AWS::IAM::Role
 */
export class ReaderRoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new iam.CfnRole(this, 'Reader', {
      roleName: `${prefix}-reader`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:root` },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      managedPolicyArns: [`arn:${cdk.Aws.PARTITION}:iam::aws:policy/ReadOnlyAccess`],
    });
  }
}

/**
 * A feature switched per environment by an SSM parameter that verify.sh owns.
 *
 * covers: AWS::SQS::Queue, AWS::IAM::ManagedPolicy, AWS::SSM::Parameter, AWS::CloudFormation::Stack
 */
export class UnreadableConditionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const mode = ssm.StringParameter.valueForStringParameter(this, `/${prefix}/mode`);
    const isOn = new cdk.CfnCondition(this, 'IsOn', {
      expression: cdk.Fn.conditionEquals(mode, 'on'),
    });
    const gated = new sqs.CfnQueue(this, 'Gated', { queueName: `${prefix}-gated` });
    gated.cfnOptions.condition = isOn;
    new sqs.CfnQueue(this, 'Renamed', {
      queueName: cdk.Fn.conditionIf(isOn.logicalId, `${prefix}-a`, `${prefix}-b`).toString(),
    });
    new iam.CfnManagedPolicy(this, 'Access', {
      managedPolicyName: `${prefix}-access`,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: cdk.Fn.conditionIf(isOn.logicalId, 's3:GetObject', 's3:*'),
            Resource: `arn:${cdk.Aws.PARTITION}:s3:::${prefix}-none/*`,
          },
        ],
      },
    });

    const settings = Array.from({ length: SETTINGS }, (_, i) =>
      ssm.StringParameter.valueForStringParameter(this, `/${prefix}/setting-${i}`)
    );
    new ssm.CfnParameter(this, 'Settings', {
      type: 'String',
      name: `/${prefix}/joined`,
      value: cdk.Fn.join(',', settings),
    });

    const nested = new cdk.NestedStack(this, 'Nested', { parameters: { Mode: mode } });
    const passed = new cdk.CfnParameter(nested, 'Mode');
    const nestedOn = new cdk.CfnCondition(nested, 'NestedOn', {
      expression: cdk.Fn.conditionEquals(passed.valueAsString, 'on'),
    });
    new sqs.CfnQueue(nested, 'Kept', { queueName: `${prefix}-nested-kept` });
    const nestedGated = new sqs.CfnQueue(nested, 'NestedGated', {
      queueName: `${prefix}-nested-gated`,
    });
    nestedGated.cfnOptions.condition = nestedOn;

    const gatedNested = new cdk.NestedStack(this, 'GatedNested');
    (gatedNested.nestedStackResource as cdk.CfnStack).cfnOptions.condition = isOn;
    new iam.CfnManagedPolicy(gatedNested, 'NestedAccess', {
      managedPolicyName: `${prefix}-nested-access`,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Action: 's3:*', Resource: `arn:${cdk.Aws.PARTITION}:s3:::${prefix}-none/*` },
        ],
      },
    });
    new cdk.CfnOutput(this, 'Gate', { value: 'on', condition: isOn });
  }
}
