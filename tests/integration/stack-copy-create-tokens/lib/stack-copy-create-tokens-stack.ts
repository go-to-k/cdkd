import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::EFS::FileSystem
 * covers: AWS::CloudFront::CloudFrontOriginAccessIdentity
 */
export class StackCopyCreateTokensStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    if (process.env.CDKD_TEST_DROP_FS !== 'true') {
      const fs = new efs.CfnFileSystem(this, 'TokenScopeFs', {
        encrypted: true,
        performanceMode: 'generalPurpose',
      });
      fs.applyRemovalPolicy(
        process.env.CDKD_TEST_RETAIN === 'true'
          ? cdk.RemovalPolicy.RETAIN
          : cdk.RemovalPolicy.DESTROY
      );
      new cdk.CfnOutput(this, 'FileSystemId', { value: fs.ref });

      if (process.env.CDKD_TEST_FAIL === 'true') {
        // allow-mode-gated-drop: SQS refuses this queue, so the deploy fails after the file system.
        const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
        failing.addDependency(fs);
      }
    }

    // Constant comment: both copies must send an identical OAI config.
    const oai = new cloudfront.CfnCloudFrontOriginAccessIdentity(this, 'TokenScopeOai', {
      cloudFrontOriginAccessIdentityConfig: { comment: 'cdkd-token-scope-4428' },
    });
    oai.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'OaiId', { value: oai.ref });
  }
}

/**
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 */
export class FsxNetworkStack extends cdk.Stack {
  readonly subnetId: string;
  readonly securityGroupId: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const sg = new ec2.SecurityGroup(this, 'LustreSg', { vpc, allowAllOutbound: true });
    sg.addIngressRule(sg, ec2.Port.tcp(988), 'Lustre');
    sg.addIngressRule(sg, ec2.Port.tcpRange(1018, 1023), 'Lustre');

    // The cleanup's VPC sweep finds the network by this tag.
    cdk.Tags.of(this).add('cdkd-integ', 'stack-copy-create-tokens');

    this.subnetId = vpc.publicSubnets[0].subnetId;
    this.securityGroupId = sg.securityGroupId;
  }
}

/** covers: AWS::FSx::FileSystem */
export class FsxCopyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { net: FsxNetworkStack }) {
    super(scope, id, props);

    const fs = new fsx.CfnFileSystem(this, 'TokenScopeFsx', {
      fileSystemType: 'LUSTRE',
      storageCapacity: 1200,
      subnetIds: [props.net.subnetId],
      securityGroupIds: [props.net.securityGroupId],
      lustreConfiguration: { deploymentType: 'SCRATCH_2' },
      tags: [{ key: 'cdkd-integ', value: 'stack-copy-create-tokens' }],
    });
    fs.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'FileSystemId', { value: fs.ref });
  }
}
