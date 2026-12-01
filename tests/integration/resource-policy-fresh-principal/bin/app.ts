#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ResourcePolicyFreshPrincipalStack } from '../lib/resource-policy-fresh-principal-stack.ts';

const app = new cdk.App();
new ResourcePolicyFreshPrincipalStack(app, 'CdkdResourcePolicyFreshPrincipal', {
  description: 'cdkd resource policies naming a same-stack role (issue #7428)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
