#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NlbPrivateLinkEnforcementDriftStack } from '../lib/nlb-private-link-enforcement-drift-stack.ts';

const app = new cdk.App();
new NlbPrivateLinkEnforcementDriftStack(app, 'CdkdNlbPrivateLinkEnforcementDriftExample', {
  description: 'cdkd integ: drift of an NLB behind an endpoint service',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
