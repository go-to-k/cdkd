import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';

/**
 * Stack-level `terminationProtection` is intentionally unset: only resource-level protection is
 * under test here.
 * covers: AWS::IAM::InstanceProfile
 */
export class RemoveProtectionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'remove-protection integ shared SG',
      allowAllOutbound: true,
    });

    const logGroup = new logs.CfnLogGroup(this, 'ProtectedLogGroup', {
      retentionInDays: 7,
      deletionProtectionEnabled: true,
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (process.env.CDKD_TEST_7635_REMOVE_LOG_GROUP !== 'true') {
      const removed = new logs.CfnLogGroup(this, 'RemovedProtectedLogGroup', {
        retentionInDays: 1,
        deletionProtectionEnabled: true,
      });
      removed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      new cdk.CfnOutput(this, 'RemovedLogGroupName', { value: removed.ref });
    }

    const dropTableProtection = process.env.CDKD_TEST_5354_DROP_TABLE_PROTECTION === 'true';
    const table = new dynamodb.Table(this, 'ProtectedTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(dropTableProtection ? {} : { deletionProtection: true }),
    });

    const userPool = new cognito.UserPool(this, 'ProtectedUserPool', {
      userPoolName: 'cdkd-remove-protection-pool',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deletionProtection: true,
    });

    const instance = new ec2.Instance(this, 'ProtectedInstance', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: sg,
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T3,
        ec2.InstanceSize.NANO
      ),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
    });
    const cfnInstance = instance.node.defaultChild as ec2.CfnInstance;
    cfnInstance.disableApiTermination = true;
    cfnInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const alb = new elbv2.ApplicationLoadBalancer(this, 'ProtectedAlb', {
      vpc,
      internetFacing: false,
      ipAddressType: elbv2.IpAddressType.IPV4,
      securityGroup: sg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      deletionProtection: true,
    });
    alb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // An NLB, not the ALB: only an NLB or GWLB can back a VPC endpoint service.
    const nlb = new elbv2.NetworkLoadBalancer(this, 'ProtectedNlb', {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      deletionProtection: true,
    });
    nlb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const launchTemplate = new ec2.LaunchTemplate(this, 'ProtectedAsgLt', {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T3,
        ec2.InstanceSize.NANO
      ),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg,
      disableApiTermination: true,
    });
    const asg = new autoscaling.AutoScalingGroup(this, 'ProtectedAsg', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      launchTemplate,
      minCapacity: 1,
      maxCapacity: 1,
      desiredCapacity: 1,
    });
    const cfnAsg = asg.node.defaultChild as autoscaling.CfnAutoScalingGroup;
    cfnAsg.addPropertyOverride('DeletionProtection', 'prevent-all-deletion');
    cfnAsg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.ref });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new cdk.CfnOutput(this, 'AlbArn', { value: alb.loadBalancerArn });
    new cdk.CfnOutput(this, 'NlbArn', { value: nlb.loadBalancerArn });
    new cdk.CfnOutput(this, 'AsgName', { value: asg.autoScalingGroupName });
  }
}
