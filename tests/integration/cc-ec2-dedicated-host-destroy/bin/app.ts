#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcEc2DedicatedHostDestroyStack } from '../lib/cc-ec2-dedicated-host-destroy-stack.ts';

const app = new cdk.App();
new CcEc2DedicatedHostDestroyStack(app, 'CdkdCcEc2DedicatedHostDestroyExample', {
  description: 'cdkd destroy of a Dedicated Host beside the instance placed on it (go-to-k/cdkd#8713)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
