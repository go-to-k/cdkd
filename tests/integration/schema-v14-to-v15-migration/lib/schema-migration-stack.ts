import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

export class SchemaV14ToV15MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const tableName = process.env.CDKD_V15_TABLE ?? 'cdkd-schema-v15-unset';
    const edit = process.env.CDKD_V15_EDIT ?? 'base';

    const table = new dynamodb.Table(this, 'Table', {
      tableName,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (table.node.defaultChild as dynamodb.CfnTable).overrideLogicalId('Table');
    cdk.Tags.of(table).add('cdkd-integ', 'schema-v14-to-v15');
    if (edit === 'gsi') {
      table.addGlobalSecondaryIndex({
        indexName: 'gsi2',
        partitionKey: { name: 'g2pk', type: dynamodb.AttributeType.STRING },
      });
    }
  }
}
