#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OmicsWorkflowUpdateStack } from '../lib/omics-workflow-update-stack.ts';

const app = new cdk.App();
new OmicsWorkflowUpdateStack(app, 'CdkdOmicsWorkflowUpdateExample', {
  description: 'cdkd Omics workflow update-in-place integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
