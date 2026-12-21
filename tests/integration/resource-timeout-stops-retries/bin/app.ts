#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ResourceTimeoutStopsRetriesStack } from '../lib/resource-timeout-stops-retries-stack.ts';

const app = new cdk.App();
new ResourceTimeoutStopsRetriesStack(app, 'CdkdResourceTimeoutStopsRetriesExample', {
  description: 'cdkd integ: --resource-timeout stops the retries of the delete it timed out (issue 8836)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
