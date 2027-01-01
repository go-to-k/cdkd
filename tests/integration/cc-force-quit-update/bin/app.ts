#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcForceQuitUpdateStack, SlowHandlerStack } from '../lib/cc-force-quit-update-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new CcForceQuitUpdateStack(app, 'CdkdCcForceQuitUpdateExample', {
  description: 'cdkd deploy force-quit during a Cloud Control update (go-to-k/cdkd#9940) integ probe',
  env,
});
new SlowHandlerStack(app, 'CdkdForceQuitHandlerExample', {
  description: 'cdkd deploy force-quit while a custom resource handler works (go-to-k/cdkd#9944) integ probe',
  env,
});
