#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RecreateSnsTopicSubscriptionsStack } from '../lib/recreate-sns-topic-subscriptions-stack.ts';

const app = new cdk.App();
new RecreateSnsTopicSubscriptionsStack(app, 'CdkdRecreateSnsTopicSubscriptionsExample', {
  description: 'cdkd same-name SNS topic recreate leaves no old subscription live (issue #8229)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
