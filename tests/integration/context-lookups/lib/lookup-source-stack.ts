import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as route53 from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';
import {
  KEY_ALIAS,
  SECURITY_GROUP_NAME,
  SERVICES,
  SERVICE_TAG,
  VPC_NAME,
  ZONE_NAME,
} from './names.ts';

export class LookupSourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    // Isolated groups whose names say "private": the type comes from the tag, not the name.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: VPC_NAME,
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'edge', subnetType: ec2.SubnetType.PUBLIC },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        { name: 'private-db', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    // Two load balancers that differ only in a tag.
    for (const service of SERVICES) {
      const loadBalancer = new elbv2.ApplicationLoadBalancer(this, `Alb-${service}`, {
        vpc,
        internetFacing: true,
        vpcSubnets: { subnetGroupName: 'edge' },
      });
      cdk.Tags.of(loadBalancer).add(SERVICE_TAG, service);
      for (const port of [80, 8080]) {
        loadBalancer.addListener(`Port${port}`, {
          port,
          protocol: elbv2.ApplicationProtocol.HTTP,
          open: false,
          defaultAction: elbv2.ListenerAction.fixedResponse(200, { messageBody: service }),
        });
      }
    }

    // A public and a private zone of the same name.
    new route53.PublicHostedZone(this, 'PublicZone', { zoneName: ZONE_NAME });
    new route53.PrivateHostedZone(this, 'PrivateZone', { zoneName: ZONE_NAME, vpc });

    new ec2.SecurityGroup(this, 'Group', { vpc, securityGroupName: SECURITY_GROUP_NAME });

    new kms.Key(this, 'Key', {
      description: 'cdkd context lookups integ',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    }).addAlias(KEY_ALIAS);
  }
}
