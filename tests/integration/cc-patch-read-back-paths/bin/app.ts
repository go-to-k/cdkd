#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcPatchReadBackPathsStack } from '../lib/cc-patch-read-back-paths-stack.ts';

const app = new cdk.App();
new CcPatchReadBackPathsStack(app, 'CdkdCcPatchReadBackPathsExample', {
  description: 'cdkd Cloud Control update patch read-back / read-only paths integ probe (#8046, #8048)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
