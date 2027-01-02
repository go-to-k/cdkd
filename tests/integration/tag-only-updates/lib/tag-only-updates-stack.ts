import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';
import type { Construct } from 'constructs';

/**
 * Types whose tags are written with calls of their own. The update (CDKD_TEST_UPDATE=true) changes
 * nothing but tags: 46 become 40, and old and new together are over AWS's limit of 50.
 *
 * covers: AWS::ElastiCache::SubnetGroup
 * covers: AWS::Glue::Job
 * covers: AWS::S3Vectors::VectorBucket
 * covers: AWS::FSx::FileSystem
 */
export class TagOnlyUpdatesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const lustre = new ec2.SecurityGroup(this, 'LustreGroup', { vpc });
    lustre.addIngressRule(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.tcpRange(988, 1023));
    const role = new iam.Role(this, 'JobRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
    });

    const tagged = [
      new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
        description: 'cdkd tag-only update',
        subnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
      }),
      new glue.CfnJob(this, 'Job', {
        role: role.roleArn,
        command: { name: 'glueetl', scriptLocation: 's3://cdkd-tag-only-updates/none.py' },
        glueVersion: '4.0',
      }),
      new s3vectors.CfnVectorBucket(this, 'Vectors'),
      new fsx.CfnFileSystem(this, 'Files', {
        fileSystemType: 'LUSTRE',
        storageCapacity: 1200,
        subnetIds: [vpc.isolatedSubnets[0]!.subnetId],
        securityGroupIds: [lustre.securityGroupId],
        lustreConfiguration: { deploymentType: 'SCRATCH_2' },
      }),
    ];
    for (const resource of tagged) {
      for (let i = 0; i < 46; i++) {
        if (update && i < 12) continue;
        cdk.Tags.of(resource).add(`kept-${i}`, update && i >= 30 ? `changed-${i}` : `value-${i}`);
      }
      for (let i = 0; update && i < 6; i++) cdk.Tags.of(resource).add(`new-${i}`, `value-${i}`);
    }
  }
}
