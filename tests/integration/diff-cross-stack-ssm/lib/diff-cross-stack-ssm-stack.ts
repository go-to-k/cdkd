import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const mode = process.env.CDKD_TEST_UPDATE ?? '';
const moved = mode === 'moved' || mode === 'dropped';
const prefix = `cdkd-9284-${process.env.CDKD_INTEG_RUN_ID ?? 'local'}`;
const path = (name: string): string => `/${prefix}/${name}`;
const reference = (name: string): string =>
  new cdk.CfnDynamicReference(cdk.CfnDynamicReferenceService.SSM, path(name)).toString();

/** covers: AWS::SSM::Parameter */
export class SsmWriterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const write = (name: string, before: string, after: string): void => {
      new ssm.StringParameter(this, name, {
        parameterName: path(name),
        stringValue: moved ? after : before,
      });
    };
    write('cidr', '10.0.0.0/16', '0.0.0.0/0');
    write('topic', `${prefix}-a`, `${prefix}-b`);
    if (mode !== 'dropped') {
      write('queue', `${prefix}-a`, `${prefix}-b`);
      new cdk.CfnOutput(this, 'Label', { value: 'label', exportName: `${prefix}-label` });
    }
  }
}

/**
 * Reads the writer's values by name only, as apps that hand values over through SSM do.
 *
 * covers: AWS::EC2::VPC, AWS::EC2::SecurityGroup, AWS::SNS::Topic, AWS::SQS::Queue, AWS::CloudFormation::Stack
 */
export class SsmReaderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
    new ec2.CfnSecurityGroup(this, 'Group', {
      groupDescription: 'cdkd diff cross-stack ssm integ',
      groupName: prefix,
      vpcId: vpc.ref,
      securityGroupIngress: [
        {
          ipProtocol: 'tcp',
          fromPort: 443,
          toPort: 443,
          cidrIp: ssm.StringParameter.valueForStringParameter(this, path('cidr')),
        },
      ],
    });
    new sns.CfnTopic(this, 'Topic', {
      topicName: ssm.StringParameter.valueForStringParameter(this, path('topic')),
    });
    new sqs.CfnQueue(this, 'Queue', { queueName: reference('queue') });
    new ssm.CfnParameter(this, 'Imported', {
      type: 'String',
      name: path('imported'),
      value: cdk.Fn.importValue(`${prefix}-label`),
    });

    const own = new ssm.CfnParameter(this, 'Own', {
      type: 'String',
      name: path('own'),
      value: `${prefix}-nested-${moved ? 'b' : 'a'}`,
    });
    const nested = new cdk.NestedStack(this, 'Nested', {
      parameters: { Generation: moved ? '2' : '1' },
    });
    const generation = new cdk.CfnParameter(nested, 'Generation');
    new sqs.CfnQueue(nested, 'NestedQueue', {
      queueName: reference('own'),
      tags: [{ key: 'generation', value: generation.valueAsString }],
    });
    nested.node.addDependency(own);
  }
}
