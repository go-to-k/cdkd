import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Never point `url` at a real issuer: one provider per URL per account, so cleanup/destroy would
 * delete the real one.
 * covers: AWS::IAM::Role
 * Confirmed CLEAN by a /hunt-bugs sweep (2026-07-17); this fixture is the
 * regression guard.
 */
export class IamOidcProviderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const clientIds =
      process.env.CDKD_TEST_UPDATE === 'true'
        ? ['sts.amazonaws.com', 'https://integ.cdkd-example.com']
        : ['sts.amazonaws.com'];

    const host = process.env.CDKD_OIDC_HOST ?? 'cdkd-integ-oidc.example.com';
    if (!host.endsWith('.example.com')) {
      throw new Error(`CDKD_OIDC_HOST must be a fictitious *.example.com host, got '${host}'`);
    }

    const provider = new iam.OpenIdConnectProvider(this, 'GithubOidc', {
      url: `https://${host}`,
      clientIds,
      thumbprints: ['0123456789abcdef0123456789abcdef01234567'],
    });

    const role = new iam.Role(this, 'DeployRole', {
      assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
        StringEquals: {
          [`${host}:aud`]: 'sts.amazonaws.com',
        },
        StringLike: {
          [`${host}:sub`]: 'repo:example-org/example-repo:*',
        },
      }),
      description: 'cdkd integ GitHub Actions deploy role',
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListAllMyBuckets'],
        resources: ['*'],
      })
    );

    new cdk.CfnOutput(this, 'ProviderArn', { value: provider.openIdConnectProviderArn });
    new cdk.CfnOutput(this, 'RoleArn', { value: role.roleArn });
  }
}
