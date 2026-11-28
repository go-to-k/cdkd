import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * Integ probe for go-to-k/cdkd#7211: `cdkd drift --revert` reverts a stack's
 * resources concurrently, and updating a cache policy, origin request policy or
 * function a distribution uses changes the distribution's ETag at once. A
 * dependent's revert landing between the distribution's GetDistributionConfig
 * and its UpdateDistribution made CloudFront refuse the update with
 * PreconditionFailed (exit 2).
 *
 * One distribution uses a cache policy, an origin request policy and a viewer
 * request function; the verify script drifts all four out of band so their
 * reverts race.
 */
export class DriftRevertCloudFrontDependentsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Never written to, so a DESTROY removal deletes it without autoDeleteObjects.
    const bucket = new s3.Bucket(this, 'Origin', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new cloudfront.Function(this, 'ViewerReq', {
      comment: 'fn v1',
      code: cloudfront.FunctionCode.fromInline('function handler(event) { return event.request; }'),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
    });

    const cachePolicy = new cloudfront.CachePolicy(this, 'Cache', {
      comment: 'cache v1',
      defaultTtl: cdk.Duration.minutes(5),
      minTtl: cdk.Duration.seconds(0),
      maxTtl: cdk.Duration.hours(1),
    });

    const originRequestPolicy = new cloudfront.OriginRequestPolicy(this, 'Orp', {
      comment: 'orp v1',
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
    });

    new cloudfront.Distribution(this, 'Dist', {
      comment: 'dist v1',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        cachePolicy,
        originRequestPolicy,
        functionAssociations: [{ function: fn, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    });
  }
}
