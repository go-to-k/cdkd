import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';

/** Must match the mount target address that verify.sh asserts. */
const MOUNT_TARGET_IP = '10.0.0.100';

// covers: AWS::EC2::SecurityGroup
export class EfsStandaloneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      ipProtocol: ec2.IpProtocol.DUAL_STACK,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    // The baseline sets protection DISABLED (non-default) so the removal reset is observable.
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    const fs = new efs.FileSystem(this, 'Fs', {
      vpc,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      lifecyclePolicy: efs.LifecyclePolicy.AFTER_30_DAYS,
      ...(removal
        ? {}
        : {
            throughputMode: efs.ThroughputMode.PROVISIONED,
            provisionedThroughputPerSecond: cdk.Size.mebibytes(1),
            enableAutomaticBackups: true,
            replicationOverwriteProtection: efs.ReplicationOverwriteProtection.DISABLED,
            fileSystemPolicy: new iam.PolicyDocument({
              statements: [
                new iam.PolicyStatement({
                  effect: iam.Effect.ALLOW,
                  principals: [new iam.AccountRootPrincipal()],
                  actions: ['elasticfilesystem:ClientMount'],
                  resources: ['*'],
                }),
              ],
            }),
          }),
    });

    // The L2 refuses this shape at synth, so override the CfnFileSystem.
    const throughputValueRemoved = process.env.CDKD_TEST_THROUGHPUT_VALUE_REMOVED === 'true';
    if (throughputValueRemoved && !removal) {
      (fs.node.defaultChild as efs.CfnFileSystem).addPropertyDeletionOverride(
        'ProvisionedThroughputInMibps'
      );
    }

    // Keep these values in every phase (a change replaces the mount target); the IP is in the only
    // subnet, 10.0.0.0/24.
    const mountTargets = fs.node
      .findAll()
      .filter((c): c is efs.CfnMountTarget => c instanceof efs.CfnMountTarget);
    if (mountTargets.length !== 1) {
      throw new Error(`expected 1 CfnMountTarget, found ${mountTargets.length}`);
    }
    const mountTarget = mountTargets[0]!;
    mountTarget.addPropertyOverride('IpAddressType', 'DUAL_STACK');
    mountTarget.addPropertyOverride('IpAddress', MOUNT_TARGET_IP);

    const ap = fs.addAccessPoint('AP', {
      path: '/data',
      createAcl: {
        ownerGid: '1001',
        ownerUid: '1001',
        permissions: '750',
      },
      posixUser: {
        gid: '1001',
        uid: '1001',
      },
    });

    const apRetag = process.env.CDKD_TEST_AP_RETAG === 'true';
    const fsOnly = { excludeResourceTypes: ['AWS::EFS::AccessPoint'] };
    cdk.Tags.of(fs).add('cdkd-retag', removal ? 'v2' : 'v1', fsOnly);
    // Tag the file system only (fsOnly also tags its security group): the refused deploy must
    // change nothing else.
    if (throughputValueRemoved && !removal) {
      cdk.Tags.of(fs).add('cdkd-refused', 'x', { includeResourceTypes: ['AWS::EFS::FileSystem'] });
    }
    if (!removal) cdk.Tags.of(fs).add('cdkd-drop', 'x', fsOnly);
    cdk.Tags.of(ap).add('cdkd-ap-retag', apRetag ? 'v2' : 'v1');
    if (!apRetag) cdk.Tags.of(ap).add('cdkd-ap-drop', 'x');

    // EFS takes ARCHIVE only with elastic throughput, so the removal has an order.
    const archive = new efs.CfnFileSystem(this, 'ArchiveFs', {
      throughputMode: removal ? 'bursting' : 'elastic',
      lifecyclePolicies: [
        { transitionToIa: 'AFTER_30_DAYS' },
        ...(removal ? [] : [{ transitionToArchive: 'AFTER_90_DAYS' }]),
      ],
    });
    archive.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new cdk.CfnOutput(this, 'ArchiveFileSystemId', { value: archive.ref });

    new cdk.CfnOutput(this, 'FileSystemId', {
      value: fs.fileSystemId,
      description: 'EFS FileSystem ID',
    });

    new cdk.CfnOutput(this, 'AccessPointId', {
      value: ap.accessPointId,
      description: 'EFS AccessPoint ID',
    });

    new cdk.CfnOutput(this, 'MountTargetId', { value: mountTarget.ref });
    new cdk.CfnOutput(this, 'MountTargetIpAddress', { value: mountTarget.attrIpAddress });
  }
}
