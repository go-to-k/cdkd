import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';

/**
 * `cdkd destroy --remove-protection` E2E test stack.
 *
 * Deploys one resource per protection mechanism (covering every type
 * supported by PR #205 v0.59.0 except RDS, which is intentionally
 * out-of-scope due to its 10-15 min create / 10-15 min delete round
 * trip). Each resource is created with deletion-protection / api-
 * termination-protection / equivalent ENABLED, so a bare
 * `cdkd destroy --force` MUST fail and a
 * `cdkd destroy --remove-protection --force` MUST succeed.
 *
 * Resources & protection field:
 *  - AWS::Logs::LogGroup       — DeletionProtectionEnabled: true
 *  - AWS::DynamoDB::Table      — DeletionProtectionEnabled: true
 *  - AWS::Cognito::UserPool    — DeletionProtection: 'ACTIVE'
 *  - AWS::EC2::Instance        — DisableApiTermination: true
 *  - AWS::ElasticLoadBalancingV2::LoadBalancer (ALB)
 *                              — LoadBalancerAttributes
 *                                deletion_protection.enabled=true
 *  - AWS::ElasticLoadBalancingV2::LoadBalancer (NLB)
 *                              — the same attribute; the target of the
 *                                --remove-protection compensation arm
 *                                (verify.sh step 4b, issue #2204)
 *  - AWS::AutoScaling::AutoScalingGroup
 *                              — DeletionProtection: 'prevent-all-deletion'
 *                                (DesiredCapacity: 1, launch template sets
 *                                DisableApiTermination: true — so the bypass
 *                                path must flip EC2-level termination
 *                                protection off on the launched instance
 *                                before ForceDelete=true can terminate it.
 *                                Regression target for issue #796.)
 *
 * The L2 AutoScalingGroup synthesizes a launch-config-attached
 * AWS::IAM::InstanceProfile under the hood (covers that orphan
 * provider transitively).
 *
 * covers: AWS::IAM::InstanceProfile
 *
 * Stack-level `terminationProtection` is intentionally NOT set on this
 * stack. Mixing it with `--remove-protection` would force the integ to
 * use the same flag for two semantically distinct bypasses; covering
 * the resource-level types is the higher-value test (the stack-level
 * bypass path is exercised end-to-end at unit level).
 *
 * VPC layout: 1 VPC + 2 public subnets in 2 AZs (ALB requires 2 subnets
 * in different AZs). Single SG used by EC2 / ALB / ASG. Subnets are
 * public-only with no NAT to keep deploy fast and avoid hyperplane ENI
 * cleanup.
 */
export class RemoveProtectionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // VPC: 2 AZs, public-only, no NAT.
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

    // Single SG shared by EC2 / ALB / ASG. allowAllOutbound is the
    // default; ingress is intentionally empty (these resources never
    // serve traffic in this test).
    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'remove-protection integ shared SG',
      allowAllOutbound: true,
    });

    // ── AWS::Logs::LogGroup with DeletionProtectionEnabled: true ─────
    // L2 logs.LogGroup does not surface DeletionProtectionEnabled;
    // use L1 CfnLogGroup.
    const logGroup = new logs.CfnLogGroup(this, 'ProtectedLogGroup', {
      retentionInDays: 7,
      deletionProtectionEnabled: true,
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // go-to-k/cdkd#7635: verify.sh steps 2e/2f re-deploy with
    // CDKD_TEST_7635_REMOVE_LOG_GROUP=true, which REMOVES this protected log
    // group from the template: AWS refuses the delete, and the deploy's
    // warning must name the protection.
    if (process.env.CDKD_TEST_7635_REMOVE_LOG_GROUP !== 'true') {
      const removed = new logs.CfnLogGroup(this, 'RemovedProtectedLogGroup', {
        retentionInDays: 1,
        deletionProtectionEnabled: true,
      });
      removed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      new cdk.CfnOutput(this, 'RemovedLogGroupName', { value: removed.ref });
    }

    // ── AWS::DynamoDB::Table with DeletionProtectionEnabled: true ────
    // go-to-k/cdkd#5354: verify.sh step 2c re-deploys with
    // CDKD_TEST_5354_DROP_TABLE_PROTECTION=true, which REMOVES the property
    // (CloudFormation then turns protection off), and step 2d re-deploys
    // without it to turn protection back on — both through update().
    const dropTableProtection = process.env.CDKD_TEST_5354_DROP_TABLE_PROTECTION === 'true';
    const table = new dynamodb.Table(this, 'ProtectedTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(dropTableProtection ? {} : { deletionProtection: true }),
    });

    // ── AWS::Cognito::UserPool with DeletionProtection: ACTIVE ───────
    const userPool = new cognito.UserPool(this, 'ProtectedUserPool', {
      userPoolName: 'cdkd-remove-protection-pool',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deletionProtection: true,
    });

    // ── AWS::EC2::Instance with DisableApiTermination: true ──────────
    // Use the smallest instance type (t3.nano) and an Amazon Linux
    // 2023 AMI lookup so the integ does not need a baked AMI ID. The
    // instance is never logged into; it exists solely as a delete-
    // protection target.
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
    // L2 ec2.Instance does not surface disableApiTermination; flip on
    // the L1 child.
    const cfnInstance = instance.node.defaultChild as ec2.CfnInstance;
    cfnInstance.disableApiTermination = true;
    cfnInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // ── AWS::ELBv2::LoadBalancer (ALB) with deletion_protection.enabled=true
    // Uses LoadBalancerAttributes (NOT a top-level CFn property), so
    // PR #205 added a special-case in countProtectedResources for it.
    const alb = new elbv2.ApplicationLoadBalancer(this, 'ProtectedAlb', {
      vpc,
      internetFacing: false,
      ipAddressType: elbv2.IpAddressType.IPV4,
      securityGroup: sg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      deletionProtection: true,
    });
    alb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // ── AWS::ELBv2::LoadBalancer (NLB) with deletion_protection.enabled=true
    // The --remove-protection compensation target (issue #2204): verify.sh
    // step 4b attaches an out-of-band VPC endpoint service to it, which makes
    // DeleteLoadBalancer refuse terminally AFTER cdkd turned the guard off.
    // An NLB rather than the ALB above because only an NLB (or GWLB) can back
    // an endpoint service. No listener: the endpoint service does not need one.
    const nlb = new elbv2.NetworkLoadBalancer(this, 'ProtectedNlb', {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      deletionProtection: true,
    });
    nlb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // ── AWS::AutoScaling::AutoScalingGroup with DeletionProtection ───
    // Set via L1 addPropertyOverride. The L2 AutoScalingGroup did not expose
    // `deletionProtection` when this fixture was written; it does now
    // (`CommonAutoScalingGroupProps.deletionProtection`), and the two
    // synthesize identically — `DeletionProtection.PREVENT_ALL_DELETION` is
    // `'prevent-all-deletion'`, forwarded verbatim to the same L1 property as
    // the override below. The override is retained only to avoid churn.
    //
    // The group launches ONE instance (DesiredCapacity: 1) whose launch
    // template sets `DisableApiTermination: true` (issue #796). ASG-level
    // DeletionProtection + ForceDelete only governs the group + its
    // scale-in protection; the EC2-level termination protection on the
    // launched instance would otherwise survive `ForceDelete=true` and
    // ORPHAN after the group is gone. `--remove-protection` MUST enumerate
    // the group's instances and flip each one's DisableApiTermination off
    // before the force delete — this fixture is the end-to-end proof.
    const launchTemplate = new ec2.LaunchTemplate(this, 'ProtectedAsgLt', {
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T3,
        ec2.InstanceSize.NANO
      ),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg,
      // EC2-level termination protection on every instance the group launches.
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

    // Outputs (verify.sh / inject-drift parity — these IDs are
    // consumed only for human-readable debugging, not the assertion
    // logic).
    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.ref });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new cdk.CfnOutput(this, 'AlbArn', { value: alb.loadBalancerArn });
    // Read by verify.sh step 4b (issue #2204), unlike the debugging-only rest.
    new cdk.CfnOutput(this, 'NlbArn', { value: nlb.loadBalancerArn });
    new cdk.CfnOutput(this, 'AsgName', { value: asg.autoScalingGroupName });
  }
}
