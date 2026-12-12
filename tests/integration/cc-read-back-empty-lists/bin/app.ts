#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcReadBackEmptyListsStack } from '../lib/cc-read-back-empty-lists-stack.ts';

const app = new cdk.App();
new CcReadBackEmptyListsStack(app, 'CdkdCcReadBackEmptyLists', {
  description:
    'cdkd Cloud Control update of a V2 CodePipeline whose read model holds undeclared empty lists (issue #8078)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
