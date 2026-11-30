#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DeployFirstForceQuitStack } from '../lib/deploy-first-force-quit-stack.ts';

const app = new cdk.App();
new DeployFirstForceQuitStack(app, 'CdkdDeployFirstForceQuit', {
  description:
    'Integ fixture for a force-quit FIRST deploy (#7421): state.json is saved after each resource, so cdkd rollback works after the force-quit.',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
