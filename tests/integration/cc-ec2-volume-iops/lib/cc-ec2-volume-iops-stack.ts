import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7237. An `AWS::EC2::Volume` is Cloud Control-routed, and its
 * read model holds the `Iops` AWS computed (a gp2 volume's baseline, a gp3
 * volume's 3000) and a gp3 volume's default `Throughput`, although the
 * template declares neither. Cloud Control applies the update patch on top of
 * that model, so `ModifyVolume` got them and refused them beside gp2 ("The
 * parameter iops is not supported for gp2 volumes").
 *
 * `CDKD_TEST_UPDATE=true` changes one thing per volume:
 *
 * - `Gp2`: the CDK default (no `volumeType`, so gp2; no `iops`), 1 -> 2 GiB;
 * - `Gp2Aio`: the CDK default, `autoEnableIo` false -> true;
 * - `Gp3`: gp3 without `iops` (AWS holds 3000), 8 -> 9 GiB;
 * - `Io1`: io1 with a declared `iops`, 100 -> 200;
 * - `Gp2ToGp3`: the CDK default, its type changed to gp3 (AWS sets 3000);
 * - `Gp3ToGp2`: gp3 without `iops` / `throughput`, its type changed to gp2.
 *
 * `Gp2Oob` never changes: `verify.sh` changes its type out of band and reverts it.
 */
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
