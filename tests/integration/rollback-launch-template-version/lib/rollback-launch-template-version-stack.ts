import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EC2::LaunchTemplate
 * covers: AWS::EC2::Instance
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::StepFunctions::StateMachine
 * covers: AWS::StepFunctions::StateMachineVersion
 *
 * `LT_VERSION_HOPS` changes the launch template and the state machine in place.
 * `LT_VERSION_FAIL=true` adds a queue AWS refuses, after both and the group and before the instance
 * and the state machine version: those two are never touched. `LT_VERSION_ANOTHER=true` adds a new
 * reader of each and changes another property of the group.
 */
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
    const published = {
      stateMachineArn: machine.attrArn,
      stateMachineRevisionId: machine.attrStateMachineRevisionId,
    };
    const version = new stepfunctions.CfnStateMachineVersion(this, 'SmVersion', published);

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
      instance.addDependency(failing);
      version.addDependency(failing);
    }

    new cdk.CfnOutput(this, 'LtVersion', { value: launchTemplate.attrLatestVersionNumber });
  }
}
