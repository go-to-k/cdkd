import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Consecutive deploys must differ or nothing flips; verify.sh diffs with `pinned` (seed equals
 * flip).
 */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  pinned: 'a',
  flip: 'b',
  removal: 'b',
  'removal-rollback': 'b',
};

const REMOVAL_TAG = { key: 'cdkd-7506', value: 'kept-sg' };

const IDLE_TIMEOUT: Record<'a' | 'b', number> = { a: 1800, b: 1700 };

/**
 * Names change only at `seed`: a create-first recreate leaves no old endpoint on a deleting proxy.
 * covers: AWS::RDS::DBProxy
 * covers: AWS::RDS::DBProxyEndpoint
 */
export class CcToSdkRerouteCommonTypes11Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phaseName = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phaseName] ?? 'a';
    const generation = phaseName === 'base' ? '1' : '2';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const subnetIds = vpc.isolatedSubnets.map((s) => s.subnetId);
    const securityGroup = (sgId: string) =>
      new ec2.SecurityGroup(this, sgId, { vpc, description: `cdkd reroute ct11 ${sgId}` });
    const groupA = securityGroup('EndpointSgA');
    const groupB = securityGroup('EndpointSgB');

    const secret = new secretsmanager.Secret(this, 'ProxySecret', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'cdkd' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'ProxyRole', {
      assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
    });
    secret.grantRead(role);

    const proxy = new rds.CfnDBProxy(this, 'RerouteDBProxy', {
      dbProxyName: `cdkd-reroute-ct11-proxy-${generation}`,
      engineFamily: 'MYSQL',
      auth: [{ authScheme: 'SECRETS', secretArn: secret.secretArn, iamAuth: 'DISABLED' }],
      roleArn: role.roleArn,
      vpcSubnetIds: subnetIds,
      idleClientTimeout: IDLE_TIMEOUT[value],
    });
    proxy.overrideLogicalId('RerouteDBProxy');
    // The proxy reads the secret through the role, so the grant must land first.
    proxy.node.addDependency(role);

    const isRemoval = phaseName === 'removal' || phaseName === 'removal-rollback';
    const endpoint = new rds.CfnDBProxyEndpoint(this, 'RerouteDBProxyEndpoint', {
      dbProxyEndpointName: `cdkd-reroute-ct11-ep-${generation}`,
      dbProxyName: proxy.ref,
      vpcSubnetIds: subnetIds,
      ...(phaseName === 'removal'
        ? {}
        : { vpcSecurityGroupIds: [(value === 'a' ? groupA : groupB).securityGroupId] }),
      ...(isRemoval ? { tags: [REMOVAL_TAG] } : {}),
    });
    endpoint.overrideLogicalId('RerouteDBProxyEndpoint');

    if (phaseName === 'removal-rollback') {
      // Deliberately below SQS's 60 s minimum, and created after the endpoint, to force its
      // rollback.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(endpoint);
    }

    new cdk.CfnOutput(this, 'ProxyRef', { value: proxy.ref });
    new cdk.CfnOutput(this, 'ProxyArn', { value: proxy.attrDbProxyArn });
    new cdk.CfnOutput(this, 'ProxyEndpoint', { value: proxy.attrEndpoint });
    new cdk.CfnOutput(this, 'EndpointRef', { value: endpoint.ref });
    new cdk.CfnOutput(this, 'EndpointArn', { value: endpoint.attrDbProxyEndpointArn });
    new cdk.CfnOutput(this, 'EndpointEndpoint', { value: endpoint.attrEndpoint });
    new cdk.CfnOutput(this, 'EndpointSgAId', { value: groupA.securityGroupId });
    new cdk.CfnOutput(this, 'EndpointSgBId', { value: groupB.securityGroupId });
    new cdk.CfnOutput(this, 'ProxySecretArn', { value: secret.secretArn });
  }
}
