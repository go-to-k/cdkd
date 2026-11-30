import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

/**
 * go-to-k/cdkd#7367: one explicitly named DynamoDB table whose construct id is
 * `TableA`, or `TableB` under `CDKD_TEST_RENAME=1`. The rename keeps the
 * table name under a new logical id, so the second deploy's create of
 * `TableB` is refused by DynamoDB itself (`ResourceInUseException`, the name
 * is the stack's own `TableA`). Nothing is created, and the advice printed by
 * the deploy's rollback settle and by `cdkd rollback` must say so instead of
 * telling the operator to delete what was "partially created".
 *
 * covers: AWS::DynamoDB::Table
 */
export class RenamedNamedTableStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const renamed = process.env.CDKD_TEST_RENAME === '1';
    new ddb.Table(this, renamed ? 'TableB' : 'TableA', {
      tableName: 'cdkd-renamed-named-table',
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}
