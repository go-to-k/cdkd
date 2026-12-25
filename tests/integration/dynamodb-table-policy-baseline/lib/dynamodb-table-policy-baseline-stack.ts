import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** covers: AWS::DynamoDB::Table */
export class DynamoDBTablePolicyBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    // go-to-k/cdkd#6604: the table declares a resource policy; the removal
    // phase (`CDKD_TEST_REMOVAL=true`) drops it, and the last phase declares it
    // again. GetResourcePolicy lags each write by seconds.
    const removed = process.env.CDKD_TEST_REMOVAL === 'true';
    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(!removed && {
        resourcePolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['dynamodb:GetItem'],
              principals: [new iam.AccountRootPrincipal()],
              resources: ['*'],
            }),
          ],
        }),
      }),
    });

    // go-to-k/cdkd#9327: AWS returns NonKeyAttributes in another order, and a bare account id as the
    // root ARN. `fail` changes both, adds an index limit, a stream policy and a stream tag, then names a Kinesis
    // stream that does not exist.
    const spelling = process.env.CDKD_TEST_SPELLING;
    if (spelling !== undefined) {
      const cfn = table.node.defaultChild as dynamodb.CfnTable;
      const fail = spelling === 'fail';
      cfn.attributeDefinitions = [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'g', attributeType: 'S' },
      ];
      cfn.globalSecondaryIndexes = [
        {
          indexName: 'idx',
          keySchema: [{ attributeName: 'g', keyType: 'HASH' }],
          projection: { projectionType: 'INCLUDE', nonKeyAttributes: ['x', 'y'] },
          ...(fail && { onDemandThroughput: { maxReadRequestUnits: 10 } }),
        },
      ];
      cfn.streamSpecification = {
        streamViewType: 'NEW_IMAGE',
        ...(fail && {
          tags: [{ key: 'cdkd-9327', value: 'failed' }],
          resourcePolicy: {
            policyDocument: {
              Version: '2012-10-17',
              Statement: [
                {
                  Effect: 'Allow',
                  Principal: { AWS: this.account },
                  Action: 'dynamodb:GetRecords',
                  Resource: '*',
                },
              ],
            },
          },
        }),
      };
      cfn.resourcePolicy = {
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: this.account },
              Action: fail ? 'dynamodb:Query' : 'dynamodb:Scan',
              Resource: '*',
            },
          ],
        },
      };
      if (fail) {
        cfn.kinesisStreamSpecification = {
          streamArn: `arn:aws:kinesis:${this.region}:${this.account}:stream/cdkd-9327-none`,
        };
      }
    }

    // go-to-k/cdkd#9333: a policy AWS refuses, over one another tool put there.
    if (process.env.CDKD_TEST_REFUSED === 'true') {
      (table.node.defaultChild as dynamodb.CfnTable).resourcePolicy = {
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: this.account },
              Action: 'dynamodb:NoSuchAction',
              Resource: '*',
            },
          ],
        },
      };
    }

    // go-to-k/cdkd#6609 slice E: a tag whose value a later phase changes
    // (`CDKD_TEST_TAG`). ListTagsOfResource lags a TagResource by seconds.
    cdk.Tags.of(table).add('Lag6609e', process.env.CDKD_TEST_TAG ?? 'v1');

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'TableArn', { value: table.tableArn });
  }
}
