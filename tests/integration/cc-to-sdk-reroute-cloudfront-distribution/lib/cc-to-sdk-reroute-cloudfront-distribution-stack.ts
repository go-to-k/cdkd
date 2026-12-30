import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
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
  replay: 'b',
  tls: 'b',
  untls: 'b',
};

export const ORIGIN_DOMAIN = 'example.com';

/**
 * Keep the distribution disabled, so every delete skips the disable and its propagation.
 * covers: AWS::CloudFront::Distribution
 */
export class CcToSdkRerouteCloudFrontDistributionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phase] ?? 'a';

    const distribution = new cloudfront.CfnDistribution(this, 'RerouteDistribution', {
      distributionConfig: {
        enabled: false,
        comment: `cdkd-reroute-cf phase-${value}`,
        origins: [
          {
            id: 'origin',
            domainName: ORIGIN_DOMAIN,
            customOriginConfig: {
              originProtocolPolicy: 'https-only',
              ...(phase === 'replay' && { originSslProtocols: ['TLSv1'] }),
              ...(phase === 'tls' && { originSslProtocols: ['TLSv1.2'] }),
            },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'origin',
          viewerProtocolPolicy: 'redirect-to-https',
          cachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
        },
      },
    });
    distribution.overrideLogicalId('RerouteDistribution');

    if (phase === 'replay') {
      // Above the 14-day retention maximum, to force a rollback; must wait for the distribution's
      // update.
      const failing = new sqs.CfnQueue(this, 'FailQueue', { messageRetentionPeriod: 999999999 });
      failing.addDependency(distribution);
    }

    new cdk.CfnOutput(this, 'DistributionRef', { value: distribution.ref });
    new cdk.CfnOutput(this, 'DistributionId', { value: distribution.attrId });
    new cdk.CfnOutput(this, 'DistributionDomainName', { value: distribution.attrDomainName });
  }
}
