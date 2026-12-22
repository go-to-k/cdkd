import * as cdk from 'aws-cdk-lib';
import * as es from 'aws-cdk-lib/aws-elasticsearch';
import { Construct } from 'constructs';

/**
 * No domainName: a named replacement is refused. CDKD_TEST_UPDATE names the property to leave out.
 * covers: AWS::Elasticsearch::Domain
 */
export class ElasticsearchDomainRemovalReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = process.env.CDKD_TEST_UPDATE ?? '';
    const domain = new es.CfnDomain(this, 'Domain', {
      elasticsearchVersion: '7.10',
      elasticsearchClusterConfig: { instanceType: 't3.small.elasticsearch', instanceCount: 1 },
      ebsOptions: { ebsEnabled: true, volumeType: 'gp3', volumeSize: 10 },
      ...(removed === 'NodeToNodeEncryptionOptions'
        ? {}
        : { nodeToNodeEncryptionOptions: { enabled: true } }),
      ...(removed === 'EncryptionAtRestOptions'
        ? {}
        : { encryptionAtRestOptions: { enabled: true } }),
    });
    domain.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
