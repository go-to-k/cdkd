#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NetworkFirewallRuleGroupDropStack } from '../lib/network-firewall-rule-group-drop-stack.ts';

const app = new cdk.App();
new NetworkFirewallRuleGroupDropStack(app, 'CdkdNetworkFirewallRuleGroupDropExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
