#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcRemovalLiftedRefusalsStack } from '../lib/cc-removal-lifted-refusals-stack.ts';

const app = new cdk.App();
// A run-unique stack name (verify.sh sets CLR_STACK), so a cleanup can never touch another run's state.
new CcRemovalLiftedRefusalsStack(app, process.env.CLR_STACK ?? 'CdkdCcRemovalLiftedRefusalsExample', {
  description:
    'Cloud Control removals cdkd allows once a sibling lifts the refusal (#8040 batch 13)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
