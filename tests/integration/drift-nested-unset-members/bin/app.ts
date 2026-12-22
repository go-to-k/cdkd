#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftNestedUnsetMembersStack } from '../lib/drift-nested-unset-members-stack.ts';

const app = new cdk.App();

new DriftNestedUnsetMembersStack(app, 'CdkdDriftNestedUnsetMembersExample', {
  description: 'cdkd integ: drift --revert clears nested members unset at record time (go-to-k/cdkd#8846)',
  env: {
    region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
  },
});
