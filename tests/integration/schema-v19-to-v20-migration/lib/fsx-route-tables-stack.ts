import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** covers: AWS::FSx::FileSystem */
export class FsxRouteTablesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd-integ', `${this.stackName}-${this.region}`);
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
    const subnetIds = [0, 1].map(
      (i) =>
        new ec2.CfnSubnet(this, `Subnet${i}`, {
          vpcId: vpc.ref,
          cidrBlock: `10.0.${i}.0/24`,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
        }).ref
    );
    const a = new ec2.CfnRouteTable(this, 'RouteA', { vpcId: vpc.ref });
    const b = new ec2.CfnRouteTable(this, 'RouteB', { vpcId: vpc.ref });
    const omit = process.env.CDKD_TEST_REMOVAL === 'true';
    const update = process.env.CDKD_TEST_UPDATE;
    const configuration = {
      deploymentType: 'MULTI_AZ_1',
      preferredSubnetId: subnetIds[0],
      automaticBackupRetentionDays: 0,
      weeklyMaintenanceStartTime: update === 'sibling' || update === 'clear-sibling' ? '3:07:00' : omit || update ? '2:06:00' : '1:05:00',
      ...(!omit && {
        routeTableIds: update === 'clear' || update === 'clear-sibling' ? [] : [update === 'true' ? b.ref : a.ref],
      }),
    };
    const ontap = new fsx.CfnFileSystem(this, 'Ontap', {
      fileSystemType: 'ONTAP',
      storageCapacity: 1024,
      subnetIds,
      ontapConfiguration: { ...configuration, throughputCapacity: 256 },
    });
    const zfs = new fsx.CfnFileSystem(this, 'OpenZFS', {
      fileSystemType: 'OPENZFS',
      storageCapacity: 128,
      subnetIds,
      openZfsConfiguration: { ...configuration, throughputCapacity: 320 },
    });
    const queue = new sqs.CfnQueue(this, 'FailingQueue', {
      queueName: `${this.stackName}-fail`,
      // SQS rejects retention below 60 seconds after both file systems update.
      messageRetentionPeriod: process.env.CDKD_TEST_FAIL === 'true' ? 1 : 345600,
    });
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    for (const fs of [ontap, zfs]) {
      queue.addResourceDependency(fs);
      fs.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      // Omission removes the Ref while the association is still live.
      fs.addResourceDependency(a);
      fs.addResourceDependency(b);
    }
  }
}
