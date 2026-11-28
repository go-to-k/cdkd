#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcScheduledActionRhpRevertStack } from '../lib/cc-scheduled-action-rhp-revert-stack.ts';

const app = new cdk.App();
new CcScheduledActionRhpRevertStack(app, 'CdkdCcScheduledActionRhpExample', {
  description:
    'cdkd Cloud Control update of a scheduled action and drift --revert of a response headers policy integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
