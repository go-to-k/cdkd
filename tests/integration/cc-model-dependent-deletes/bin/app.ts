#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcModelDependentDeletesStack } from '../lib/cc-model-dependent-deletes-stack.ts';

const app = new cdk.App();
new CcModelDependentDeletesStack(app, 'CdkdCcModelDependentDeletesExample', {
  description: 'cdkd delete of CC types whose delete handler needs the previous model (issue #8172)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
