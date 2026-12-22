import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * Cloud Control refuses every update of the first two types, and of an environment whose generated
 * domain prefix starts with a digit, so their tags, and the environment's other properties, change
 * through each service.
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
    const mixed = phase.startsWith('mixed-') ? phase.slice('mixed-'.length) : undefined;
    // In a mixed phase only that resource changes, so the others prove nothing was touched.
    const tagsOf = (logicalId: string) => {
      if (phase === 'untagged') return undefined;
      const probe = mixed !== undefined && mixed !== logicalId ? 'after' : phase;
      return [
        { Key: 'Probe', Value: probe },
        { Key: 'Run', Value: run },
        ...(phase === 'before' ? [{ Key: 'Dropped', Value: 'x' }] : []),
      ];
    };
    const add = (logicalId: string, type: string, properties: Record<string, unknown>) => {
      const resource = new cdk.CfnResource(this, logicalId, { type, properties });
      resource.overrideLogicalId(logicalId);
      return resource;
    };

    // A real reference: a tag change must not take the resolved key for a changed one.
    const key = add('Key', 'AWS::SecretsManager::Secret', { Name: name, SecretString: 'not-a-real-key' });
    const pool = add('Pool', 'AWS::CredentialBroker::CredentialProviderPool', { Name: name });
    const tagged = [
      add('Endpoint', 'AWS::CertificateManager::AcmeEndpoint', {
        AuthorizationBehavior: 'PRE_APPROVED',
        CertificateAuthority: { PublicCertificateAuthority: {} },
        Contact: mixed === 'Endpoint' ? 'NOT_REQUIRED' : 'REQUIRED',
        Tags: tagsOf('Endpoint'),
      }),
      add('Provider', 'AWS::CredentialBroker::CredentialProvider', {
        CredentialProviderPoolIdentifier: pool.getAtt('CredentialProviderPoolIdentifier'),
        Name: name,
        ProviderConfigurationInput: {
          ApiKeyConfiguration: { ApiKeySecretInput: { ApiKey: `{{resolve:secretsmanager:${name}:SecretString}}` } },
        },
        Tags: tagsOf('Provider'),
      }),
      add('Environment', 'AWS::Assurance::Environment', {
        // No DomainPrefix: whether Cloud Control takes an update depends on the one AWS generates.
        EnvironmentName: name,
        Description: mixed === 'Environment' || phase === 'rollback' ? 'changed' : 'probe',
        // AWS keeps the regions when the template drops them, and clears the scope.
        Regions: phase === 'untagged' ? undefined : [this.region],
        EnvironmentScope: mixed === 'Environment' ? 'SINGLE_ACCOUNT' : undefined,
        Tags: tagsOf('Environment'),
      }),
    ];

    tagged[1]!.addDependency(key);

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
