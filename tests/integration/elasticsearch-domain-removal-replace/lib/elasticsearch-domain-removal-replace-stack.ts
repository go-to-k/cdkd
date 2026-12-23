import * as cdk from 'aws-cdk-lib';
import * as es from 'aws-cdk-lib/aws-elasticsearch';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * No domainName: a named replacement is refused. CDKD_TEST_UPDATE lists `remove:<property>` or
 * `off:<property>` (the block stays, with Enabled false), comma-separated.
 * CDKD_TEST_READ_FLAG=true takes encryption at rest from the Flag parameter, whose value and
 * description are CDKD_TEST_FLAG_VALUE and CDKD_TEST_FLAG_NOTE.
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
    const flag = new ssm.CfnParameter(this, 'Flag', {
      name: '/cdkd-integ/es-removal-replace/flag',
      type: 'String',
      value: process.env.CDKD_TEST_FLAG_VALUE ?? 'true',
      description: process.env.CDKD_TEST_FLAG_NOTE ?? 'initial',
    });
    const domain = new es.CfnDomain(this, 'Domain', {
      elasticsearchVersion: '7.10',
      elasticsearchClusterConfig: { instanceType: 't3.small.elasticsearch', instanceCount: 1 },
      ebsOptions: { ebsEnabled: true, volumeType: 'gp3', volumeSize: 10 },
      nodeToNodeEncryptionOptions: setting('NodeToNodeEncryptionOptions'),
      encryptionAtRestOptions: process.env.CDKD_TEST_READ_FLAG === 'true'
        ? { enabled: flag.getAtt('Value') }
        : setting('EncryptionAtRestOptions'),
    });
    domain.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new cdk.CfnOutput(this, 'DomainArn', {
      value: domain.attrArn,
      exportName: 'CdkdEsRemovalReplaceDomainArn',
    });
  }
}

/** Imports the domain's ARN by name, so the producer deploys alone. */
export class ElasticsearchDomainConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'ImportedArn', {
      parameterName: '/cdkd-integ/es-removal-replace/domain-arn',
      stringValue: cdk.Fn.importValue('CdkdEsRemovalReplaceDomainArn'),
    });
  }
}
