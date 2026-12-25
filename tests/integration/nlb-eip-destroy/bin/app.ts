#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NlbEipDestroyStack } from '../lib/nlb-eip-destroy-stack.ts';

const app = new cdk.App();
new NlbEipDestroyStack(app, 'CdkdNlbEipDestroyExample', {
  description: 'cdkd destroy of a Network Load Balancer with Elastic IPs',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
