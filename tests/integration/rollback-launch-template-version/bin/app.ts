#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  LaunchTemplateVersionConsumerStack,
  RollbackLaunchTemplateVersionStack,
} from '../lib/rollback-launch-template-version-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new RollbackLaunchTemplateVersionStack(app, 'CdkdRollbackLaunchTemplateVersionExample', {
  description: 'cdkd readers of a rolled-back launch template (go-to-k/cdkd#9140)',
  env,
});
new LaunchTemplateVersionConsumerStack(app, 'CdkdRollbackLaunchTemplateVersionConsumer', {
  description: 'cdkd importer of a launch template version (go-to-k/cdkd#9140)',
  env,
});
