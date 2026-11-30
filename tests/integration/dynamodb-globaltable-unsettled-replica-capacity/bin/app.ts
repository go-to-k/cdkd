#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DynamodbGlobalTableUnsettledReplicaCapacityStack } from '../lib/dynamodb-globaltable-unsettled-replica-capacity-stack.ts';

const app = new cdk.App();
new DynamodbGlobalTableUnsettledReplicaCapacityStack(app, 'CdkdDynamodbGlobalTableUnsettledReplicaCapacityExample', {
  description: 'cdkd PROVISIONED GlobalTable with a replica read override deploys after a failed update (issue #7460)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
