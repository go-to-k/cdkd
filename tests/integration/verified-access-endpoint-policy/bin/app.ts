#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { VerifiedAccessEndpointPolicyStack } from '../lib/verified-access-endpoint-policy-stack.ts';

const app = new cdk.App();
new VerifiedAccessEndpointPolicyStack(app, 'CdkdVerifiedAccessEndpointPolicyExample', {
  description: 'cdkd Verified Access endpoint policy removal beside a kept SseSpecification (go-to-k/cdkd#8729)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
