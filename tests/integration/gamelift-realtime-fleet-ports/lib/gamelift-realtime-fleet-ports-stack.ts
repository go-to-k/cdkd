import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as gamelift from 'aws-cdk-lib/aws-gamelift';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';

const rule = (fromPort: number, toPort: number): gamelift.CfnFleet.IpPermissionProperty => ({
  fromPort,
  toPort,
  ipRange: '10.0.0.0/8',
  protocol: 'UDP',
});

/**
 * GameLift opens its own ports on a Realtime fleet, beside the declared ones.
 *
 * covers: AWS::GameLift::Fleet
 * covers: AWS::GameLift::Script
 */
export class GameLiftRealtimeFleetPortsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = Number(process.env.CDKD_TEST_PHASE ?? '1');
    const code = new assets.Asset(this, 'Code', {
      path: path.join(import.meta.dirname, '..', 'script'),
    });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('gamelift.amazonaws.com'),
    });
    code.grantRead(role);
    const script = new gamelift.CfnScript(this, 'Script', {
      name: `${id}-script`,
      storageLocation: { bucket: code.s3BucketName, key: code.s3ObjectKey, roleArn: role.roleArn },
      nodeJsVersion: '24.x',
    });
    script.node.addDependency(role);
    const ports: Record<number, gamelift.CfnFleet.IpPermissionProperty[] | undefined> = {
      1: [rule(33600, 33610), rule(33620, 33625)],
      2: [rule(33600, 33610)],
      3: undefined,
      4: [rule(33630, 33635)],
    };
    new gamelift.CfnFleet(this, 'Fleet', {
      name: `${id}-fleet`,
      scriptId: script.ref,
      ec2InstanceType: 'c5.large',
      fleetType: 'ON_DEMAND',
      minSize: 0,
      maxSize: 1,
      desiredEc2Instances: 1,
      runtimeConfiguration: {
        serverProcesses: [{ launchPath: '/local/game/index.js', concurrentExecutions: 1 }],
      },
      ec2InboundPermissions: ports[phase],
    });
  }
}
