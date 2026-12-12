#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftFirewallRuleGroupStack } from '../lib/drift-firewall-rule-group-stack.ts';

const app = new cdk.App();
new DriftFirewallRuleGroupStack(app, 'CdkdDriftFirewallRuleGroupExample', {
  description: 'cdkd drift on a Route 53 Resolver firewall rule group (issue #8077)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
