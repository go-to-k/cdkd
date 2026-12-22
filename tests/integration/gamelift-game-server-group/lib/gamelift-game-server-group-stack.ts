import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as gamelift from 'aws-cdk-lib/aws-gamelift';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export class GameLiftGameServerGroupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const removing = process.env.CDKD_TEST_REMOVAL === 'true';
    const subnets = (process.env.CDKD_GSG_SUBNETS ?? '').split(',').filter((s) => s !== '');
    if (subnets.length < 1) {
      throw new Error('CDKD_GSG_SUBNETS must name at least one subnet id (comma-separated)');
    }

    const role = new iam.Role(this, 'GsgRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('gamelift.amazonaws.com'),
        new iam.ServicePrincipal('autoscaling.amazonaws.com')
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('GameLiftGameServerGroupPolicy'),
      ],
    });

    const launchTemplate = new ec2.CfnLaunchTemplate(this, 'GsgLaunchTemplate', {
      launchTemplateData: {
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      },
    });

    const group = new gamelift.CfnGameServerGroup(this, 'Gsg', {
      gameServerGroupName: `${this.stackName}-gsg`,
      roleArn: role.roleArn,
      minSize: 0,
      maxSize: 1,
      launchTemplate: {
        launchTemplateId: launchTemplate.ref,
        version: launchTemplate.attrLatestVersionNumber,
      },
      instanceDefinitions: [
        // GameLift takes a weight on every instance definition or on none.
        { instanceType: 'c5.large', weightedCapacity: '1' },
        { instanceType: 'm5.large', weightedCapacity: '2' },
      ],
      vpcSubnets: subnets,
      ...(!removing && {
        balancingStrategy: updating ? 'ON_DEMAND_ONLY' : 'SPOT_PREFERRED',
        gameServerProtectionPolicy: updating ? 'FULL_PROTECTION' : 'NO_PROTECTION',
        tags: [{ key: 'cdkd-integ', value: updating ? 'updated' : 'initial' }],
      }),
      ...((updating || removing) && { deleteOption: 'RETAIN' }),
    });

    if (process.env.CDKD_TEST_NO_ROLE === 'true') group.addPropertyDeletionOverride('RoleArn');

    new cdk.CfnOutput(this, 'GameServerGroupArn', { value: group.attrGameServerGroupArn });
    new cdk.CfnOutput(this, 'AutoScalingGroupArn', { value: group.attrAutoScalingGroupArn });
  }
}
