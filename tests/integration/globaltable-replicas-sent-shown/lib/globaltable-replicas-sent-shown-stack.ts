import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';

/**
 * An on-demand TableV2 with one GSI: CDK writes a bare `{ IndexName }` entry under the replica,
 * which the read never reports. `CDKD_TEST_UPDATE=tags` changes the replica's tag.
 */
export class GlobalTableReplicasSentShownStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));
    const table = new dynamodb.TableV2(this, 'Table', {
      tableName: `${this.stackName}-table`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      globalSecondaryIndexes: [
        { indexName: 'byG', partitionKey: { name: 'g', type: dynamodb.AttributeType.STRING } },
      ],
      tags: [{ key: 'purpose', value: modes.has('tags') ? 'two' : 'one' }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (table.node.defaultChild as cdk.CfnResource).overrideLogicalId('Table');
  }
}
