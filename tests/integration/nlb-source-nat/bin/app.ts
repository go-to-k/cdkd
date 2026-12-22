#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NlbSourceNatStack } from '../lib/nlb-source-nat-stack.ts';

const app = new cdk.App();

new NlbSourceNatStack(app, 'NlbSourceNatStack', {
  description: 'cdkd NLB flag-omission A/B (issue #1619)',
  // A concrete env is required: env-agnostic gives only two dummy AZs, so the third subnet is
  // silently never added.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
