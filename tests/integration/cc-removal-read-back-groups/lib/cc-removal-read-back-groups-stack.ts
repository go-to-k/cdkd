import {
  Fn,
  Stack,
  type StackProps,
  aws_ec2 as ec2,
  aws_glue as glue,
  aws_iam as iam,
  aws_lambda as lambda,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * Cloud Control removals of a value the read model spells under several
 * top-level keys (go-to-k/cdkd#8643, #8660), and a removal refused only
 * beside a sibling's member (#8673). verify.sh moves every resource below
 * to Cloud Control with `--recreate-via-cc-api`, then `CDKD_TEST_PHASE`:
 *
 * - `workers`: drops only `WorkerType` from `Workers` (refused, Glue needs both)
 * - `runtime`: drops `Runtime` from `Inline` while `Code.ZipFile` stays (refused)
 * - `nat-addresses`: drops `SecondaryAllocationIds` from `Nat` while declaring
 *   `SecondaryPrivateIpAddresses` (refused, CloudFormation fails it too)
 * - `removed`: drops `MaxCapacity` from `Capacity`, both worker keys from
 *   `Workers` and `SecondaryAllocationIds` from `Nat`: each must reset as
 *   under CloudFormation (10 DPUs, G.1X, 10 workers; the secondary released)
 *
 * No Glue job is ever started; the script location names no object.
 * covers: AWS::Glue::Job, AWS::EC2::NatGateway, AWS::Lambda::Function
 */
export class CcRemovalReadBackGroupsStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const removed = phase === 'removed';

    const glueRole = new iam.CfnRole(this, 'GlueRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'glue.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    const command = { name: 'glueetl', scriptLocation: 's3://cdkd-integ-nonexistent/job.py' };
    new glue.CfnJob(this, 'Capacity', {
      role: glueRole.attrArn,
      command,
      glueVersion: '4.0',
      ...(removed ? {} : { maxCapacity: 2 }),
    });
    new glue.CfnJob(this, 'Workers', {
      role: glueRole.attrArn,
      command,
      glueVersion: '4.0',
      ...(removed ? {} : { numberOfWorkers: 3 }),
      ...(removed || phase === 'workers' ? {} : { workerType: 'G.1X' }),
    });

    const fnRole = new iam.CfnRole(this, 'FnRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    new lambda.CfnFunction(this, 'Inline', {
      role: fnRole.attrArn,
      handler: 'index.handler',
      code: { zipFile: 'exports.handler = async () => "ok";' },
      ...(phase === 'runtime' ? {} : { runtime: 'nodejs22.x' }),
    });

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.34.0.0/16' });
    const igw = new ec2.CfnInternetGateway(this, 'Igw', {});
    const attach = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttach', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.34.1.0/24',
      availabilityZone: Fn.select(0, Fn.getAzs()),
    });
    const primary = new ec2.CfnEIP(this, 'PrimaryEip', { domain: 'vpc' });
    const secondary = new ec2.CfnEIP(this, 'SecondaryEip', { domain: 'vpc' });
    primary.node.addDependency(attach);
    secondary.node.addDependency(attach);
    new ec2.CfnNatGateway(this, 'Nat', {
      subnetId: subnet.ref,
      allocationId: primary.attrAllocationId,
      ...(removed || phase === 'nat-addresses'
        ? {}
        : { secondaryAllocationIds: [secondary.attrAllocationId] }),
      ...(phase === 'nat-addresses' ? { secondaryPrivateIpAddresses: ['10.34.1.50'] } : {}),
    });
  }
}
