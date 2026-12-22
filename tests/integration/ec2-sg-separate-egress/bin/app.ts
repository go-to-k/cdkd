#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Ec2SgSeparateEgressStack } from '../lib/ec2-sg-separate-egress-stack.ts';

const app = new cdk.App();
new Ec2SgSeparateEgressStack(app, 'CdkdEc2SgSeparateEgressExample', {
  description: 'cdkd integ: separate security group egress rules replace the default (issue 8915)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
