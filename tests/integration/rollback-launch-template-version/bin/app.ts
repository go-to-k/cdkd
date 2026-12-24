#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackLaunchTemplateVersionStack } from '../lib/rollback-launch-template-version-stack.ts';

const app = new cdk.App();
new RollbackLaunchTemplateVersionStack(app, 'CdkdRollbackLaunchTemplateVersionExample', {
  description: 'cdkd readers of a rolled-back launch template (go-to-k/cdkd#9140)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
