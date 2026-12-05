import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

/**
 * Regression fixture for the DynamoDB SSESpecification field-name bug. CDK's
 * TableEncryption.AWS_MANAGED synthesizes SSESpecification: { SSEEnabled: true }
 * (CFn casing). The SDK CreateTable field is `Enabled`, so passing the CFn shape
 * verbatim silently created an AWS-owned-encrypted table (no SSEDescription)
 * instead of the requested AWS-managed KMS encryption. verify.sh asserts
 * describe-table SSEDescription.Status=ENABLED + SSEType=KMS.
 *
 * covers: AWS::DynamoDB::Table
 */
export class DynamodbSseStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const table = new ddb.Table(this, 'Table', {
      tableName: 'cdkd-dynamodb-sse-table',
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      encryption: ddb.TableEncryption.AWS_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // go-to-k/cdkd#7753: `untyped-key` names a KMSMasterKeyId without
    // SSEType, which cdkd must refuse on the template path before any call
    // (CloudFormation silently keeps the old key). The AWS managed key's
    // alias needs no customer managed key in the fixture.
    if ((process.env.CDKD_TEST_UPDATE ?? '').split(',').includes('untyped-key')) {
      (table.node.defaultChild as ddb.CfnTable).addPropertyOverride(
        'SSESpecification.KMSMasterKeyId',
        'alias/aws/dynamodb'
      );
    }
  }
}
