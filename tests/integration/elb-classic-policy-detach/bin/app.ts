#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ElbClassicPolicyDetachStack } from '../lib/elb-classic-policy-detach-stack.ts';

const app = new cdk.App();
new ElbClassicPolicyDetachStack(app, 'CdkdElbClassicPolicyDetachExample', {
  description: 'cdkd Cloud Control update of a Classic ELB whose backend and listener policies change or go away',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
