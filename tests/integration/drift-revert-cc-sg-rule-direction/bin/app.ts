#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertCcSgRuleDirectionStack } from '../lib/drift-revert-cc-sg-rule-direction-stack.ts';

const app = new cdk.App();
new DriftRevertCcSgRuleDirectionStack(app, 'CdkdDriftRevertCcSgRuleDirection', {
  description: 'cdkd integ: drift --revert on a Cloud Control security group and its standalone rules (issue 9132)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
