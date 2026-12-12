#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcReadbackOmittedRemovalStack } from '../lib/cc-readback-omitted-removal-stack.ts';

const app = new cdk.App();
new CcReadbackOmittedRemovalStack(app, 'CdkdCcReadbackOmittedRemovalExample', {
  description: 'cdkd refusal of removing a property Cloud Control never reads back (#8171)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
