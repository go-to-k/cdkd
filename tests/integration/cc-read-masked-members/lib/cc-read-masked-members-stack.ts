import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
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
 * covers: AWS::EC2::VerifiedAccessTrustProvider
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
  }
}
