#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DynamodbGsiUpdateStack } from '../lib/dynamodb-gsi-update-stack.ts';
import { DynamodbGsiInsightsStack } from '../lib/dynamodb-gsi-insights-stack.ts';
import { DynamodbVectorIndexStack } from '../lib/dynamodb-vector-index-stack.ts';
import { DynamodbLsiRemovalStack } from '../lib/dynamodb-lsi-removal-stack.ts';

const app = new cdk.App();
new DynamodbGsiUpdateStack(app, 'CdkdDynamodbGsiUpdateExample', {
  description: 'cdkd DynamoDB add-a-GSI in-place UPDATE integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
new DynamodbGsiInsightsStack(app, 'CdkdDynamodbGsiInsightsExample', {
  description: 'cdkd DynamoDB per-index Contributor Insights integ probe (issue #1782)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
new DynamodbVectorIndexStack(app, 'CdkdDynamodbVectorIndexExample', {
  description: 'cdkd DynamoDB VectorIndexes create / add / remove integ probe (issue #2762)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
new DynamodbLsiRemovalStack(app, 'CdkdDynamodbLsiRemovalExample', {
  description: 'cdkd DynamoDB LocalSecondaryIndexes removal replaces the table integ probe (go-to-k/cdkd#8635)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
