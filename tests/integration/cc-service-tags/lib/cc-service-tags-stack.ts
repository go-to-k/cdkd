import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * Cloud Control refuses every update of these types, so their tags change through each service.
 *
 * covers: AWS::CertificateManager::AcmeEndpoint
 * covers: AWS::CredentialBroker::CredentialProvider
 * covers: AWS::Assurance::Environment
 */
export class CcServiceTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'before';
    const run = process.env.CDKD_TEST_RUN_ID ?? 'standalone';
    const name = `cdkd-tags-${run}`;
    const Tags =
      phase === 'untagged'
        ? undefined
        : [
            { Key: 'Probe', Value: phase },
            ...(phase === 'before' ? [{ Key: 'Dropped', Value: run }] : []),
          ];
    const add = (logicalId: string, type: string, properties: Record<string, unknown>) => {
      const resource = new cdk.CfnResource(this, logicalId, { type, properties });
      resource.overrideLogicalId(logicalId);
      return resource;
    };

    const pool = add('Pool', 'AWS::CredentialBroker::CredentialProviderPool', { Name: name });
    const tagged = [
      add('Endpoint', 'AWS::CertificateManager::AcmeEndpoint', {
        AuthorizationBehavior: 'PRE_APPROVED',
        CertificateAuthority: { PublicCertificateAuthority: {} },
        Contact: 'REQUIRED',
        Tags,
      }),
      add('Provider', 'AWS::CredentialBroker::CredentialProvider', {
        CredentialProviderPoolIdentifier: pool.getAtt('CredentialProviderPoolIdentifier'),
        Name: name,
        ProviderConfigurationInput: {
          ApiKeyConfiguration: { ApiKeySecretInput: { ApiKey: 'not-a-real-key' } },
        },
        Tags,
      }),
      add('Environment', 'AWS::Assurance::Environment', {
        EnvironmentName: name,
        Description: phase === 'mixed' ? 'changed' : 'probe',
        Regions: [this.region],
        Tags,
      }),
    ];

    if (phase === 'rollback') {
      // IAM refuses the principal after the tags have changed, so the rollback restores them.
      const refused = new iam.CfnRole(this, 'Refused', {
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'not-a-service.invalid' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
      });
      for (const resource of tagged) refused.addDependency(resource);
    }
  }
}
