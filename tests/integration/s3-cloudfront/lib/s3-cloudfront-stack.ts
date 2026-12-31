import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';

export class S3CloudFrontStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'ContentBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const oai = new cloudfront.OriginAccessIdentity(this, 'OAI', {
      comment: isUpdate ? `OAI for ${bucket.bucketName} (updated)` : `OAI for ${bucket.bucketName}`,
    });

    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [bucket.arnForObjects('*')],
        principals: [oai.grantPrincipal],
      })
    );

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

    const s3Origin = origins.S3BucketOrigin.withOriginAccessIdentity(bucket, {
      originAccessIdentity: oai,
    });
    const originGroup = new origins.OriginGroup({
      primaryOrigin: s3Origin,
      // Keep three headers: CloudFront returns them in varying order, which verify.sh's repeated
      // drift reads must be able to see.
      fallbackOrigin: new origins.HttpOrigin('fallback.example.com', {
        customHeaders: {
          'X-Cdkd-Test-Header': 'cdkd-integ',
          'X-Cdkd-Zed': 'z',
          'X-Cdkd-Alpha': 'a',
        },
      }),
      fallbackStatusCodes: [500, 502, 503, 504],
    });

    // Throwaway public key, private half never kept. The fixed names let verify.sh's cleanup sweep
    // the public key and its key group by name.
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

    // CloudFront standard logging requires ACL-enabled buckets.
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

    // Members are omitted on purpose: cdkd must fill CloudFormation's defaults, except
    // OriginSSLProtocols, which it leaves to CloudFront.
    const legacyDistribution = new cloudfront.CfnDistribution(this, 'LegacyDistribution', {
      distributionConfig: {
        enabled: false,
        logging: {
          bucket: isUpdate ? undefined : altLogBucket.bucketRegionalDomainName,
          includeCookies: true,
          prefix: 'probe/',
        },
        comment: isUpdate ? 'cdkd #7741 legacy defaults (updated)' : 'cdkd #7741 legacy defaults',
        origins: [
          { id: 'legacy-s3', domainName: bucket.bucketRegionalDomainName, s3OriginConfig: {} },
          {
            id: 'legacy-custom',
            domainName: 'legacy.example.com',
            customOriginConfig: { originProtocolPolicy: 'https-only' },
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
        customErrorResponses: [
          { errorCode: 404, responseCode: 200, responsePagePath: '/e.html' },
          // UpdateDistribution refuses this one unless cdkd fills the other two members (#9844).
          { errorCode: 403, errorCachingMinTtl: 6 },
        ],
        restrictions: {
          geoRestriction: isUpdate
            ? { restrictionType: 'whitelist' }
            : { restrictionType: 'whitelist', locations: ['US'] },
        },
        viewerCertificate: { cloudFrontDefaultCertificate: true },
      },
    });
    new cdk.CfnOutput(this, 'LegacyDistributionId', { value: legacyDistribution.ref });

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

    const resetTenant = new cloudfront.CfnDistribution(this, 'ResetTenant', {
      distributionConfig: {
        enabled: false,
        connectionMode: 'tenant-only',
        origins: [
          {
            id: 'one',
            domainName: 'origin.example.org',
            customOriginConfig: { originProtocolPolicy: 'https-only', httpPort: 8080, httpsPort: 8443 },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'one',
          viewerProtocolPolicy: 'redirect-to-https',
          cachePolicyId: cloudfront.CachePolicy.CACHING_OPTIMIZED.cachePolicyId,
        },
        tenantConfig: isUpdate ? undefined : {
          parameterDefinitions: [
            {
              name: 'tenantParam',
              definition: { stringSchema: { required: false, defaultValue: 'd1' } },
            },
          ],
        },
        viewerCertificate: {
          cloudFrontDefaultCertificate: true,
          minimumProtocolVersion: 'TLSv1.2_2021',
        },
      },
    });
    new cdk.CfnOutput(this, 'ResetTenantId', { value: resetTenant.ref });

    // Keep one statement holding the service list; L2 CompositePrincipal writes a statement per
    // service.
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

    cdk.Tags.of(distribution).add('cdkd-test-owner', 'integ');
    cdk.Tags.of(distribution).add('cdkd-test-env', 'integ-env');

    const oac = new cloudfront.CfnOriginAccessControl(this, 'OAC', {
      originAccessControlConfig: {
        name: `${this.stackName}-oac`,
        originAccessControlOriginType: 's3',
        signingBehavior: 'always',
        signingProtocol: 'sigv4',
        description: isUpdate ? 'OAC for S3 origin (updated)' : 'OAC for S3 origin',
      },
    });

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
