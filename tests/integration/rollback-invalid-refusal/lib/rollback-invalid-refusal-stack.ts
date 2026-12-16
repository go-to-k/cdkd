import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Fixture for issue #8470: a failed deploy adds a column to an Amazon
 * Keyspaces table, and the rollback's revert asks Keyspaces to drop it, which
 * it refuses for good ("Drop column is not supported", a Cloud Control
 * `InvalidRequest`). The rollback names the ways out (`cdkd deploy`,
 * `--orphan`) instead of only "re-run the rollback".
 *
 * covers: AWS::Cassandra::Keyspace
 * covers: AWS::Cassandra::Table
 * covers: AWS::KMS::Key
 * covers: AWS::SQS::Queue
 *
 *   - `Ks` / `Tbl`: a keyspace and a table. Baseline: regular columns `name`
 *     and `score`, AWS-owned encryption.
 *   - `CDKD_TEST_UPDATE=fail`:
 *     - `Key`, a new KMS key (the created resource);
 *     - `Tbl` updated in place: a new column `tags`, and encryption with Key
 *       (a `Fn::GetAtt`, so Tbl's record depends on Key);
 *     - `Failing`, a queue whose `MessageRetentionPeriod` is out of range,
 *       created after Tbl's update, so the deploy fails once Tbl uses Key.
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
        // Out of range (60..1209600): SQS refuses the create.
        messageRetentionPeriod: 1,
      });
      failing.overrideLogicalId('Failing');
      // Created after Tbl moved onto Key.
      failing.addDependency(tbl);
    }
  }
}
