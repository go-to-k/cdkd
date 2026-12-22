import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as route53 from 'aws-cdk-lib/aws-route53';

/** Each routing phase needs a distinct value: a NO_CHANGE deploy never provisions, so never flips. */
const COMMENT_BY_PHASE: Record<string, string> = {
  base: 'before-reroute',
  seed: 'seeded-on-cc',
  pinned: 'pinned-on-cc',
  flip: 'after-reroute',
};

/**
 * `.internal`: Route 53 refuses `example.com` as reserved by AWS.
 * covers: AWS::Route53::HostedZone
 */
export class CcToSdkRerouteHostedZoneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const zone = new route53.CfnHostedZone(this, 'RerouteZone', {
      name: `cdkd-reroute-hosted-zone-${this.account}.internal`,
      hostedZoneConfig: { comment: COMMENT_BY_PHASE[phase] ?? 'before-reroute' },
    });

    new cdk.CfnOutput(this, 'ZoneRef', { value: zone.ref });
    new cdk.CfnOutput(this, 'ZoneGetAttId', { value: zone.attrId });
    new cdk.CfnOutput(this, 'NameServers', { value: cdk.Fn.join(',', zone.attrNameServers) });
  }
}
