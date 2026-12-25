import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as sqs from 'aws-cdk-lib/aws-sqs';

const CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6';

/**
 * `CDKD_TEST_REMOVAL=true` leaves out the staging distribution, its policy and the primary's id.
 * `CDKD_TEST_FAIL=true` adds a cache tag header to the primary, then a queue SQS refuses.
 */
export class CloudFrontContinuousDeploymentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const config = (comment: string) => ({
      enabled: true,
      comment,
      origins: [
        {
          id: 'origin',
          domainName: 'example.com',
          customOriginConfig: { originProtocolPolicy: 'https-only' },
        },
      ],
      defaultCacheBehavior: {
        targetOriginId: 'origin',
        viewerProtocolPolicy: 'allow-all',
        cachePolicyId: CACHING_OPTIMIZED,
      },
    });

    const primary = new cloudfront.CfnDistribution(this, 'Primary', {
      distributionConfig: config('cdkd-integ-continuous-deployment primary'),
    });
    if (process.env.CDKD_TEST_FAIL === 'true') {
      primary.addPropertyOverride('DistributionConfig.CacheTagConfig', { HeaderName: 'x-cdkd-new' });
      new sqs.CfnQueue(this, 'Refused', { messageRetentionPeriod: 1 }).addDependency(primary);
    }
    if (process.env.CDKD_TEST_REMOVAL === 'true') return;

    const staging = new cloudfront.CfnDistribution(this, 'Staging', {
      distributionConfig: {
        ...config('cdkd-integ-continuous-deployment staging'),
        staging: true,
      },
    });
    const policy = new cloudfront.CfnContinuousDeploymentPolicy(this, 'Policy', {
      continuousDeploymentPolicyConfig: {
        enabled: true,
        stagingDistributionDnsNames: [staging.attrDomainName],
        trafficConfig: { type: 'SingleWeight', singleWeightConfig: { weight: 0.05 } },
      },
    });
    primary.addPropertyOverride('DistributionConfig.ContinuousDeploymentPolicyId', policy.ref);
  }
}
