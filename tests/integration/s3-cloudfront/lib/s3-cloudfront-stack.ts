import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * S3 + CloudFront example stack
 *
 * Demonstrates:
 * - S3 bucket with private access (no public access)
 * - CloudFront Origin Access Identity (OAI)
 * - CloudFront Distribution with S3 origin
 * - S3 Bucket Policy granting OAI read access
 * - CloudFront Origin Access Control (OAC) resource (AWS::CloudFront::OriginAccessControl)
 * - CfnOutputs for distribution domain and bucket name
 *
 * Note: CloudFront distributions can take several minutes to create.
 */
export class S3CloudFrontStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Create S3 bucket (private, no public access)
    const bucket = new s3.Bucket(this, 'ContentBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    // UPDATE mode switch (CDKD_TEST_UPDATE=true); each consumer below says
    // what it changes.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // Create CloudFront Origin Access Identity. UPDATE mode changes the
    // comment, an in-place UpdateCloudFrontOriginAccessIdentity through the
    // provider's update() and its recorded-region guard (issue #2613).
    const oai = new cloudfront.OriginAccessIdentity(this, 'OAI', {
      comment: isUpdate ? `OAI for ${bucket.bucketName} (updated)` : `OAI for ${bucket.bucketName}`,
    });

    // Grant OAI read access to the bucket
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [bucket.arnForObjects('*')],
        principals: [oai.grantPrincipal],
      })
    );

    // UPDATE mode adds a statement, an
    // in-place PutBucketPolicy through the bucket policy provider's update()
    // and its recorded-region guard (issue #2613).
    if (isUpdate) {
      bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'CdkdUpdateDenyInsecureTransport',
          effect: iam.Effect.DENY,
          actions: ['s3:*'],
          resources: [bucket.bucketArn, bucket.arnForObjects('*')],
          principals: [new iam.AnyPrincipal()],
          conditions: { Bool: { 'aws:SecureTransport': 'false' } },
        })
      );
    }

    // Primary S3-via-OAI origin, plus an OriginGroup with an HTTP fallback so
    // the distribution carries an `AWS::CloudFront::Distribution.OriginGroups`
    // block — exercises CloudFrontDistributionProvider drift normalization of
    // the OriginGroups inner `{ Quantity, Items }` wrappers (Members /
    // FailoverCriteria.StatusCodes), issue #873.
    const s3Origin = origins.S3BucketOrigin.withOriginAccessIdentity(bucket, {
      originAccessIdentity: oai,
    });
    const originGroup = new origins.OriginGroup({
      primaryOrigin: s3Origin,
      // `customHeaders` synthesizes the CFn `OriginCustomHeaders` key, whose
      // SDK member is `CustomHeaders` — the issue #1373 nested-key rename.
      // Before that fix the header was silently dropped on create and WIPED
      // on update by the #1371 required-field fill; verify.sh asserts it
      // reaches AWS in Phase 1 AND survives the Phase 1.5 merge update.
      // go-to-k/cdkd#7761: CloudFront returns an origin's headers in a varying
      // order, so three of them make verify.sh's repeated drift reads see it.
      fallbackOrigin: new origins.HttpOrigin('fallback.example.com', {
        customHeaders: {
          'X-Cdkd-Test-Header': 'cdkd-integ',
          'X-Cdkd-Zed': 'z',
          'X-Cdkd-Alpha': 'a',
        },
      }),
      fallbackStatusCodes: [500, 502, 503, 504],
    });

    // A key group restricting `/private/*` to signed URLs synthesizes a
    // bare `CacheBehaviors[*].TrustedKeyGroups` list, whose SDK wrapper
    // REQUIRES `Enabled`. Before issue #5393 cdkd sent `{ Quantity, Items }`
    // without it and CloudFront refused the distribution with MalformedXML
    // (create, and the Phase 1.5 update re-sends it). The key is a throwaway
    // public key whose private half was never kept. Both carry fixed
    // stack-prefixed names so verify.sh's cleanup can sweep them by name
    // after an interrupted run (as it does the `${stack}-oac` OAC).
    const publicKey = new cloudfront.PublicKey(this, 'SignerPublicKey', {
      publicKeyName: `${this.stackName}-signer-key`,
      encodedKey: [
        '-----BEGIN PUBLIC KEY-----',
        'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA24jtt2xWany+KUl83Itj',
        'dZiFPAvVbHlDxLlAUYIpj0SQi4QCBzkKb2EHj8uLeyJva/pmmiO6FJVqlyhOHZoT',
        'v+oWtDX2n4nRaW6P1UqgHH4qbzhaik6AMmVgw0P6qDbzZYhtD90/Sxjb+Pf7hP8S',
        '6LcmGuZW7N/lx9DFj9G1+a81SIrW1fXHzYH6UEkIN5r7lGgEeZSnSGIhwt6ZfyTV',
        'whiDsODI1n++JVcpgfTkpWsRzorxSpzPMhjnBEK0hcjiOF6z43jPUNox1T3XTpu6',
        'ICoNUU+fWM5PjKywLpC6XqYYX52b7JnQwQGx9e8NSDqnBNWPC45S5aW8AYeCaLHH',
        '3wIDAQAB',
        '-----END PUBLIC KEY-----',
      ].join('\n'),
    });
    const keyGroup = new cloudfront.KeyGroup(this, 'SignerKeyGroup', {
      keyGroupName: `${this.stackName}-signer-kg`,
      items: [publicKey],
    });

    // Create CloudFront Distribution. The geo allowlist synthesizes
    // `Restrictions.GeoRestriction.Locations`, exercising the CFn -> SDK
    // GeoRestriction shape conversion (issue #1370) on create AND update.
    // UPDATE mode changes the comment + narrows the geo allowlist so the
    // second deploy exercises UpdateDistribution's read-modify-write merge
    // (issue #1371) — before that fix, ANY update failed with "WebACLId is
    // missing for the resource" because the template config was sent
    // verbatim instead of merged over the live one.
    // go-to-k/cdkd#6854: standard logging to LogBucket. verify.sh switches the
    // live Logging.Bucket to AltLogBucket out of band and asserts drift names
    // it (it was skipped from drift on a premise CloudFront does not bear out:
    // it reads the bucket domain back verbatim). Both buckets are ACL-enabled,
    // which CloudFront standard logging requires, and stay empty: the
    // distribution serves no traffic.
    const logBucketProps: s3.BucketProps = {
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    };
    const logBucket = new s3.Bucket(this, 'LogBucket', logBucketProps);
    const altLogBucket = new s3.Bucket(this, 'AltLogBucket', logBucketProps);

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      enableLogging: true,
      logBucket,
      defaultBehavior: {
        origin: originGroup,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      additionalBehaviors: {
        '/private/*': {
          origin: originGroup,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          trustedKeyGroups: [keyGroup],
        },
      },
      defaultRootObject: 'index.html',
      comment: isUpdate
        ? 'S3 CloudFront Distribution (cdkd integration test, updated)'
        : 'S3 CloudFront Distribution (cdkd integration test)',
      geoRestriction: isUpdate
        ? cloudfront.GeoRestriction.allowlist('JP')
        : cloudfront.GeoRestriction.allowlist('JP', 'US'),
    });

    // go-to-k/cdkd#7741: a raw legacy distribution that omits every member the
    // API requires and CloudFormation fills with a default: the legacy TTLs,
    // ForwardedValues Headers / QueryStringCacheKeys / Cookies,
    // ErrorCachingMinTTL, the S3 origin's OriginAccessIdentity and the default
    // certificate's MinimumProtocolVersion, plus a custom origin without
    // OriginSSLProtocols, which cdkd deliberately leaves to CloudFront's
    // TLSv1-TLSv1.2 rather than CloudFormation's SSLv3 / TLSv1. Before the fix the
    // create was refused. UPDATE mode REMOVES the /api/* behavior's MinTTL and
    // Headers and the geo Locations (CloudFormation ends on 0, none, and
    // RestrictionType none) and changes the comment, an update CloudFront used
    // to refuse for the default certificate's missing MinimumProtocolVersion.
    // Disabled: it serves nothing, and its destroy skips the disable wait.
    const legacyDistribution = new cloudfront.CfnDistribution(this, 'LegacyDistribution', {
      distributionConfig: {
        enabled: false,
        comment: isUpdate ? 'cdkd #7741 legacy defaults (updated)' : 'cdkd #7741 legacy defaults',
        origins: [
          { id: 'legacy-s3', domainName: bucket.bucketRegionalDomainName, s3OriginConfig: {} },
          {
            id: 'legacy-custom',
            domainName: 'legacy.example.com',
            customOriginConfig: { originProtocolPolicy: 'https-only' },
            // go-to-k/cdkd#7761: the measured instance (a legacy distribution's
            // origin headers, read back in a varying order).
            originCustomHeaders: [
              { headerName: 'X-B', headerValue: 'b' },
              { headerName: 'X-A', headerValue: 'a' },
              { headerName: 'X-M', headerValue: 'm' },
            ],
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'legacy-s3',
          viewerProtocolPolicy: 'allow-all',
          forwardedValues: { queryString: false },
        },
        cacheBehaviors: [
          {
            pathPattern: '/api/*',
            targetOriginId: 'legacy-custom',
            viewerProtocolPolicy: 'allow-all',
            minTtl: isUpdate ? undefined : 5,
            defaultTtl: 60,
            maxTtl: 600,
            forwardedValues: {
              queryString: true,
              headers: isUpdate ? undefined : ['Origin'],
              queryStringCacheKeys: ['k'],
              cookies: { forward: 'none' },
            },
          },
        ],
        customErrorResponses: [{ errorCode: 404, responseCode: 200, responsePagePath: '/e.html' }],
        restrictions: {
          geoRestriction: isUpdate
            ? { restrictionType: 'whitelist' }
            : { restrictionType: 'whitelist', locations: ['US'] },
        },
        viewerCertificate: { cloudFrontDefaultCertificate: true },
      },
    });
    new cdk.CfnOutput(this, 'LegacyDistributionId', { value: legacyDistribution.ref });

    // go-to-k/cdkd#7911: a multi-tenant distribution refuses every member it
    // does not support, even at its off value ("You can't specify the
    // TrustedSigners field for a multi-tenant distribution"), and the update
    // used to fill TrustedSigners / SmoothStreaming into each cache behavior,
    // so EVERY update of one was refused. UPDATE mode changes the comment and
    // removes a parameter definition's Comment (CloudFormation applies both).
    // Disabled: it serves nothing, and its destroy skips the disable wait.
    const tenantDistribution = new cloudfront.CfnDistribution(this, 'TenantDistribution', {
      distributionConfig: {
        enabled: false,
        connectionMode: 'tenant-only',
        comment: isUpdate ? 'cdkd #7911 tenant-only (updated)' : 'cdkd #7911 tenant-only',
        origins: [
          {
            id: 'tenant-origin',
            domainName: 'tenant.example.com',
            customOriginConfig: { originProtocolPolicy: 'https-only' },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'tenant-origin',
          viewerProtocolPolicy: 'allow-all',
          cachePolicyId: cloudfront.CachePolicy.CACHING_OPTIMIZED.cachePolicyId,
        },
        cacheBehaviors: [
          {
            pathPattern: '/t/*',
            targetOriginId: 'tenant-origin',
            viewerProtocolPolicy: 'allow-all',
            cachePolicyId: cloudfront.CachePolicy.CACHING_OPTIMIZED.cachePolicyId,
          },
        ],
        tenantConfig: {
          parameterDefinitions: [
            {
              name: 'tenantParam',
              definition: {
                stringSchema: isUpdate
                  ? { required: false, defaultValue: 'd1' }
                  : { required: false, comment: 'cdkd #7911', defaultValue: 'd1' },
              },
            },
          ],
        },
        viewerCertificate: {
          cloudFrontDefaultCertificate: true,
          minimumProtocolVersion: 'TLSv1.2_2021',
        },
      },
    });
    new cdk.CfnOutput(this, 'TenantDistributionId', { value: tenantDistribution.ref });

    // go-to-k/cdkd#7761: IAM returns a trust policy's Principal.Service list in
    // a varying order (6 of 6 GetRole reads differed from the order sent), and
    // drift compared it by position. One statement holding the list (the L2
    // CompositePrincipal writes a statement per service). Nothing assumes it.
    const edgeRole = new iam.CfnRole(this, 'EdgeTrustRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: {
              Service: ['lambda.amazonaws.com', 'edgelambda.amazonaws.com', 'states.amazonaws.com'],
            },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    new cdk.CfnOutput(this, 'EdgeTrustRoleName', { value: edgeRole.ref });

    // Tag the distribution end-to-end so the cdkd `Tags` backfill (#609)
    // is exercised against real AWS — the property was SDK-unwired
    // until the dedicated SDK Provider wired `CreateDistributionWithTagsCommand`.
    cdk.Tags.of(distribution).add('cdkd-test-owner', 'integ');
    cdk.Tags.of(distribution).add('cdkd-test-env', 'integ-env');

    // CloudFront Origin Access Control (OAC) - modern replacement for OAI.
    // UPDATE mode changes the description, an in-place
    // UpdateOriginAccessControl through the provider's update() and its
    // recorded-region guard (issue #2613).
    const oac = new cloudfront.CfnOriginAccessControl(this, 'OAC', {
      originAccessControlConfig: {
        name: `${this.stackName}-oac`,
        originAccessControlOriginType: 's3',
        signingBehavior: 'always',
        signingProtocol: 'sigv4',
        description: isUpdate ? 'OAC for S3 origin (updated)' : 'OAC for S3 origin',
      },
    });

    // Outputs
    new cdk.CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
      description: 'CloudFront distribution domain name',
    });

    new cdk.CfnOutput(this, 'DistributionId', {
      value: distribution.distributionId,
      description: 'CloudFront distribution ID',
    });

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.bucketName,
      description: 'S3 bucket name',
    });

    new cdk.CfnOutput(this, 'BucketArn', {
      value: bucket.bucketArn,
      description: 'S3 bucket ARN',
    });

    new cdk.CfnOutput(this, 'LogBucketDomain', { value: logBucket.bucketRegionalDomainName });
    new cdk.CfnOutput(this, 'AltLogBucketDomain', {
      value: altLogBucket.bucketRegionalDomainName,
    });

    new cdk.CfnOutput(this, 'OACId', {
      value: oac.attrId,
      description: 'CloudFront Origin Access Control ID',
    });
  }
}
