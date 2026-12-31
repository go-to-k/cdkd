import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as msk from 'aws-cdk-lib/aws-msk';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EC2::LaunchTemplate
 * covers: AWS::EC2::Instance
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::StepFunctions::StateMachine
 * covers: AWS::StepFunctions::StateMachineVersion
 * covers: AWS::SSM::Parameter
 * covers: AWS::MSK::Configuration
 * covers: AWS::SQS::Queue
 *
 * `LT_VERSION_HOPS` changes the launch template, the state machine and the MSK
 * configuration in place.
 * `LT_VERSION_FAIL=true` adds a queue AWS refuses, after everything it updates and before the
 * instance and the state machine version: those two are never touched. `LT_VERSION_ANOTHER=true` adds a new
 * reader of the first two and changes another property of the group. `LT_VERSION_TAG` tags the state machine,
 * which makes no revision.
 */
export const EXPORT_NAME = 'cdkd-rollback-launch-template-version';

export class RollbackLaunchTemplateVersionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const subnetId = vpc.publicSubnets[0]!.subnetId;

    const hops = process.env['LT_VERSION_HOPS'] ?? '2';
    const another = process.env['LT_VERSION_ANOTHER'] === 'true';
    const launchTemplate = new ec2.CfnLaunchTemplate(this, 'Lt', {
      launchTemplateData: {
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
        instanceType: 't3.micro',
        metadataOptions: {
          httpTokens: 'required',
          httpPutResponseHopLimit: Number(hops),
        },
      },
    });
    const latest = {
      launchTemplateId: launchTemplate.ref,
      version: launchTemplate.attrLatestVersionNumber,
    };
    const group = new autoscaling.CfnAutoScalingGroup(this, 'Asg', {
      minSize: '0',
      maxSize: another ? '1' : '0',
      desiredCapacity: '0',
      vpcZoneIdentifier: [subnetId],
      launchTemplate: latest,
    });
    const instance = new ec2.CfnInstance(this, 'Inst', { subnetId, launchTemplate: latest });
    // verify.sh finds a leftover instance by this tag.
    cdk.Tags.of(instance).add('cdkd-fixture', 'rollback-launch-template-version');

    const machine = new stepfunctions.CfnStateMachine(this, 'Sm', {
      roleArn: new iam.Role(this, 'SmRole', {
        assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
      }).roleArn,
      definitionString: JSON.stringify({
        Comment: `hops ${hops}`,
        StartAt: 'Done',
        States: { Done: { Type: 'Succeed' } },
      }),
    });
    const tag = process.env['LT_VERSION_TAG'];
    if (tag) cdk.Tags.of(machine).add('edit', tag);
    const published = {
      stateMachineArn: machine.attrArn,
      stateMachineRevisionId: machine.attrStateMachineRevisionId,
    };
    const version = new stepfunctions.CfnStateMachineVersion(this, 'SmVersion', published);

    // The queue stands for an MSK cluster, whose `ConfigurationInfo.Revision` reads the same number.
    const kafka = new msk.CfnConfiguration(this, 'Kafka', {
      name: 'cdkd-rollback-launch-template-version',
      serverProperties: `num.partitions=${hops}`,
    });
    const kafkaReader = new sqs.CfnQueue(this, 'KafkaReader', {
      delaySeconds: cdk.Token.asNumber(kafka.getAtt('LatestRevision.Revision')),
    });

    if (another) {
      new autoscaling.CfnAutoScalingGroup(this, 'NewAsg', {
        minSize: '0',
        maxSize: '0',
        desiredCapacity: '0',
        vpcZoneIdentifier: [subnetId],
        launchTemplate: latest,
      });
      new stepfunctions.CfnStateMachineVersion(this, 'NewSmVersion', published);
    }

    if (process.env['LT_VERSION_FAIL'] === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 10 });
      failing.addDependency(group);
      failing.addDependency(machine);
      failing.addDependency(kafkaReader);
      instance.addDependency(failing);
      version.addDependency(failing);
    }

    new cdk.CfnOutput(this, 'LtVersion', {
      value: launchTemplate.attrLatestVersionNumber,
      exportName: EXPORT_NAME,
    });
  }
}

/** Imports the launch template version the other stack exports. */
export class LaunchTemplateVersionConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.CfnParameter(this, 'Imported', {
      type: 'String',
      value: cdk.Fn.importValue(EXPORT_NAME),
    });
  }
}
