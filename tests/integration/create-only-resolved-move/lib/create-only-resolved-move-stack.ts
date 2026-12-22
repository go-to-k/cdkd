import * as cdk from 'aws-cdk-lib';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

export class CreateOnlyResolvedMoveStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env['CDKD_TEST_UPDATE'] === 'true';

    const bucket = new s3.Bucket(this, 'Dest', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const stream = new kinesis.Stream(this, 'Stream', {
      streamName: update ? 'cdkd-integ-crm-source-b' : 'cdkd-integ-crm-source-a',
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const fhRole = new iam.Role(this, 'FhRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    stream.grantRead(fhRole);
    bucket.grantReadWrite(fhRole);
    const deliveryStream = new firehose.CfnDeliveryStream(this, 'Fh', {
      deliveryStreamType: 'KinesisStreamAsSource',
      kinesisStreamSourceConfiguration: {
        kinesisStreamArn: this.formatArn({
          service: 'kinesis',
          resource: 'stream',
          resourceName: stream.streamName,
        }),
        roleArn: fhRole.roleArn,
      },
      extendedS3DestinationConfiguration: {
        bucketArn: bucket.bucketArn,
        roleArn: fhRole.roleArn,
        prefix: update ? 'v2/' : 'v1/',
        bufferingHints: { intervalInSeconds: 60, sizeInMBs: 1 },
      },
    });
    deliveryStream.node.addDependency(fhRole);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const spotFleetRole = new iam.Role(this, 'SpotFleetRole', {
      roleName: update ? 'cdkd-integ-crm-spotfleet-b' : 'cdkd-integ-crm-spotfleet-a',
      assumedBy: new iam.ServicePrincipal('spotfleet.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonEC2SpotFleetTaggingRole'),
      ],
    });
    const computeEnv = new batch.ManagedEc2EcsComputeEnvironment(this, 'ComputeEnv', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      spot: true,
      allocationStrategy: batch.AllocationStrategy.BEST_FIT,
      spotFleetRole,
      minvCpus: 0,
      maxvCpus: 2,
      instanceTypes: [ec2.InstanceType.of(ec2.InstanceClass.M5, ec2.InstanceSize.LARGE)],
      useOptimalInstanceClasses: false,
    });
    new batch.JobQueue(this, 'Queue', {
      computeEnvironments: [{ computeEnvironment: computeEnv, order: 1 }],
    });
  }
}
