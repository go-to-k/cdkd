#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LambdaVpcPendingConsumersStack } from '../lib/lambda-vpc-pending-consumers-stack.ts';

const app = new cdk.App();
new LambdaVpcPendingConsumersStack(app, 'CdkdLambdaVpcPendingConsumers', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
