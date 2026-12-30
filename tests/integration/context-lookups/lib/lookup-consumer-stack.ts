import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import {
  KEY_ALIAS,
  MISSING_KEY_ALIAS,
  SECURITY_GROUP_NAME,
  SERVICE_TAG,
  VPC_NAME,
  ZONE_NAME,
} from './names.ts';

export class LookupConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const record = (name: string, value: string) =>
      new ssm.StringParameter(this, `Param-${name}`, {
        parameterName: `/cdkd-test/context-lookups/${name}`,
        stringValue: value,
      });

    const vpc = ec2.Vpc.fromLookup(this, 'Vpc', { vpcName: VPC_NAME });
    record(
      'isolated-subnets',
      vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_ISOLATED }).subnetIds.join(',')
    );
    record('public-cidrs', vpc.publicSubnets.map((s) => s.ipv4CidrBlock).join(','));

    // The listener must land on the load balancer with the matching tag.
    const billing = { [SERVICE_TAG]: 'billing' };
    elbv2.ApplicationLoadBalancer.fromLookup(this, 'Billing', {
      loadBalancerTags: billing,
    }).addListener('Invoices', {
      port: 9090,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(200, { messageBody: 'invoices' }),
    });
    record(
      'listener-arn',
      elbv2.ApplicationListener.fromLookup(this, 'Listener', {
        loadBalancerTags: billing,
        listenerPort: 8080,
      }).listenerArn
    );

    new route53.TxtRecord(this, 'Txt', {
      zone: route53.HostedZone.fromLookup(this, 'Zone', { domainName: ZONE_NAME }),
      recordName: 'lookup',
      values: ['cdkd'],
    });

    record(
      'security-group',
      ec2.SecurityGroup.fromLookupByName(this, 'Group', SECURITY_GROUP_NAME, vpc).securityGroupId
    );
    record('key', kms.Key.fromLookup(this, 'Key', { aliasName: KEY_ALIAS }).keyId);
    const missing = kms.Key.fromLookup(this, 'MissingKey', {
      aliasName: MISSING_KEY_ALIAS,
      returnDummyKeyOnMissing: true,
    });
    record('missing-key', kms.Key.isLookupDummy(missing) ? 'dummy' : 'not-a-dummy');
  }
}
