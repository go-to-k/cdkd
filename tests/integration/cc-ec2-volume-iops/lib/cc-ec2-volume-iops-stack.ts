import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/** `Gp2Oob` never changes in the template: verify.sh changes its type out of band and reverts it. */
export class CcEc2VolumeIopsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env['CDKD_TEST_UPDATE'] === 'true';
    const base = {
      availabilityZone: `${this.region}a`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    };
    const gp3 = ec2.EbsDeviceVolumeType.GP3;

    new ec2.Volume(this, 'Gp2', { ...base, size: cdk.Size.gibibytes(update ? 2 : 1) });
    new ec2.Volume(this, 'Gp2Aio', { ...base, size: cdk.Size.gibibytes(1), autoEnableIo: update });
    new ec2.Volume(this, 'Gp2Oob', { ...base, size: cdk.Size.gibibytes(1) });
    new ec2.Volume(this, 'Gp3', {
      ...base,
      size: cdk.Size.gibibytes(update ? 9 : 8),
      volumeType: gp3,
    });
    new ec2.Volume(this, 'Io1', {
      ...base,
      size: cdk.Size.gibibytes(4),
      volumeType: ec2.EbsDeviceVolumeType.PROVISIONED_IOPS_SSD,
      iops: update ? 200 : 100,
    });
    new ec2.Volume(this, 'Gp2ToGp3', {
      ...base,
      size: cdk.Size.gibibytes(1),
      ...(update ? { volumeType: gp3 } : {}),
    });
    new ec2.Volume(this, 'Gp3ToGp2', {
      ...base,
      size: cdk.Size.gibibytes(1),
      ...(update ? {} : { volumeType: gp3 }),
    });
  }
}
