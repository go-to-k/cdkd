#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DynamodbGlobalTableUnsettledIndexInsightsStack } from '../lib/dynamodb-globaltable-unsettled-index-insights-stack.ts';

const app = new cdk.App();
new DynamodbGlobalTableUnsettledIndexInsightsStack(app, 'CdkdDynamodbGlobalTableUnsettledIndexInsightsExample', {
  description: 'cdkd GlobalTable Replicas settle after a failed update (issue #7453)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
