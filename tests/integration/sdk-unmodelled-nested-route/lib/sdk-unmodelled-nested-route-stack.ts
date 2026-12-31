import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as route53 from 'aws-cdk-lib/aws-route53';

/**
 * Consecutive phases must change each resource to provision, as NO_CHANGE never re-routes. `route`
 * redeploys unchanged: without `--prefer-sdk-route`, and under `--recreate-via-cc-api`.
 */
const PHASES: Record<string, { nested: boolean; comment: string }> = {
  base: { nested: false, comment: 'a' },
  route: { nested: true, comment: 'd' },
  return: { nested: true, comment: 'c' },
  removal: { nested: false, comment: 'c' },
  back: { nested: false, comment: 'b' },
};

/**
 * CloudFront refuses `OriginHttpVersion: http2` for this account, so use `http1.1`.
 * covers: AWS::CloudFront::Distribution, AWS::Route53::HostedZone, AWS::ApiGateway::RestApi, AWS::ApiGateway::Authorizer
 */
export class SdkUnmodelledNestedRouteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = PHASES[process.env.CDKD_TEST_PHASE ?? 'base'] ?? PHASES.base!;

    // `.internal`: Route 53 refuses `example.com` as reserved by AWS.
    const zone = new route53.CfnHostedZone(this, 'NestedRouteZone', {
      name: `cdkd-nested-route-${this.account}.internal`,
      hostedZoneConfig: { comment: `cdkd-nested-route phase-${phase.comment}` },
    });
    zone.overrideLogicalId('NestedRouteZone');

    const distribution = new cloudfront.CfnDistribution(this, 'NestedRouteDistribution', {
      distributionConfig: {
        enabled: false,
        comment: `cdkd-nested-route phase-${phase.comment}`,
        origins: [
          {
            id: 'origin',
            domainName: 'example.com',
            customOriginConfig: { originProtocolPolicy: 'https-only' },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'origin',
          viewerProtocolPolicy: 'redirect-to-https',
          cachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
        },
      },
    });
    distribution.overrideLogicalId('NestedRouteDistribution');

    // Its template is the same with and without the flag, so only the dropped flag can run it.
    const child = new cdk.NestedStack(this, 'NestedRouteChild');
    (child.node.defaultChild as cdk.CfnStack).overrideLogicalId('NestedRouteChild');
    const childZone = new route53.CfnHostedZone(child, 'ChildZone', {
      name: `cdkd-nested-route-child-${this.account}.internal`,
    });
    childZone.overrideLogicalId('ChildZone');

    if (phase.nested) {
      childZone.addPropertyOverride('HostedZoneFeatures.ChangeGuardrails', [
        { Name: 'NS_OCCLUSION_CHECK', Status: 'ENABLED' },
      ]);
      zone.addPropertyOverride('HostedZoneFeatures.ChangeGuardrails', [
        { Name: 'NS_OCCLUSION_CHECK', Status: 'ENABLED' },
      ]);
      distribution.addPropertyOverride(
        'DistributionConfig.Origins.0.CustomOriginConfig.OriginHttpVersion',
        'http1.1'
      );
    }

    const api = new apigateway.CfnRestApi(this, 'NestedRouteApi', {
      name: `cdkd-nested-route-${this.account}`,
    });
    api.overrideLogicalId('NestedRouteApi');
    const authorizer = new apigateway.CfnAuthorizer(this, 'NestedRouteJwtAuthorizer', {
      restApiId: api.ref,
      name: 'jwt',
      type: 'JWT',
      identitySource: 'method.request.header.Authorization',
    });
    authorizer.overrideLogicalId('NestedRouteJwtAuthorizer');
    authorizer.addPropertyOverride('JwtConfiguration', {
      Issuers: [
        {
          Issuer: 'https://accounts.google.com',
          Audiences: [`cdkd-nested-route-${phase.comment}`],
          AdditionalClaims: [
            { ClaimName: 'tenant', Format: 'SINGLE_STRING', Required: true, ExpectedValues: ['t-1'] },
          ],
        },
      ],
      DefaultAlgorithms: ['RS256'],
    });

    new cdk.CfnOutput(this, 'ZoneRef', { value: zone.ref });
    new cdk.CfnOutput(this, 'DistributionRef', { value: distribution.ref });
  }
}
