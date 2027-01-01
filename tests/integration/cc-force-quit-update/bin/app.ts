#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcForceQuitUpdateStack } from '../lib/cc-force-quit-update-stack.ts';

const app = new cdk.App();
new CcForceQuitUpdateStack(app, 'CdkdCcForceQuitUpdateExample', {
  description: 'cdkd deploy force-quit during a Cloud Control update (go-to-k/cdkd#9940) integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
