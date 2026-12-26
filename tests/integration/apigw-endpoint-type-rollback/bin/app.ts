#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ApigwEndpointTypeRollbackStack } from '../lib/apigw-endpoint-type-rollback-stack.ts';

const app = new cdk.App();
new ApigwEndpointTypeRollbackStack(app, 'CdkdApigwEndpointTypeRollbackExample', {
  description: 'cdkd rollback of a REST API endpoint type change',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
