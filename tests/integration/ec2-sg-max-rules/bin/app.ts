#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Ec2SgMaxRulesStack } from '../lib/ec2-sg-max-rules-stack.ts';

const app = new cdk.App();
new Ec2SgMaxRulesStack(app, 'CdkdEc2SgMaxRulesExample', {
  description: 'cdkd integ: security group MaxRules on the SDK route (PR 9015)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
