import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

// AWS allows two TableClass switches per table per 30 days; keep the table auto-named and switch
// only once.
export class DynamodbTableclassSwitchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const toInfrequentAccess = process.env.CDKD_TEST_UPDATE === 'true';

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      tableClass: toInfrequentAccess
        ? dynamodb.TableClass.STANDARD_INFREQUENT_ACCESS
        : dynamodb.TableClass.STANDARD,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });

    const combined = new dynamodb.Table(this, 'CombinedTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: toInfrequentAccess
        ? dynamodb.BillingMode.PROVISIONED
        : dynamodb.BillingMode.PAY_PER_REQUEST,
      readCapacity: toInfrequentAccess ? 2 : undefined,
      writeCapacity: toInfrequentAccess ? 2 : undefined,
      tableClass: toInfrequentAccess
        ? dynamodb.TableClass.STANDARD_INFREQUENT_ACCESS
        : dynamodb.TableClass.STANDARD,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'CombinedTableName', { value: combined.tableName });
  }
}
