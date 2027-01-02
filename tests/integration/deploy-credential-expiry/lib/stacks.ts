import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as rds from 'aws-cdk-lib/aws-rds';

const TAG = 'cdkd:integ-fixture';

interface SlowCreatesProps extends cdk.StackProps {
  /** All four slow types, or the NAT gateway alone. */
  every: boolean;
}

/** `FIXTURE_SLOW=true` adds the creates verify.sh lets the credentials expire under. */
export class SlowCreatesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SlowCreatesProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add(TAG, 'deploy-credential-expiry');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const eip = new ec2.CfnEIP(this, 'Eip', { domain: 'vpc' });
    const fileSystem = new efs.CfnFileSystem(this, 'Fs', { encrypted: true });
    const securityGroup = new ec2.SecurityGroup(this, 'Sg', { vpc });
    const subnetGroup = new rds.CfnDBSubnetGroup(this, 'DbSubnets', {
      dbSubnetGroupDescription: 'cdkd integ',
      subnetIds: vpc.publicSubnets.map((subnet) => subnet.subnetId),
    });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    if (process.env.FIXTURE_SLOW !== 'true') return;

    const nat = new ec2.CfnNatGateway(this, 'Nat', {
      subnetId: vpc.publicSubnets[0]!.subnetId,
      allocationId: eip.attrAllocationId,
    });
    nat.node.addDependency(vpc.internetConnectivityEstablished);
    if (!props.every) return;

    new efs.CfnMountTarget(this, 'Mount', {
      fileSystemId: fileSystem.ref,
      subnetId: vpc.publicSubnets[0]!.subnetId,
      securityGroups: [securityGroup.securityGroupId],
    });
    new elasticache.CfnServerlessCache(this, 'Cache', {
      engine: 'valkey',
      serverlessCacheName: 'cdkd-integ-9977-cache',
      subnetIds: vpc.publicSubnets.map((subnet) => subnet.subnetId),
      securityGroupIds: [securityGroup.securityGroupId],
    });
    const db = new rds.CfnDBInstance(this, 'Db', {
      dbInstanceIdentifier: 'cdkd-integ-9977-db',
      dbInstanceClass: 'db.t4g.micro',
      engine: 'mysql',
      allocatedStorage: '20',
      backupRetentionPeriod: 0,
      masterUsername: 'integadmin',
      manageMasterUserPassword: true,
      publiclyAccessible: false,
      dbSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroups: [securityGroup.securityGroupId],
    });
    db.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}

const SLEEPER = `
const https = require('https');
exports.handler = async (event) => {
  if (event.RequestType === 'Create') await new Promise((r) => setTimeout(r, 300000));
  const body = JSON.stringify({
    Status: 'SUCCESS',
    PhysicalResourceId: event.PhysicalResourceId || event.LogicalResourceId,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
  });
  const url = new URL(event.ResponseURL);
  await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'PUT',
        headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) },
      },
      (res) => { res.resume(); res.on('end', resolve); }
    );
    req.on('error', reject);
    req.end(body);
  });
};
`;

/** Thirteen custom resources, one after another, five minutes each: longer than a role session. */
export class LongDeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add(TAG, 'deploy-credential-expiry');
    const sleeper = new lambda.Function(this, 'Sleeper', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(SLEEPER),
      timeout: cdk.Duration.minutes(6),
    });
    let previous: Construct | undefined;
    for (let i = 0; i < 13; i++) {
      const wait = new cdk.CustomResource(this, `Wait${i}`, { serviceToken: sleeper.functionArn });
      if (previous) wait.node.addDependency(previous);
      previous = wait;
    }
  }
}
