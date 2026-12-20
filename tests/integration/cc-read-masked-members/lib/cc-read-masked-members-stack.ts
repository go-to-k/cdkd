import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';

/**
 * A Verified Access trust provider (`user` / `oidc`) declaring `OidcOptions`
 * (go-to-k/cdkd#8504). Its Cloud Control read model returns
 * `OidcOptions.ClientSecret` as the literal `REDACTED`, so an update whose
 * patch left `OidcOptions` out sent `REDACTED` to EC2, which refused it.
 *
 * `CDKD_TEST_UPDATE=true` changes ONLY the `Phase` tag. The client secret is
 * a dummy literal: no identity provider is ever contacted, as nothing
 * attaches the provider to a Verified Access instance.
 *
 * `CDKD_TEST_SSE_STEP` adds a second provider encrypted with a customer
 * managed key (go-to-k/cdkd#8729): `declared` declares `SseSpecification`,
 * `sse-dropped` removes it (AWS keeps the key), `oidc-dropped` then removes
 * `OidcOptions` too, which CloudFormation completes (AWS keeps both).
 *
 * covers: AWS::EC2::VerifiedAccessTrustProvider, AWS::KMS::Key
 */
export class CcReadMaskedMembersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_UPDATE === 'true' ? 'update' : 'create';
    new ec2.CfnVerifiedAccessTrustProvider(this, 'TrustProvider', {
      trustProviderType: 'user',
      userTrustProviderType: 'oidc',
      policyReferenceName: 'cdkdreadmasked',
      description: 'cdkd integ cc-read-masked-members',
      oidcOptions: {
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        userInfoEndpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
        clientId: 'cdkd-integ-read-masked',
        clientSecret: 'cdkd-integ-dummy-client-secret',
        scope: 'openid',
      },
      tags: [{ key: 'Phase', value: phase }],
    });

    const sseStep = process.env.CDKD_TEST_SSE_STEP;
    if (sseStep === undefined) return;
    const key = new kms.Key(this, 'SseKey', {
      alias: 'alias/cdkd-integ-read-masked-sse',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new ec2.CfnVerifiedAccessTrustProvider(this, 'SseTrustProvider', {
      trustProviderType: 'user',
      userTrustProviderType: 'oidc',
      policyReferenceName: 'cdkdreadmaskedsse',
      ...(sseStep === 'oidc-dropped'
        ? {}
        : {
            oidcOptions: {
              issuer: 'https://accounts.google.com',
              authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
              tokenEndpoint: 'https://oauth2.googleapis.com/token',
              userInfoEndpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
              clientId: 'cdkd-integ-read-masked-sse',
              clientSecret: 'cdkd-integ-dummy-client-secret',
              scope: 'openid',
            },
          }),
      ...(sseStep === 'declared'
        ? { sseSpecification: { customerManagedKeyEnabled: true, kmsKeyArn: key.keyArn } }
        : {}),
    });
  }
}
