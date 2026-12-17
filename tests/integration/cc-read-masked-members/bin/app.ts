#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcReadMaskedMembersStack } from '../lib/cc-read-masked-members-stack.ts';

const app = new cdk.App();
new CcReadMaskedMembersStack(app, 'CdkdCcReadMaskedMembersExample', {
  description: 'cdkd Cloud Control update of a member the read model masks (issue #8504)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
