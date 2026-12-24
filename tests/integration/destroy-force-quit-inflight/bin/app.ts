#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DestroyForceQuitInflightStack } from '../lib/destroy-force-quit-inflight-stack.ts';

const app = new cdk.App();
new DestroyForceQuitInflightStack(app, 'CdkdDestroyForceQuitInflight', {
  description:
    'Integ fixture for a destroy killed or force-quit mid-delete (#9194): the next deploy re-creates what it deleted.',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
