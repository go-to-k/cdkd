#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRemovalEndStatesStack } from '../lib/cc-removal-end-states-stack.ts';

const app = new cdk.App();
new CcRemovalEndStatesStack(app, 'CdkdCcRemovalEndStatesExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
