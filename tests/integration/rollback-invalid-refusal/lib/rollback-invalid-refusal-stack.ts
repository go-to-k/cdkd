import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::Cassandra::Keyspace
 * covers: AWS::Cassandra::Table
 * covers: AWS::KMS::Key
 * covers: AWS::SQS::Queue
 */
export class RollbackInvalidRefusalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-invalid-refusal');

    const fail = process.env.CDKD_TEST_UPDATE === 'fail';

    const ks = new cassandra.CfnKeyspace(this, 'Ks', { keyspaceName: 'cdkd_integ_rollback_invalid' });
    ks.overrideLogicalId('Ks');
    ks.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    let key: kms.CfnKey | undefined;
    if (fail) {
      key = new kms.CfnKey(this, 'Key', {
        pendingWindowInDays: 7,
        keyPolicy: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:root` },
              Action: 'kms:*',
              Resource: '*',
            },
            {
              Effect: 'Allow',
              Principal: { AWS: '*' },
              Action: [
                'kms:Encrypt',
                'kms:Decrypt',
                'kms:ReEncrypt*',
                'kms:GenerateDataKey*',
                'kms:DescribeKey',
                'kms:CreateGrant',
              ],
              Resource: '*',
              Condition: {
                StringEquals: {
                  'kms:ViaService': `cassandra.${cdk.Aws.REGION}.amazonaws.com`,
                  'kms:CallerAccount': cdk.Aws.ACCOUNT_ID,
                },
              },
            },
          ],
        },
      });
      key.overrideLogicalId('Key');
      key.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    const columns = [
      { columnName: 'name', columnType: 'text' },
      { columnName: 'score', columnType: 'int' },
      ...(fail ? [{ columnName: 'tags', columnType: 'list<text>' }] : []),
    ];
    const tbl = new cassandra.CfnTable(this, 'Tbl', {
      keyspaceName: ks.ref,
      tableName: 'items',
      partitionKeyColumns: [{ columnName: 'id', columnType: 'text' }],
      regularColumns: columns,
      billingMode: { mode: 'ON_DEMAND' },
      encryptionSpecification:
        key === undefined
          ? { encryptionType: 'AWS_OWNED_KMS_KEY' }
          : { encryptionType: 'CUSTOMER_MANAGED_KMS_KEY', kmsKeyIdentifier: key.attrArn },
    });
    tbl.overrideLogicalId('Tbl');
    tbl.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    tbl.addDependency(ks);

    if (fail) {
      const failing = new sqs.CfnQueue(this, 'Failing', {
        messageRetentionPeriod: 1,
      });
      failing.overrideLogicalId('Failing');
      failing.addDependency(tbl);
    }
  }
}
