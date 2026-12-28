import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';

export class DriftRevertArraysStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'ArraysBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // Tag keys are deliberately declared out of sort order, so by-Key canonicalization is
    // exercised.
    cdk.Tags.of(bucket).add('Zone', 'z1');
    cdk.Tags.of(bucket).add('Owner', 'cdkd-integ');
    cdk.Tags.of(bucket).add('Component', 'drift-revert-arrays');
    cdk.Tags.of(bucket).add('App', 'cdkd');
    cdk.Tags.of(bucket).add('Tier', 'test');
    cdk.Tags.of(bucket).add('Env', 'integ');

    const topic = new sns.Topic(this, 'ArraysTopic', {
      displayName: 'integ-arrays-display',
    });
    cdk.Tags.of(topic).add('Zone', 'z1');
    cdk.Tags.of(topic).add('Owner', 'cdkd-integ');
    cdk.Tags.of(topic).add('Component', 'drift-revert-arrays');
    cdk.Tags.of(topic).add('App', 'cdkd');
    cdk.Tags.of(topic).add('Tier', 'test');
    cdk.Tags.of(topic).add('Env', 'integ');

    const queue = new sqs.Queue(this, 'ArraysQueue', {
      retentionPeriod: cdk.Duration.days(1),
    });
    cdk.Tags.of(queue).add('Zone', 'z1');
    cdk.Tags.of(queue).add('Owner', 'cdkd-integ');
    cdk.Tags.of(queue).add('Component', 'drift-revert-arrays');
    cdk.Tags.of(queue).add('App', 'cdkd');
    cdk.Tags.of(queue).add('Tier', 'test');
    cdk.Tags.of(queue).add('Env', 'integ');

    // EC2 returns the entries in its own order once one was removed and put back (#9607).
    const prefixList = new ec2.CfnPrefixList(this, 'ArraysPrefixList', {
      addressFamily: 'IPv4',
      maxEntries: 5,
      prefixListName: 'cdkd-drift-arrays-pl',
      entries: [
        { cidr: '10.10.0.0/16', description: 'integ-a' },
        { cidr: '10.20.0.0/16', description: 'integ-b' },
      ],
    });
    new cdk.CfnOutput(this, 'PrefixListId', { value: prefixList.attrPrefixListId });

    const managedPolicy = new iam.ManagedPolicy(this, 'ArraysPolicy', {
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['s3:GetObject', 's3:PutObject', 's3:ListBucket'],
          resources: [
            'arn:aws:s3:::cdkd-drift-arrays-bucket-c/*',
            'arn:aws:s3:::cdkd-drift-arrays-bucket-a/*',
            'arn:aws:s3:::cdkd-drift-arrays-bucket-b/*',
          ],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['sqs:SendMessage', 'sqs:ReceiveMessage'],
          resources: [
            'arn:aws:sqs:us-east-1:111111111111:cdkd-drift-arrays-q-c',
            'arn:aws:sqs:us-east-1:111111111111:cdkd-drift-arrays-q-a',
            'arn:aws:sqs:us-east-1:111111111111:cdkd-drift-arrays-q-b',
          ],
        }),
      ],
    });
    cdk.Tags.of(managedPolicy).add('Zone', 'z1');
    cdk.Tags.of(managedPolicy).add('Owner', 'cdkd-integ');
    cdk.Tags.of(managedPolicy).add('Component', 'drift-revert-arrays');
    cdk.Tags.of(managedPolicy).add('App', 'cdkd');
    cdk.Tags.of(managedPolicy).add('Tier', 'test');
    cdk.Tags.of(managedPolicy).add('Env', 'integ');

    const vpc = new ec2.Vpc(this, 'ArraysVpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    const securityGroup = new ec2.SecurityGroup(this, 'ArraysSecurityGroup', {
      vpc,
      description: 'drift-revert-arrays SG with several ingress rules',
      allowAllOutbound: true,
    });
    securityGroup.addIngressRule(ec2.Peer.ipv4('10.0.0.0/24'), ec2.Port.tcp(443), 'https-a');
    securityGroup.addIngressRule(ec2.Peer.ipv4('10.0.1.0/24'), ec2.Port.tcp(8080), 'http-b');
    securityGroup.addIngressRule(ec2.Peer.ipv4('10.0.2.0/24'), ec2.Port.tcp(5432), 'pg-c');
    securityGroup.addIngressRule(ec2.Peer.ipv4('10.0.3.0/24'), ec2.Port.tcp(6379), 'redis-d');
    // AWS reads IpProtocol '6' back as `tcp`; the L2 addIngressRule emits only names, so inject at
    // the L1.
    const sgL1 = securityGroup.node.defaultChild as ec2.CfnSecurityGroup;
    sgL1.addPropertyOverride('SecurityGroupIngress.4', {
      IpProtocol: '6',
      FromPort: 9443,
      ToPort: 9443,
      CidrIp: '10.0.9.0/24',
      Description: 'numeric-protocol-6-inline (issue #1643)',
    });

    cdk.Tags.of(securityGroup).add('Zone', 'z1');
    cdk.Tags.of(securityGroup).add('Owner', 'cdkd-integ');
    cdk.Tags.of(securityGroup).add('Component', 'drift-revert-arrays');

    // Needs its own group: on the shared one this rule is real drift on the parent, which does not
    // declare it.
    const numericProtocolSg = new ec2.SecurityGroup(this, 'NumericProtocolSg', {
      vpc,
      description: 'drift-revert-arrays SG for the standalone numeric-protocol rule',
      allowAllOutbound: true,
    });
    new ec2.CfnSecurityGroupIngress(this, 'NumericProtocolIngress', {
      groupId: numericProtocolSg.securityGroupId,
      ipProtocol: '6',
      fromPort: 9444,
      toPort: 9444,
      cidrIp: '10.0.10.0/24',
      description: 'numeric-protocol-6-standalone (issue #1643)',
    });
    cdk.Tags.of(securityGroup).add('App', 'cdkd');
    cdk.Tags.of(securityGroup).add('Tier', 'test');
    cdk.Tags.of(securityGroup).add('Env', 'integ');

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.bucketName,
      description: 'Name of the S3 bucket targeted by inject-drift.ts',
    });
    new cdk.CfnOutput(this, 'TopicArn', {
      value: topic.topicArn,
      description: 'ARN of the SNS topic targeted by inject-drift.ts',
    });
    new cdk.CfnOutput(this, 'QueueUrl', {
      value: queue.queueUrl,
      description: 'URL of the SQS queue targeted by inject-drift.ts',
    });
    new cdk.CfnOutput(this, 'QueueArn', {
      value: queue.queueArn,
      description: 'ARN of the SQS queue targeted by inject-drift.ts',
    });
    new cdk.CfnOutput(this, 'ManagedPolicyArn', {
      value: managedPolicy.managedPolicyArn,
      description: 'ARN of the IAM managed policy targeted by inject-drift.ts',
    });
    // The three target IPs are deliberately out of lexical order, so template order cannot match
    // AWS's readback.
    const targetGroup = new elbv2.CfnTargetGroup(this, 'ArraysTargetGroup', {
      protocol: 'HTTP',
      port: 80,
      vpcId: vpc.vpcId,
      targetType: 'ip',
      // AWS rejects HealthCheckEnabled: false for target type 'ip'; keep the default.
      targets: [{ id: '10.0.0.11' }, { id: '10.0.0.10' }, { id: '10.0.0.12' }],
      tags: [
        { key: 'Owner', value: 'cdkd-integ' },
        { key: 'Component', value: 'drift-revert-arrays' },
      ],
    });
    targetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new events.CfnRule(this, 'ArraysRule', {
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      targets: [
        { id: 'arrays-queue', arn: queue.queueArn },
        { id: 'arrays-topic', arn: topic.topicArn },
      ],
    });

    new cdk.CfnOutput(this, 'SecurityGroupId', {
      value: securityGroup.securityGroupId,
      description: 'Id of the SecurityGroup targeted by inject-drift.ts',
    });
    new cdk.CfnOutput(this, 'TargetGroupArn', {
      value: targetGroup.ref,
      description: 'ARN of the TargetGroup targeted by inject-drift.ts (#1620)',
    });
  }
}
