import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/**
 * Integ probe for removing a table's whole `LocalSecondaryIndexes` list
 * (go-to-k/cdkd#8635). CloudFormation REPLACES the table (new physical id);
 * cdkd used to plan an in-place update, which Cloud Control and the SDK
 * provider both refuse. Its OWN stack and table, so the replacement neither
 * waits on nor disturbs the sibling stacks' arms.
 *
 *   Phase L1 (no env):  a table with LSI `lsi1` on sort key `lsk`.
 *   Phase L2/L3 (CDKD_TEST_LSI_REMOVED=true):
 *                       the LSI and its `lsk` attribute definition are gone.
 *                       Without `--force-stateful-recreation` the replacement
 *                       is refused (L2); with it the table is replaced (L3).
 *
 * No `tableName`: CloudFormation's measured replacement was of a generated
 * name, and a declared one would collide on the create-first replacement.
 */
export class DynamodbLsiRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'LsiTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.CDKD_TEST_LSI_REMOVED !== 'true') {
      table.addLocalSecondaryIndex({
        indexName: 'lsi1',
        sortKey: { name: 'lsk', type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.KEYS_ONLY,
      });
    }
  }
}
