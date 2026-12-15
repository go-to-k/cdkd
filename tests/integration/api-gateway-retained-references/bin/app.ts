#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ApiGatewayRetainedReferencesStack } from '../lib/api-gateway-retained-references-stack.ts';

const app = new cdk.App();
new ApiGatewayRetainedReferencesStack(app, 'CdkdApiGatewayRetainedReferencesExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
