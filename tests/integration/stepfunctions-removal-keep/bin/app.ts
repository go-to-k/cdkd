#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StepfunctionsRemovalKeepStack } from '../lib/stepfunctions-removal-keep-stack.ts';

const app = new cdk.App();
new StepfunctionsRemovalKeepStack(app, 'CdkdStepfunctionsRemovalKeepExample', {
  description: 'cdkd Step Functions removed config kept integ probe (go-to-k/cdkd#7538)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
