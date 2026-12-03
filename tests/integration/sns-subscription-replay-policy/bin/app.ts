#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SnsSubscriptionReplayPolicyStack } from '../lib/sns-subscription-replay-policy-stack.ts';

const app = new cdk.App();

new SnsSubscriptionReplayPolicyStack(app, 'SnsSubscriptionReplayPolicyStack', {
  description: 'cdkd SNS subscription ReplayPolicy removal (issue #7538)',
});
