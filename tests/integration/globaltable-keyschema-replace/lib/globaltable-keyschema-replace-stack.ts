import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';

/** The table name is fixed on purpose: a custom name makes the replacement delete-first. */
export class GlobalTableKeySchemaReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    new dynamodb.TableV2(this, 'Table', {
      tableName: 'CdkdGlobalTableKeySchemaReplace',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      ...(modes.includes('sk') && {
        sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}
