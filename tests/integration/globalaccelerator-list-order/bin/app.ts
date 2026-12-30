#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GlobalAcceleratorListOrderStack } from '../lib/globalaccelerator-list-order-stack.ts';

const app = new cdk.App();
new GlobalAcceleratorListOrderStack(app, 'CdkdGlobalAcceleratorListOrderExample', {
  description: 'cdkd Global Accelerator endpoint group list order integ probe (go-to-k/cdkd#9857)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
