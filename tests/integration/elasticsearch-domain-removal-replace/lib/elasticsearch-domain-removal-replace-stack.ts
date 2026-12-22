import * as cdk from 'aws-cdk-lib';
import * as es from 'aws-cdk-lib/aws-elasticsearch';
import { Construct } from 'constructs';

/**
 * No domainName: a named replacement is refused. CDKD_TEST_UPDATE lists `remove:<property>` or
 * `off:<property>` (the block stays, with Enabled false), comma-separated.
 * covers: AWS::Elasticsearch::Domain
 */
export class ElasticsearchDomainRemovalReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const changes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const setting = (property: string) =>
      changes.includes(`remove:${property}`)
        ? undefined
        : { enabled: !changes.includes(`off:${property}`) };
    const domain = new es.CfnDomain(this, 'Domain', {
      elasticsearchVersion: '7.10',
      elasticsearchClusterConfig: { instanceType: 't3.small.elasticsearch', instanceCount: 1 },
      ebsOptions: { ebsEnabled: true, volumeType: 'gp3', volumeSize: 10 },
      nodeToNodeEncryptionOptions: setting('NodeToNodeEncryptionOptions'),
      encryptionAtRestOptions: setting('EncryptionAtRestOptions'),
    });
    domain.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
