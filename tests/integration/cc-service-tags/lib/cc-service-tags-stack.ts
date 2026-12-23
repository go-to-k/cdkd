import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * Cloud Control refuses every update of an endpoint that limits no algorithms, of any credential
 * provider, of a dataset without primary keys, and of an environment whose generated domain prefix
 * starts with a digit, so each changes through its service.
 *
 * covers: AWS::CertificateManager::AcmeEndpoint
 * covers: AWS::CredentialBroker::CredentialProvider
 * covers: AWS::SCN::Dataset
 * covers: AWS::Assurance::Environment
 */
export class CcServiceTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'before';
    const run = process.env.CDKD_TEST_RUN_ID ?? 'standalone';
    const name = `cdkd-tags-${run}`;
    const mixed = phase.startsWith('mixed-') ? phase.slice('mixed-'.length) : undefined;
    const changes = (logicalId: string) => mixed === logicalId || phase === 'rollback';
    // In a mixed phase only that resource changes, so the others prove nothing was touched.
    const tagsOf = (logicalId: string) => {
      if (phase === 'untagged') return undefined;
      const other = phase === 'renamed' || (mixed !== undefined && mixed !== logicalId);
      const probe = other ? 'after' : phase;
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
    const otherKey = add('OtherKey', 'AWS::SecretsManager::Secret', { Name: `${name}-other`, SecretString: 'not-a-real-key-other' });
    const pool = add('Pool', 'AWS::CredentialBroker::CredentialProviderPool', { Name: name });
    const instance = add('Instance', 'AWS::SCN::Instance', { InstanceName: name });
    const namespace = add('Namespace', 'AWS::SCN::Namespace', {
      InstanceId: instance.getAtt('InstanceId'),
      Name: `cdkd_${run}`,
    });
    const tagged = [
      add('Endpoint', 'AWS::CertificateManager::AcmeEndpoint', {
        AuthorizationBehavior: 'PRE_APPROVED',
        // AWS keeps a limit once it is set, and from then on Cloud Control updates the endpoint.
        CertificateAuthority: {
          PublicCertificateAuthority: phase === 'renamed' ? { AllowedKeyAlgorithms: ['RSA_2048'] } : {},
        },
        // AWS keeps the contact when the template drops it.
        Contact: phase === 'untagged' ? undefined : changes('Endpoint') ? 'NOT_REQUIRED' : 'REQUIRED',
        Tags: tagsOf('Endpoint'),
      }),
      add('Provider', 'AWS::CredentialBroker::CredentialProvider', {
        CredentialProviderPoolIdentifier: pool.getAtt('CredentialProviderPoolIdentifier'),
        Name: changes('Provider') || phase === 'renamed' ? `${name}-new` : name,
        ProviderConfigurationInput: {
          ApiKeyConfiguration: {
            ApiKeySecretInput: { ApiKey: `{{resolve:secretsmanager:${name}${changes('Provider') ? '-other' : ''}:SecretString}}` },
          },
        },
        Tags: tagsOf('Provider'),
      }),
      add('Environment', 'AWS::Assurance::Environment', {
        // No DomainPrefix: whether Cloud Control takes an update depends on the one AWS generates.
        EnvironmentName: name,
        Description: changes('Environment') ? 'changed' : 'probe',
        // AWS keeps the regions when the template drops them, and clears the scope.
        Regions: phase === 'untagged' ? undefined : [this.region],
        EnvironmentScope: mixed === 'Environment' ? 'SINGLE_ACCOUNT' : undefined,
        Tags: tagsOf('Environment'),
      }),
      add('Dataset', 'AWS::SCN::Dataset', {
        InstanceId: instance.getAtt('InstanceId'),
        Namespace: `cdkd_${run}`,
        Name: 'probe',
        Description: changes('Dataset') ? 'Changed ' : 'probe',
        // No PrimaryKeys: AWS reads them back empty, which Cloud Control refuses.
        Schema: { Name: 'probe', Fields: [{ Name: 'id', Type: 'STRING', IsRequired: true }] },
        Tags: tagsOf('Dataset'),
      }),
    ];

    tagged[1]!.addDependency(key);
    tagged[1]!.addDependency(otherKey);
    tagged[3]!.addDependency(namespace);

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
