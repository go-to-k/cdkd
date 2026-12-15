#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NotificationRuleStack } from '../lib/cc-notification-rule-removals-stack.ts';

const app = new cdk.App();
new NotificationRuleStack(app, 'CdkdCcNotificationRuleRemovalsExample', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
